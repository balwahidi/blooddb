// Repeatable synthetic OLTP benchmark comparing MariaDB and BloodDB over real mysql2 TCP connections.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const TARGET = process.env.BENCH_TARGET || 'blooddb';
const PORT = Number(process.env.BENCH_PORT || 3317);
const PID = Number(process.env.BENCH_PID || 0);
const DATA_DIR = process.env.BENCH_DATA_DIR || '';
const DB = 'oltp_bench';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarize(name, latNs, totalMs) {
  const sorted = [...latNs].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50) / 1e6;
  const p95 = percentile(sorted, 95) / 1e6;
  const p99 = percentile(sorted, 99) / 1e6;
  const ops = (latNs.length / totalMs) * 1000;
  return {
    name,
    n: latNs.length,
    p50_ms: Number(p50.toFixed(3)),
    p95_ms: Number(p95.toFixed(3)),
    p99_ms: Number(p99.toFixed(3)),
    ops_sec: Number(ops.toFixed(1)),
  };
}

function readRssMb(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Number((Number(m[1]) / 1024).toFixed(2)) : null;
  } catch {
    return null;
  }
}

function dirSizeKb(dir) {
  if (!dir) return null;
  try {
    const out = execSync(`du -sk "${dir}"`).toString().trim();
    return Number(out.split(/\s+/)[0]);
  } catch {
    return null;
  }
}

