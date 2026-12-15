// Koordinator Two-Phase Commit (presumed abort) di atas PREPARE TRANSACTION PostgreSQL.
const fs = require('fs');
const { randomUUID } = require('crypto');
const { shards, query, isDown, ShardDown } = require('./db');

const LOG_PATH = process.env.LOG_PATH || './coordinator.log';
const FAILPOINTS = process.env.ENABLE_FAILPOINTS === '1';

// Keputusan COMMIT ditulis ke disk (fsync) SEBELUM dikirim ke peserta.
const committed = new Set(
  fs.existsSync(LOG_PATH) ? fs.readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean) : []
);
const inFlight = new Set();

function logCommit(gid) {
  const fd = fs.openSync(LOG_PATH, 'a');
  fs.writeSync(fd, gid + '\n');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  committed.add(gid);
}

function crashIf(active, name) {
  if (FAILPOINTS && active === name) {
    console.error(`[failpoint] ${name}: koordinator sengaja dimatikan`);
    process.exit(1);
  }
}

// participants: [{ shard, work: async (client) => {} }]
async function runTransaction(participants, { failpoint } = {}) {
  const gid = `co_${randomUUID()}`;
  const conns = [];
  const distributed = participants.length > 1;
  inFlight.add(gid);
  try {
    // Fase 1: kerjakan lalu PREPARE di setiap peserta (voting)
    for (const [i, p] of participants.entries()) {
      let client;
      try {
        client = await p.shard.pool.connect();
      } catch (e) {
        throw new ShardDown(p.shard, e);
      }
      const onError = () => {};
      client.on('error', onError);
      const conn = { shard: p.shard, client, onError, broken: false, prepared: false };
      conns.push(conn);
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '2s'"); // cegah deadlock terdistribusi
        await p.work(client);
        if (FAILPOINTS && failpoint === 'vote_no' && i === participants.length - 1) {
          throw Object.assign(new Error('failpoint: peserta memilih ABORT'), { status: 409, code: 'XXFPT' });
        }
        if (distributed) {
          await client.query(`PREPARE TRANSACTION '${gid}'`);
          conn.prepared = true;
        }
      } catch (e) {
        if (!e.status && isDown(e)) {
          conn.broken = true;
          throw new ShardDown(p.shard, e);
        }
        throw e;
      }
    }

    // Satu peserta saja: cukup COMMIT lokal
    if (!distributed) {
      await conns[0].client.query('COMMIT');
      return { gid, mode: 'local', pending: [] };
    }

    crashIf(failpoint, 'crash_after_prepare');
    logCommit(gid); // titik keputusan
    crashIf(failpoint, 'crash_after_decision');

    // Fase 2: COMMIT. Peserta yang gagal dituntaskan oleh recover()
    const pending = [];
    for (const c of conns) {
      try {
        await c.client.query(`COMMIT PREPARED '${gid}'`);
      } catch (e) {
        c.broken = true;
        pending.push(c.shard.name);
      }
    }
    return { gid, mode: '2pc', pending };
  } catch (e) {
    if (!committed.has(gid)) {
      for (const c of conns) {
        if (c.broken) continue;
        try {
          await c.client.query(c.prepared ? `ROLLBACK PREPARED '${gid}'` : 'ROLLBACK');
        } catch {
          c.broken = true;
        }
      }
    }
    throw e;
  } finally {
    for (const c of conns) {
      c.client.removeListener('error', c.onError);
      c.client.release(c.broken);
    }
    inFlight.delete(gid);
  }
}

// Pemulihan: selesaikan transaksi "in-doubt" yang tertinggal di shard.
// Ada di log -> COMMIT. Tidak ada -> ROLLBACK (presumed abort).
async function recover() {
  for (const shard of shards) {
    try {
      const rows = await query(shard, "SELECT gid FROM pg_prepared_xacts WHERE database = current_database() AND gid LIKE 'co\\_%'");
      for (const { gid } of rows) {
        if (inFlight.has(gid)) continue;
        const action = committed.has(gid) ? 'COMMIT' : 'ROLLBACK';
        await query(shard, `${action} PREPARED '${gid}'`);
        console.log(`[recovery] ${shard.name}: ${action} ${gid}`);
      }
    } catch (e) {
      if (!(e instanceof ShardDown) && e.code !== '42704') console.error('[recovery]', e.message);
    }
  }
}

module.exports = { runTransaction, recover };
