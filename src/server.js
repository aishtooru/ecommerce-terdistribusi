const express = require('express');
const path = require('path');
const { randomUUID } = require('crypto');
const { shards, shardFor, query, scatter, readAny } = require('./db');
const { runTransaction, recover } = require('./twopc');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

const h = (fn) => (req, res, next) => fn(req, res).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
const posInt = (v, name, max = 2147483647) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw fail(400, `${name} tidak valid`);
  return n;
};
const sum = (rows, k) => rows.reduce((a, r) => a + Number(r[k]), 0);

app.get('/health', h(async (req, res) => {
  const status = await Promise.all(shards.map((s) =>
    query(s, 'SELECT 1').then(() => [s.name, 'up'], () => [s.name, 'down'])));
  res.json({ shard_count: shards.length, shards: Object.fromEntries(status) });
}));

// ---------- Query SATU SHARD ----------
app.get('/customers/:id', h(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const shard = shardFor(id);
  const [customer] = await query(shard, 'SELECT id, name, city, balance FROM customers WHERE id = $1', [id]);
  if (!customer) throw fail(404, 'pelanggan tidak ditemukan');
  const orders = await query(shard,
    'SELECT id, total, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 10', [id]);
  res.json({ shard: shard.name, ...customer, orders });
}));

// ---------- SCATTER-GATHER ----------
app.get('/customers', h(async (req, res) => {
  const limit = posInt(req.query.limit || 50, 'limit', 100);
  const page = posInt(req.query.page || 1, 'page', 100);
  // Tiap shard harus mengirim page*limit baris agar hasil gabungan benar
  const { rows, missing } = await scatter(
    'SELECT id, name, city FROM customers ORDER BY id LIMIT $1', [page * limit],
    { partial: req.query.partial === 'true' });
  const data = rows.flat().sort((a, b) => a.id - b.id).slice((page - 1) * limit, page * limit);
  res.json({ page, limit, missing_shards: missing, data });
}));

// ---------- TABEL REPLIKASI ----------
app.get('/products', h(async (req, res) => {
  res.json(await readAny('SELECT id, name, category, price FROM products ORDER BY id LIMIT 50'));
}));

app.get('/products/:id', h(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const [product] = await readAny('SELECT id, name, category, price FROM products WHERE id = $1', [id]);
  if (!product) throw fail(404, 'produk tidak ditemukan');
  const shard = shardFor(id);
  const [inv] = await query(shard, 'SELECT stock FROM inventory WHERE product_id = $1', [id]);
  res.json({ ...product, stock: inv.stock, stock_shard: shard.name });
}));

// Tulis ke tabel replikasi: semua replika lewat 2PC (write-all, read-one)
app.put('/products/:id/price', h(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const price = posInt(req.body?.price, 'price');
  const tx = await runTransaction(shards.map((shard) => ({
    shard,
    work: async (c) => {
      const r = await c.query('UPDATE products SET price = $1 WHERE id = $2', [price, id]);
      if (!r.rowCount) throw fail(404, 'produk tidak ditemukan');
    },
  })));
  res.json({ id, price, transaction: tx });
}));

// ---------- TRANSAKSI LINTAS SHARD: checkout ----------
app.post('/checkout', h(async (req, res) => {
  const customerId = posInt(req.body?.customer_id, 'customer_id');
  const productId = posInt(req.body?.product_id, 'product_id');
  const qty = posInt(req.body?.qty, 'qty', 1000);

  const [product] = await readAny('SELECT price FROM products WHERE id = $1', [productId]);
  if (!product) throw fail(404, 'produk tidak ditemukan');
  const total = product.price * qty;
  const orderId = randomUUID();
  const custShard = shardFor(customerId);
  const stockShard = shardFor(productId);

  const debitAndOrder = async (c) => {
    const r = await c.query(
      'UPDATE customers SET balance = balance - $1 WHERE id = $2 AND balance >= $1', [total, customerId]);
    if (!r.rowCount) throw fail(409, 'saldo tidak cukup atau pelanggan tidak ada');
    await c.query('INSERT INTO orders (id, customer_id, total) VALUES ($1, $2, $3)', [orderId, customerId, total]);
    await c.query('INSERT INTO order_items (order_id, product_id, qty, price) VALUES ($1, $2, $3, $4)',
      [orderId, productId, qty, product.price]);
  };
  const reduceStock = async (c) => {
    const r = await c.query(
      'UPDATE inventory SET stock = stock - $1 WHERE product_id = $2 AND stock >= $1', [qty, productId]);
    if (!r.rowCount) throw fail(409, 'stok tidak cukup');
  };

  const participants = custShard === stockShard
    ? [{ shard: custShard, work: async (c) => { await debitAndOrder(c); await reduceStock(c); } }]
    : [{ shard: custShard, work: debitAndOrder }, { shard: stockShard, work: reduceStock }];

  const tx = await runTransaction(participants, { failpoint: req.query.failpoint });
  res.status(tx.pending.length ? 202 : 201).json({
    order_id: orderId, total, customer_shard: custShard.name, stock_shard: stockShard.name, transaction: tx,
  });
}));

// ---------- AGREGASI LINTAS SHARD ----------
app.get('/reports/sales', h(async (req, res) => {
  const partial = req.query.partial === 'true';
  const totals = await scatter('SELECT COUNT(*) AS orders, COALESCE(SUM(total),0) AS revenue FROM orders', [], { partial });
  // Semua grup diambil (bukan top-5 per shard) supaya peringkat gabungan tidak salah
  const items = await scatter(
    'SELECT product_id, SUM(qty) AS qty, SUM(qty*price) AS revenue FROM order_items GROUP BY product_id', [], { partial });
  const orders = sum(totals.rows.flat(), 'orders');
  const revenue = sum(totals.rows.flat(), 'revenue');
  const byProduct = new Map();
  for (const r of items.rows.flat()) {
    const p = byProduct.get(r.product_id) || { product_id: r.product_id, qty: 0, revenue: 0 };
    p.qty += Number(r.qty);
    p.revenue += Number(r.revenue);
    byProduct.set(r.product_id, p);
  }
  res.json({
    total_orders: orders,
    total_revenue: revenue,
    average_order: orders ? Math.round(revenue / orders) : 0, // dari SUM/COUNT, bukan rata-rata dari rata-rata
    top_products: [...byProduct.values()].sort((a, b) => b.revenue - a.revenue || a.product_id - b.product_id).slice(0, 5),
    missing_shards: [...new Set([...totals.missing, ...items.missing])],
  });
}));

app.use((err, req, res, next) => {
  const status = err.status || (err.code === '55P03' ? 409 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message, shard: err.shard });
});

let recovering = false;
async function tick() {
  if (recovering) return;
  recovering = true;
  try { await recover(); } finally { recovering = false; }
}
tick();
setInterval(tick, 3000);

app.listen(3000, () => console.log(`Aplikasi di http://localhost:3000 dengan ${shards.length} shard`));
