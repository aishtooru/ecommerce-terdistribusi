// Router shard: semua pengetahuan tentang "data ada di mana" berada di sini.
const { Pool } = require('pg');

const hosts = (process.env.SHARD_HOSTS || 'localhost:5433,localhost:5434,localhost:5435').split(',');
const COUNT = Number(process.env.SHARD_COUNT || 3);
if (!(COUNT >= 1 && COUNT <= hosts.length)) throw new Error('SHARD_COUNT tidak valid');

const shards = hosts.slice(0, COUNT).map((h, index) => {
  const [host, port] = h.split(':');
  const pool = new Pool({
    host, port: Number(port), user: 'app', password: 'app', database: 'shop',
    max: Number(process.env.PG_POOL || 20),
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
    statement_timeout: 4000,
  });
  pool.on('error', () => {}); // koneksi idle putus saat node mati: jangan crash
  return { index, name: `shard${index + 1}`, pool };
});

// Kunci shard: hash modulo. customer_id untuk data pelanggan, product_id untuk stok.
const shardFor = (key) => shards[key % shards.length];

class ShardDown extends Error {
  constructor(shard, cause) {
    super(`${shard.name} tidak dapat dihubungi: ${cause.message}`);
    this.status = 503;
    this.shard = shard.name;
  }
}

// Error dari database yang hidup punya 'severity'. Selain itu (jaringan, timeout) atau shutdown = node mati.
const isDown = (e) => !e.severity || /^(57P|08)/.test(e.code);

async function query(shard, sql, params) {
  try {
    return (await shard.pool.query(sql, params)).rows;
  } catch (e) {
    throw isDown(e) ? new ShardDown(shard, e) : e;
  }
}

// Scatter-gather: kirim query ke semua shard secara paralel.
// partial=false -> gagal bila ada 1 shard mati (pilih konsistensi)
// partial=true  -> kembalikan yang ada + daftar shard yang hilang (pilih ketersediaan)
async function scatter(sql, params, { partial = false } = {}) {
  const results = await Promise.allSettled(shards.map((s) => query(s, sql, params)));
  const rows = [];
  const missing = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') rows.push(r.value);
    else if (partial && r.reason instanceof ShardDown) missing.push(shards[i].name);
    else throw r.reason;
  });
  return { rows, missing };
}

// Baca tabel replikasi: bergiliran antar shard, pindah ke replika lain bila mati.
let next = 0;
async function readAny(sql, params) {
  let last;
  const start = next++;
  for (let i = 0; i < shards.length; i++) {
    try {
      return await query(shards[(start + i) % shards.length], sql, params);
    } catch (e) {
      if (!(e instanceof ShardDown)) throw e;
      last = e;
    }
  }
  throw last;
}

module.exports = { shards, shardFor, query, scatter, readAny, ShardDown, isDown };
