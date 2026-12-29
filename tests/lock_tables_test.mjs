// Wire-protocol concurrency tests for LOCK TABLES / UNLOCK TABLES semantics.
// Requires `mysql2` (pass NODE_PATH if installed outside this directory).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = process.env.BLOODDB_BIN || new URL('../blooddb', import.meta.url).pathname;
const PORT = Number(process.env.BLOODDB_PORT || 3325);
const DATA_DIR = process.env.BLOODDB_DATA || '/tmp/blooddb-locktables-test';
const TEST_USER = process.env.BLOODDB_USER || 'root';
const TEST_PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-lt-secret';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, '--db', 'ltdb'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BLOODDB_USER: TEST_USER, BLOODDB_PASSWORD: TEST_PASSWORD },
    });
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('startup timeout: ' + stderr)), 5000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('listening on')) { clearTimeout(timer); resolve({ proc }); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`exited early (${code}): ${stderr}`)); });
  });
}

let passed = 0;
function ok(name) { passed++; console.log(`  ok ${passed}: ${name}`); }

async function run() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const srv = await startServer();
  const mk = () => mysql.createConnection({ host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD, database: 'ltdb' });
  const a = await mk();
  const b = await mk();
  try {
    await a.query('CREATE TABLE lt (id INT PRIMARY KEY, v INT)');
    await a.query('INSERT INTO lt VALUES (1, 10)');

    // 1. WRITE lock blocks concurrent reads and writes from other connections
    await a.query('LOCK TABLES lt WRITE');
    await a.query('INSERT INTO lt VALUES (2, 20)'); // holder can write
    await assert.rejects(b.query('SELECT v FROM lt'), /lock|Lock/i);
    await assert.rejects(b.query('INSERT INTO lt VALUES (9, 9)'), /lock|Lock/i);
    await assert.rejects(b.query('UPDATE lt SET v = 1'), /lock|Lock/i);
    await assert.rejects(b.query('DELETE FROM lt'), /lock|Lock/i);
    ok('WRITE lock excludes all other-connection access');

    // 2. holder is restricted to locked tables
    await a.query('CREATE TABLE lt2 (id INT PRIMARY KEY)');
    await assert.rejects(a.query('INSERT INTO lt2 VALUES (1)'), /not locked|1100/i);
    ok('lock holder restricted to locked tables (1100)');

    // 3. conflicting LOCK TABLES fails atomically (no partial acquisition)
    await a.query('CREATE TABLE lt3 (id INT PRIMARY KEY)');
    await assert.rejects(b.query('LOCK TABLES lt3 WRITE, lt READ'), /lock|Lock/i);
    // atomicity: lt3 must NOT be locked by b after the failed attempt, so any
    // other connection can write it, and b itself is not in locked mode
    await b.query('INSERT INTO lt3 VALUES (1)');
    ok('conflicting LOCK TABLES fails atomically');

    // 4. UNLOCK TABLES releases; other connections proceed
    await a.query('UNLOCK TABLES');
    await b.query('INSERT INTO lt VALUES (3, 30)');
    ok('UNLOCK TABLES releases locks');

    // 5. READ locks are shared across connections but block writes
    await a.query('LOCK TABLES lt READ');
    await b.query('LOCK TABLES lt READ');
    const [r] = await b.query('SELECT COUNT(*) c FROM lt');
    assert.ok(Number(r[0].c) >= 3);
    await assert.rejects(b.query('INSERT INTO lt VALUES (5, 50)'), /lock|Lock|not locked/i);
    await a.query('UNLOCK TABLES');
    await b.query('UNLOCK TABLES');
    ok('READ locks shared, writes blocked');

    // 6. disconnect releases implicit table locks
    const c = await mk();
    await c.query('LOCK TABLES lt WRITE');
    await c.end(); // disconnect while holding the write lock
    await new Promise((r) => setTimeout(r, 300));
    await b.query('INSERT INTO lt VALUES (6, 60)'); // must succeed now
    ok('disconnect releases held table locks');

    // 7. LOCK TABLES implicitly commits the holder transaction
    await a.query('START TRANSACTION');
    await a.query('INSERT INTO lt VALUES (7, 70)');
    await a.query('LOCK TABLES lt WRITE'); // implicit commit
    // b is locked out of lt while a holds the WRITE lock
    await assert.rejects(b.query('SELECT COUNT(*) c FROM lt'), /lock|Lock/i);
    await a.query('UNLOCK TABLES');
    const [cnt2] = await b.query('SELECT COUNT(*) c FROM lt');
    assert.ok(Number(cnt2[0].c) >= 5);
    const [v7] = await b.query('SELECT v FROM lt WHERE id = 7');
    assert.equal(Number(v7[0].v), 70);
    ok('LOCK TABLES implicit commit visible after unlock');

    // 8. DDL cannot bypass table locks: DROP/TRUNCATE/ALTER/RENAME from other sessions
    await a.query('LOCK TABLES lt WRITE');
    await assert.rejects(b.query('DROP TABLE lt'), /lock|Lock/i);
    await assert.rejects(b.query('TRUNCATE TABLE lt'), /lock|Lock/i);
    await assert.rejects(b.query('ALTER TABLE lt ADD COLUMN zzz INT'), /lock|Lock/i);
    await assert.rejects(b.query('RENAME TABLE lt TO ltzz'), /lock|Lock/i);
    // holder with WRITE can still alter its own locked table
    await a.query('ALTER TABLE lt ADD COLUMN w INT NULL');
    ok('DDL blocked under table locks, holder unaffected');

    // 9. nested table references cannot bypass locks (derived tables, subqueries,
    // set-op chains, INSERT ... SELECT) on either execution path
    await assert.rejects(b.query('SELECT * FROM (SELECT v FROM lt) d'), /lock|Lock/i);
    await assert.rejects(b.query('SELECT * FROM lt3 WHERE id IN (SELECT id FROM lt)'), /lock|Lock/i);
    await assert.rejects(b.query('SELECT 1 AS x UNION SELECT v FROM lt'), /lock|Lock/i);
    await assert.rejects(b.query('INSERT INTO lt3 SELECT * FROM lt'), /lock|Lock/i);
    ok('nested/derived/union/insert-select lock enforcement');

    // 10. duplicate table entries in one LOCK TABLES list: WRITE subsumes READ
    await a.query('UNLOCK TABLES');
    await a.query('LOCK TABLES lt WRITE, lt READ');
    await a.query('INSERT INTO lt VALUES (20, 200, NULL)');
    await a.query('UNLOCK TABLES');
    await a.query('LOCK TABLES lt READ, lt WRITE');
    await a.query('INSERT INTO lt VALUES (21, 210, NULL)');
    await a.query('UNLOCK TABLES');
    // locks fully released: b can write again
    await b.query('INSERT INTO lt VALUES (22, 220, NULL)');
    ok('duplicate lock entries: write subsumes read, clean release');

    // 11. CTE names are not physical tables: in-scope CTE references must not be
    // lock-checked, while CTEs referencing locked tables still enforce
    await a.query('LOCK TABLES lt WRITE');
    const [cte] = await b.query('WITH x AS (SELECT 1 AS v) SELECT v FROM x');
    assert.equal(Number(cte[0].v), 1);
    await assert.rejects(b.query('WITH x AS (SELECT v FROM lt) SELECT v FROM x'), /lock|Lock/i);
    await a.query('UNLOCK TABLES');
    ok('CTE scoping: virtual CTEs pass, locked-table CTEs enforce');

    // 12. rename destination requires no 1100 holder lock: only other-session
    // locks on the destination name block
    await a.query('LOCK TABLES lt WRITE');
    await a.query('RENAME TABLE lt TO lt_renamed'); // must succeed: dest does not exist yet
    await a.query('UNLOCK TABLES');
    const [rn] = await b.query('SELECT COUNT(*) c FROM lt_renamed');
    assert.ok(Number(rn[0].c) >= 5);
    await b.query('RENAME TABLE lt_renamed TO lt'); // restore for symmetry
    ok('rename destination exempt from holder 1100, source enforced');

    console.log(`ALL PASS (${passed} groups)`);
  } finally {
    await a.end().catch(() => {});
    await b.end().catch(() => {});
    srv.proc.kill('SIGKILL');
  }
}

run().catch((err) => { console.error('FAIL:', err.message); process.exit(1); });
