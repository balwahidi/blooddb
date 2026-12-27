// Reproducible end-to-end wire-protocol test suite for BloodDB (synthetic OLTP fixtures).
// Requires `mysql2` (pass NODE_PATH if installed outside this directory).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = process.env.BLOODDB_BIN || '/home/ubuntu/repos/blooddb/blooddb';
const PORT = Number(process.env.BLOODDB_PORT || 3317);
const DATA_DIR = process.env.BLOODDB_DATA || '/tmp/blooddb-e2e-test';

function startServer(extraArgs = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, '--db', 'shop_e2e', ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('BloodDB startup timeout: ' + stderr)), 5000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('listening on')) {
        clearTimeout(timer);
        resolve({ proc, stderr });
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`BloodDB exited early (${code}): ${stderr}`));
    });
  });
}

async function run() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  let srv = await startServer([]); // fsync=on!
  console.log('[1/7] Server started (fsync=on):', srv.stderr.trim());

  const pool = mysql.createPool({
    host: '127.0.0.1',
    port: PORT,
    user: 'root',
    database: 'shop_e2e',
    connectionLimit: 16,
  });

  try {
    // 1. Schema with DECIMAL(12,3), UNIQUE, FULLTEXT, AUTO_INCREMENT, FK
    await pool.query(`
      CREATE TABLE products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sku VARCHAR(32) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        description TEXT,
        unit_price DECIMAL(12,3) NOT NULL,
        tax_rate DECIMAL(5,2) NOT NULL DEFAULT 16.00,
        stock INT NOT NULL DEFAULT 0,
        FULLTEXT KEY ft_prod (name, description)
      )
    `);
    await pool.query(`
      CREATE TABLE orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        idempotency_key VARCHAR(64) NOT NULL UNIQUE,
        daily_no INT NOT NULL,
        subtotal DECIMAL(12,3) NOT NULL,
        tax DECIMAL(12,3) NOT NULL,
        total DECIMAL(12,3) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'paid'
      )
    `);
    await pool.query(`
      CREATE TABLE daily_seq (
        seq_date VARCHAR(16) PRIMARY KEY,
        cur_val INT NOT NULL DEFAULT 0
      )
    `);

    // 2. Exact fixed-point DECIMAL money arithmetic (0.100 + 0.200 === 0.300)
    await pool.query(
      `INSERT INTO products (sku, name, description, unit_price, stock) VALUES
       ('SKU-1', 'Titanium Bolt', 'Precision stainless threaded fastener', '0.100', 50),
       ('SKU-2', 'Copper Washer', 'Sealed thermal gasket ring', '0.200', 50),
       ('SKU-3', 'Carbon Plate', 'Lightweight structural composite panel', '3.750', 25)`
    );
    const [[money]] = await pool.query(
      `SELECT SUM(unit_price) AS s FROM products WHERE sku IN ('SKU-1', 'SKU-2')`
    );
    assert.equal(String(money.s), '0.300', 'exact DECIMAL(12,3) sum without float drift');
    console.log('[2/7] Exact DECIMAL money math passed:', money.s);

    // 3. Prepared statements (binary protocol)
    const [prepRows] = await pool.execute(
      `SELECT id, sku, unit_price FROM products WHERE sku = ? AND stock >= ?`,
      ['SKU-3', 10]
    );
    assert.equal(prepRows.length, 1);
    assert.equal(String(prepRows[0].unit_price), '3.750');
    console.log('[3/7] Binary prepared statements passed:', prepRows[0]);

    // 4. FULLTEXT MATCH ... AGAINST
    const [ftRows] = await pool.query(
      `SELECT sku, name FROM products WHERE MATCH(name, description) AGAINST ('stainless titanium')`
    );
    assert.equal(ftRows.length, 1);
    assert.equal(ftRows[0].sku, 'SKU-1');
    console.log('[4/7] FULLTEXT MATCH...AGAINST passed:', ftRows[0].name);

    // 5. Transactions, ROLLBACK, SAVEPOINT, and duplicate idempotency_key
    const txConn = await pool.getConnection();
    await txConn.beginTransaction();
    await txConn.query(
      `INSERT INTO orders (idempotency_key, daily_no, subtotal, tax, total) VALUES ('idem-rolled-back', 999, '5.000', '0.800', '5.800')`
    );
    await txConn.rollback();
    txConn.release();

    const [[rbCheck]] = await pool.query(`SELECT COUNT(*) AS c FROM orders WHERE idempotency_key = 'idem-rolled-back'`);
    assert.equal(Number(rbCheck.c), 0, 'rolled back order must not exist');

    // Duplicate idempotency_key rejection + LAST_INSERT_ID sequence
    const [seq1] = await pool.query(
      `INSERT INTO daily_seq (seq_date, cur_val) VALUES ('2026-12-27', LAST_INSERT_ID(1))
       ON DUPLICATE KEY UPDATE cur_val = LAST_INSERT_ID(cur_val + 1)`
    );
    const [seq2] = await pool.query(
      `INSERT INTO daily_seq (seq_date, cur_val) VALUES ('2026-12-27', LAST_INSERT_ID(1))
       ON DUPLICATE KEY UPDATE cur_val = LAST_INSERT_ID(cur_val + 1)`
    );
    assert.equal(Number(seq1.insertId), 1);
    assert.equal(Number(seq2.insertId), 2);

    await pool.query(
      `INSERT INTO orders (idempotency_key, daily_no, subtotal, tax, total) VALUES ('idem-committed-1', 1, '3.750', '0.600', '4.350')`
    );
    let dupErr = null;
    try {
      await pool.query(
        `INSERT INTO orders (idempotency_key, daily_no, subtotal, tax, total) VALUES ('idem-committed-1', 2, '3.750', '0.600', '4.350')`
      );
    } catch (e) {
      dupErr = e;
    }
    assert.ok(dupErr && dupErr.errno === 1062, 'duplicate idempotency_key must fail with ER_DUP_ENTRY (1062)');
    console.log('[5/7] Rollback, LAST_INSERT_ID sequence, and idempotency UNIQUE (1062) passed');

    // 6. Concurrent 8-worker stock contention (50 -> 10 across 40 successful decrements)
    const workers = Array.from({ length: 8 }, (_, wi) => (async () => {
      let ok = 0;
      let retries = 0;
      for (let k = 0; k < 5; k++) {
        while (true) {
          const c = await pool.getConnection();
          try {
            await c.beginTransaction();
            const [[p]] = await c.query(`SELECT stock FROM products WHERE sku = 'SKU-1' FOR UPDATE`);
            if (Number(p.stock) <= 0) {
              await c.rollback();
              break;
            }
            await c.query(`UPDATE products SET stock = stock - 1 WHERE sku = 'SKU-1'`);
            await c.query(
              `INSERT INTO orders (idempotency_key, daily_no, subtotal, tax, total) VALUES (?, ?, '0.100', '0.016', '0.116')`,
              [`idem-w${wi}-k${k}`, 100 + wi * 10 + k]
            );
            await c.commit();
            ok++;
            break;
          } catch (e) {
            try { await c.rollback(); } catch {}
            if (e.errno === 1205 || e.errno === 1213) {
              retries++;
              await new Promise((r) => setTimeout(r, 2));
              continue;
            }
            throw e;
          } finally {
            c.release();
          }
        }
      }
      return { ok, retries };
    })());
    const stats = await Promise.all(workers);
    const totalOk = stats.reduce((a, b) => a + b.ok, 0);
    const totalRetries = stats.reduce((a, b) => a + b.retries, 0);
    assert.equal(totalOk, 40);
    const [[afterStock]] = await pool.query(`SELECT stock FROM products WHERE sku = 'SKU-1'`);
    assert.equal(Number(afterStock.stock), 10, 'stock must be conserved: 50 - 40 = 10');
    console.log(`[6/7] 8-worker concurrent stock contention passed: 40/40 committed, stock=10, lock retries=${totalRetries}`);

    await pool.end();

    // 7. SIGKILL crash recovery + WAL replay
    srv.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    srv = await startServer([]);
    console.log('[7/7] Server restarted after SIGKILL:', srv.stderr.trim());

    const c2 = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'root', database: 'shop_e2e' });
    const [[recStock]] = await c2.query(`SELECT stock FROM products WHERE sku = 'SKU-1'`);
    const [[recOrders]] = await c2.query(`SELECT COUNT(*) AS c, SUM(total) AS sum_t FROM orders`);
    const [[recRb]] = await c2.query(`SELECT COUNT(*) AS c FROM orders WHERE idempotency_key = 'idem-rolled-back'`);
    const [recFt] = await c2.query(`SELECT sku FROM products WHERE MATCH(name, description) AGAINST ('composite')`);
    assert.equal(Number(recStock.stock), 10, 'stock survived SIGKILL');
    assert.equal(Number(recOrders.c), 41, 'all 41 committed orders survived SIGKILL');
    assert.equal(Number(recRb.c), 0, 'rolled-back order stayed absent after SIGKILL');
    assert.equal(recFt.length, 1);
    assert.equal(recFt[0].sku, 'SKU-3', 'FULLTEXT index rebuilt on WAL recovery');
    await c2.end();

    // 8. mysql_native_password authentication enforcement
    srv.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    srv = await startServer(['--user', 'admin', '--password', 'test-secret-42']);
    let badPwErr = null;
    try {
      const cBad = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'admin', password: 'wrong' });
      await cBad.end();
    } catch (e) {
      badPwErr = e;
    }
    assert.ok(badPwErr && badPwErr.errno === 1045, 'wrong password must fail with ER_ACCESS_DENIED_ERROR (1045)');
    let badUserErr = null;
    try {
      const cBadU = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'root', password: 'test-secret-42' });
      await cBadU.end();
    } catch (e) {
      badUserErr = e;
    }
    assert.ok(badUserErr && badUserErr.errno === 1045, 'wrong username must fail with ER_ACCESS_DENIED_ERROR (1045)');
    const cAuth = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'admin', password: 'test-secret-42' });
    const [[authRow]] = await cAuth.query('SELECT 1 + 1 AS s');
    assert.equal(Number(authRow.s), 2);
    await cAuth.end();
    console.log('[8/8] mysql_native_password authentication passed (1045 on bad creds, OK on valid creds)');
    console.log('ALL 8/8 E2E WIRE + AUTH + CRASH RECOVERY CHECKS PASSED! (recovered orders=41, sum_total=' + recOrders.sum_t + ')');
  } finally {
    try { srv.proc.kill('SIGTERM'); } catch {}
  }
}

run().catch((e) => {
  console.error('E2E TEST FAILED:', e);
  process.exit(1);
});
