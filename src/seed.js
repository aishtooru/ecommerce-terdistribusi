// Membuat skema dan data contoh. Data lama DIHAPUS.
const { shards, query } = require('./db');

const CUSTOMERS = 10000, PRODUCTS = 200, ORDERS = 30000;

(async () => {
  const n = shards.length;
  for (const s of shards) {
    for (const { gid } of await query(s, "SELECT gid FROM pg_prepared_xacts WHERE database = current_database()")) {
      await query(s, `ROLLBACK PREPARED '${gid}'`);
    }
    await query(s, `
      DROP TABLE IF EXISTS order_items, orders, customers, inventory, products;
      -- direplikasi ke semua shard
      CREATE TABLE products (id INT PRIMARY KEY, name TEXT, category TEXT, price INT NOT NULL);
      -- di-shard berdasarkan product_id
      CREATE TABLE inventory (product_id INT PRIMARY KEY REFERENCES products, stock INT NOT NULL CHECK (stock >= 0));
      -- di-shard berdasarkan customer_id (co-located)
      CREATE TABLE customers (id INT PRIMARY KEY, name TEXT, city TEXT, balance BIGINT NOT NULL CHECK (balance >= 0));
      CREATE TABLE orders (id UUID PRIMARY KEY, customer_id INT NOT NULL REFERENCES customers,
                           total BIGINT NOT NULL, created_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE order_items (order_id UUID REFERENCES orders, product_id INT REFERENCES products,
                                qty INT NOT NULL, price INT NOT NULL, PRIMARY KEY (order_id, product_id));
      CREATE INDEX ON orders (customer_id, created_at DESC);
    `);
    await query(s, `INSERT INTO products SELECT i,
      CASE i % 4 WHEN 0 THEN (ARRAY['Headphone','Keyboard','Mouse','Speaker','Webcam'])[1 + (i/4) % 5]
                 WHEN 1 THEN (ARRAY['Kaos','Jaket','Sepatu','Tas','Topi'])[1 + (i/4) % 5]
                 WHEN 2 THEN (ARRAY['Lampu Meja','Panci','Bantal','Rak','Jam Dinding'])[1 + (i/4) % 5]
                 ELSE (ARRAY['Novel','Buku Masak','Komik','Kamus','Atlas'])[1 + (i/4) % 5] END || ' Seri ' || i,
      (ARRAY['Elektronik','Fashion','Rumah','Buku'])[1 + i % 4], 1000 * (1 + i % 100)
      FROM generate_series(1, ${PRODUCTS}) i`);
    await query(s, `INSERT INTO inventory SELECT i, 1000 FROM generate_series(1, ${PRODUCTS}) i
      WHERE i % ${n} = ${s.index}`);
    await query(s, `INSERT INTO customers SELECT i, 'Pelanggan ' || i,
      (ARRAY['Jakarta','Bandung','Surabaya','Medan','Makassar'])[1 + i % 5], 10000000
      FROM generate_series(1, ${CUSTOMERS}) i WHERE i % ${n} = ${s.index}`);
    // id pesanan diturunkan dari nomor urut agar datanya identik di konfigurasi 1/2/3 shard
    await query(s, `INSERT INTO orders (id, customer_id, total)
      SELECT md5('o' || i)::uuid, 1 + i % ${CUSTOMERS}, 1000 * (1 + (1 + i % ${PRODUCTS}) % 100)
      FROM generate_series(1, ${ORDERS}) i WHERE (1 + i % ${CUSTOMERS}) % ${n} = ${s.index}`);
    await query(s, `INSERT INTO order_items
      SELECT md5('o' || i)::uuid, 1 + i % ${PRODUCTS}, 1, 1000 * (1 + (1 + i % ${PRODUCTS}) % 100)
      FROM generate_series(1, ${ORDERS}) i WHERE (1 + i % ${CUSTOMERS}) % ${n} = ${s.index}`);
    await query(s, 'ANALYZE');
    const [c] = await query(s, 'SELECT (SELECT COUNT(*) FROM customers) AS c, (SELECT COUNT(*) FROM orders) AS o, (SELECT COUNT(*) FROM inventory) AS i');
    console.log(`${s.name}: ${c.c} pelanggan, ${c.o} pesanan, ${c.i} baris stok, ${PRODUCTS} produk (replika)`);
  }
  await Promise.all(shards.map((s) => s.pool.end()));
})().catch((e) => { console.error(e.message); process.exit(1); });
