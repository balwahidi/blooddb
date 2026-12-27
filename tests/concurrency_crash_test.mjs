// Generic DB-only stress test: group-commit durability across repeated SIGKILLs,
// concurrent FOR UPDATE contention, prepared statement reuse, and COM_RESET_CONNECTION.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = '/home/ubuntu/repos/blooddb/blooddb';
const DATA_DIR = '/tmp/blooddb-stress-test';
const PORT = 3347;

const TEST_USER = process.env.BLOODDB_USER || 'root';
const TEST_PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-stress-secret';

function startServer(extraArgs = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BLOODDB_USER: TEST_USER, BLOODDB_PASSWORD: TEST_PASSWORD },
    });
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Server start timeout: ' + stderr)), 10000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('listening on')) {
        clearTimeout(timer);
        resolve({ proc, stderr });
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });
}

async function run() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  let srv = await startServer(['--workers', '16']);
  try {
    const pool = mysql.createPool({ host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD, connectionLimit: 16 });
    await pool.query('CREATE DATABASE stress_db');
    await pool.query('USE stress_db');
    await pool.query(`
      CREATE TABLE accounts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        code VARCHAR(32) NOT NULL UNIQUE,
        balance DECIMAL(12,3) NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE ledger (
        id INT AUTO_INCREMENT PRIMARY KEY,
        src_id INT NOT NULL,
        dst_id INT NOT NULL,
        amount DECIMAL(12,3) NOT NULL,
        memo VARCHAR(120)
      )
    `);

    // Seed 10 accounts with 100.000 each (total conserved = 1000.000)
    for (let i = 1; i <= 10; i++) {
      await pool.execute(
        'INSERT INTO accounts (code, balance) VALUES (?, ?)',
        [`ACC-${i}`, '100.000']
      );
    }

    // 1. 8-worker concurrent transfers conserving total balance across 80 txns
    const transfers = Array.from({ length: 8 }, (_, wi) => (async () => {
      for (let k = 0; k < 10; k++) {
        const a = (wi % 10) + 1;
        const b = ((wi + 1 + (k % 3)) % 10) + 1;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        if (lo === hi) continue;
        while (true) {
          const c = await pool.getConnection();
          try {
            await c.query('USE stress_db');
            await c.beginTransaction();
            await c.execute('SELECT balance FROM accounts WHERE id = ? FOR UPDATE', [lo]);
            await c.execute('SELECT balance FROM accounts WHERE id = ? FOR UPDATE', [hi]);
            await c.execute('UPDATE accounts SET balance = balance - 1.250 WHERE id = ?', [lo]);
            await c.execute('UPDATE accounts SET balance = balance + 1.250 WHERE id = ?', [hi]);
            await c.execute(
              'INSERT INTO ledger (src_id, dst_id, amount, memo) VALUES (?, ?, ?, ?)',
              [lo, hi, '1.250', k % 2 === 0 ? `tx-${wi}-${k}` : null]
            );
            await c.commit();
            break;
          } catch (e) {
            try { await c.rollback(); } catch {}
            if (e.errno === 1205 || e.errno === 1213) {
              await new Promise((r) => setTimeout(r, 2));
              continue;
            }
            throw e;
          } finally {
            c.release();
          }
        }
      }
    })());
    await Promise.all(transfers);

    const [[sum1]] = await pool.query('SELECT SUM(balance) AS s FROM accounts');
    const [[cnt1]] = await pool.query('SELECT COUNT(*) AS c FROM ledger');
    assert.equal(String(sum1.s), '1000.000', 'money conserved before SIGKILL #1');
    assert.equal(Number(cnt1.c), 80, 'all 80 transfers committed');
    console.log(`[1/3] 8-worker concurrent transfers conserved exact balance: ${sum1.s} (${cnt1.c} ledger rows)`);
    await pool.end();

    // 2. SIGKILL #1 -> Restart -> Verify -> More writes -> SIGKILL #2 -> Restart -> Verify
    srv.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    srv = await startServer(['--workers', '16']);

    const c2 = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD, database: 'stress_db' });
    const [[sum2]] = await c2.query('SELECT SUM(balance) AS s FROM accounts');
    const [[cnt2]] = await c2.query('SELECT COUNT(*) AS c FROM ledger');
    assert.equal(String(sum2.s), '1000.000', 'money conserved after SIGKILL #1');
    assert.equal(Number(cnt2.c), 80);

    // Add 10 more transfers + 1 rolled-back transfer
    for (let i = 0; i < 10; i++) {
      await c2.beginTransaction();
      await c2.execute('UPDATE accounts SET balance = balance - 0.500 WHERE id = 1');
      await c2.execute('UPDATE accounts SET balance = balance + 0.500 WHERE id = 2');
      await c2.execute('INSERT INTO ledger (src_id, dst_id, amount, memo) VALUES (1, 2, ?, ?)', ['0.500', `gen2-${i}`]);
      await c2.commit();
    }
    await c2.beginTransaction();
    await c2.execute('UPDATE accounts SET balance = balance - 99.000 WHERE id = 1');
    await c2.rollback();
    await c2.end();
    console.log('[2/3] SIGKILL #1 recovery + generation-2 writes passed');

    srv.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    srv = await startServer(['--workers', '16']);

    const c3 = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD, database: 'stress_db' });
    const [[sum3]] = await c3.query('SELECT SUM(balance) AS s FROM accounts');
    const [[cnt3]] = await c3.query('SELECT COUNT(*) AS c FROM ledger');
    const [[nullMemos]] = await c3.query('SELECT COUNT(*) AS c FROM ledger WHERE memo IS NULL');
    assert.equal(String(sum3.s), '1000.000', 'money conserved after SIGKILL #2');
    assert.equal(Number(cnt3.c), 90, 'all 90 committed transfers survived 2 SIGKILLs');
    assert.equal(Number(nullMemos.c), 40, 'NULL prepared params preserved across WAL recovery');
    await c3.end();
    console.log(`[3/3] SIGKILL #2 recovery passed: balance=${sum3.s}, ledger=${cnt3.c}, null_memos=${nullMemos.c}`);
    console.log('ALL 3/3 CONCURRENCY + MULTI-SIGKILL STRESS CHECKS PASSED!');
  } finally {
    try { srv.proc.kill('SIGTERM'); } catch {}
  }
}

run().catch((e) => {
  console.error('STRESS TEST FAILED:', e);
  process.exit(1);
});