async function run() {
  const user = process.env.BLOODDB_USER || 'root';
  let password;
  if (TARGET === 'mariadb') {
    password = process.env.MARIADB_PASSWORD ?? process.env.BLOODDB_PASSWORD ?? '';
  } else {
    password = process.env.BLOODDB_PASSWORD || '';
    if (!password) {
      throw new Error('BLOODDB_PASSWORD is required when running oltp_bench against BloodDB (fail-closed auth)');
    }
  }
  const admin = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user, password });
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();

  const pool = mysql.createPool({
    host: '127.0.0.1',
    port: PORT,
    user,
    password,
    database: DB,
    connectionLimit: 16,
  });

  await pool.query(`
    CREATE TABLE products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      sku VARCHAR(32) NOT NULL UNIQUE,
      category_id INT NOT NULL,
      name VARCHAR(120) NOT NULL,
      description TEXT,
      unit_price DECIMAL(12,3) NOT NULL,
      tax_rate DECIMAL(5,2) NOT NULL DEFAULT 16.00,
      stock INT NOT NULL DEFAULT 10000,
      KEY idx_cat (category_id),
      FULLTEXT KEY ft_prod (name, description)
    )
  `);
  await pool.query(`
    CREATE TABLE orders (
      id INT AUTO_INCREMENT PRIMARY KEY,
      idempotency_key VARCHAR(64) NOT NULL UNIQUE,
      order_type VARCHAR(24) NOT NULL,
      subtotal DECIMAL(12,3) NOT NULL,
      tax DECIMAL(12,3) NOT NULL,
      total DECIMAL(12,3) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'paid',
      KEY idx_status (status)
    )
  `);
  await pool.query(`
    CREATE TABLE order_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id INT NOT NULL,
      product_id INT NOT NULL,
      qty INT NOT NULL,
      unit_price DECIMAL(12,3) NOT NULL,
      line_total DECIMAL(12,3) NOT NULL,
      KEY idx_oi_order (order_id)
    )
  `);
  await pool.query(`
    CREATE TABLE dispatch_jobs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id INT NOT NULL,
      queue_name VARCHAR(32) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'pending',
      KEY idx_dj_status (status)
    )
  `);

  // Seed 500 synthetic catalog items
  const words = ['Widget', 'Gadget', 'Sensor', 'Module', 'Relay', 'Switch', 'Adapter', 'Bracket', 'Valve', 'Conduit'];
  const descWords = ['steel', 'copper', 'sealed', 'compact', 'modular', 'precision', 'thermal', 'alloy', 'heavy', 'standard'];
  for (let i = 1; i <= 500; i++) {
    const w = words[i % words.length];
    const d1 = descWords[i % descWords.length];
    const d2 = descWords[(i * 3) % descWords.length];
    const price = ((i % 25) + 1.25).toFixed(3);
    await pool.query(
      `INSERT INTO products (sku, category_id, name, description, unit_price, stock) VALUES (?, ?, ?, ?, ?, 100000)`,
      [`SKU-${String(i).padStart(4, '0')}`, (i % 10) + 1, `${w} Item ${i}`, `${d1} ${d2} catalog spec ${i}`, price]
    );
  }
  // Seed 300 baseline orders
  for (let i = 1; i <= 300; i++) {
    await pool.query(
      `INSERT INTO orders (idempotency_key, order_type, subtotal, tax, total, status) VALUES (?, ?, '10.000', '1.600', '11.600', ?)`,
      [`seed-ord-${i}`, i % 2 === 0 ? 'standard' : 'express', i % 10 === 0 ? 'refunded' : 'paid']
    );
  }

  const results = [];

  // 1. PK Point Lookup (1,000 ops)
  {
    const lats = [];
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      const id = (i % 500) + 1;
      const s = process.hrtime.bigint();
      await pool.query(`SELECT id, sku, name, unit_price, stock FROM products WHERE id = ?`, [id]);
      lats.push(Number(process.hrtime.bigint() - s));
    }
    results.push(summarize('pk_point_lookup', lats, performance.now() - t0));
  }

  // 2. Secondary Unique Index Lookup (1,000 ops)
  {
    const lats = [];
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      const key = `seed-ord-${(i % 300) + 1}`;
      const s = process.hrtime.bigint();
      await pool.query(`SELECT id, total, status FROM orders WHERE idempotency_key = ?`, [key]);
      lats.push(Number(process.hrtime.bigint() - s));
    }
    results.push(summarize('secondary_unique_lookup', lats, performance.now() - t0));
  }

  // 3. FULLTEXT Search (200 ops)
  {
    const lats = [];
    const terms = ['steel', 'copper', 'sealed', 'thermal', 'alloy'];
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const q = terms[i % terms.length];
      const s = process.hrtime.bigint();
      await pool.query(`SELECT id, sku, name FROM products WHERE MATCH(name, description) AGAINST (?) LIMIT 10`, [q]);
      lats.push(Number(process.hrtime.bigint() - s));
    }
    results.push(summarize('fulltext_search', lats, performance.now() - t0));
  }

  // 4. Transactional Order Write (300 txns: FOR UPDATE + UPDATE + 3 INSERTs + COMMIT)
  {
    const lats = [];
    const t0 = performance.now();
    const conn = await pool.getConnection();
    for (let i = 0; i < 300; i++) {
      const pid = (i % 50) + 1;
      const s = process.hrtime.bigint();
      await conn.beginTransaction();
      await conn.query(`SELECT stock, unit_price FROM products WHERE id = ? FOR UPDATE`, [pid]);
      await conn.query(`UPDATE products SET stock = stock - 1 WHERE id = ?`, [pid]);
      const [ord] = await conn.query(
        `INSERT INTO orders (idempotency_key, order_type, subtotal, tax, total, status) VALUES (?, 'standard', '5.000', '0.800', '5.800', 'paid')`,
        [`chk-${i}`]
      );
      await conn.query(
        `INSERT INTO order_items (order_id, product_id, qty, unit_price, line_total) VALUES (?, ?, 1, '5.000', '5.000')`,
        [ord.insertId, pid]
      );
      await conn.query(
        `INSERT INTO dispatch_jobs (order_id, queue_name, status) VALUES (?, 'fulfillment', 'pending')`,
        [ord.insertId]
      );
      await conn.commit();
      lats.push(Number(process.hrtime.bigint() - s));
    }
    conn.release();
    results.push(summarize('oltp_write_tx', lats, performance.now() - t0));
  }

  // 5. Concurrent 8-worker mixed OLTP load (800 ops: 70% read / 30% tx write)
  {
    const lats = [];
    const t0 = performance.now();
    await Promise.all(
      Array.from({ length: 8 }, (_, wi) => (async () => {
        for (let k = 0; k < 100; k++) {
          const s = process.hrtime.bigint();
          if (k % 10 < 7) {
            await pool.query(`SELECT id, sku, unit_price, stock FROM products WHERE id = ?`, [((wi * 37 + k) % 500) + 1]);
          } else {
            const pid = 100 + wi * 10 + (k % 10); // disjoint per worker to measure throughput
            const c = await pool.getConnection();
            try {
              await c.beginTransaction();
              await c.query(`SELECT stock FROM products WHERE id = ? FOR UPDATE`, [pid]);
              await c.query(`UPDATE products SET stock = stock - 1 WHERE id = ?`, [pid]);
              const [ord] = await c.query(
                `INSERT INTO orders (idempotency_key, order_type, subtotal, tax, total, status) VALUES (?, 'standard', '3.500', '0.560', '4.060', 'paid')`,
                [`conc-w${wi}-k${k}`]
              );
              await c.query(
                `INSERT INTO order_items (order_id, product_id, qty, unit_price, line_total) VALUES (?, ?, 1, '3.500', '3.500')`,
                [ord.insertId, pid]
              );
              await c.commit();
            } finally {
              c.release();
            }
          }
          lats.push(Number(process.hrtime.bigint() - s));
        }
      })())
    );
    results.push(summarize('concurrent_8w_mixed', lats, performance.now() - t0));
  }

  // 6. Reporting Aggregation (100 ops)
  {
    const lats = [];
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      const s = process.hrtime.bigint();
      await pool.query(
        `SELECT status, COUNT(*) AS cnt, SUM(subtotal) AS sub, SUM(tax) AS tax, SUM(total) AS tot FROM orders GROUP BY status`
      );
      lats.push(Number(process.hrtime.bigint() - s));
    }
    results.push(summarize('report_agg_group_by', lats, performance.now() - t0));
  }

  const rssMb = readRssMb(PID);
  const diskKb = dirSizeKb(DATA_DIR);
  await pool.end();

  console.log(JSON.stringify({ target: TARGET, rss_mb: rssMb, disk_kb: diskKb, results }, null, 2));
}

run().catch((e) => {
  console.error('BENCH FAILED:', e);
  process.exit(1);
});
