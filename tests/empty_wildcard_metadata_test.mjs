// Live mysql2 regression test: zero-row wildcard SELECTs must return exact column
// metadata as a proper ResultSet (never a 0-column result that desyncs the wire),
// and the same connection must keep working afterwards.
// Requires `mysql2` (pass NODE_PATH if installed outside this directory).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = process.env.BLOODDB_BIN || '/home/ubuntu/repos/blooddb/blooddb';
const PORT = Number(process.env.BLOODDB_PORT || 3361);
const DATA_DIR = process.env.BLOODDB_DATA || '/tmp/blooddb-wildmeta-test';
const TEST_USER = process.env.BLOODDB_USER || 'root';
const TEST_PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-e2e-secret';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, '--db', 'wildmeta'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BLOODDB_USER: TEST_USER, BLOODDB_PASSWORD: TEST_PASSWORD },
    });
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('startup timeout: ' + stderr)), 5000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('listening on')) {
        clearTimeout(timer);
        resolve({ proc, stderr });
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`exited early (${code}): ${stderr}`));
    });
  });
}

async function expectEmptyResultSet(conn, sql, expectedCols, label) {
  const [rows, fields] = await conn.query(sql);
  assert.ok(Array.isArray(rows), `${label}: expected a ResultSet array, got ${JSON.stringify(rows)}`);
  assert.equal(rows.length, 0, `${label}: expected 0 rows`);
  const names = fields.map((f) => f.name);
  assert.deepEqual(names, expectedCols, `${label}: column metadata mismatch`);
  // The connection must stay in sync: a follow-up scalar query on the SAME connection works.
  const [scalar] = await conn.query('SELECT 42');
  assert.equal(scalar.length, 1, `${label}: follow-up SELECT 42 row count`);
  assert.equal(Number(Object.values(scalar[0])[0]), 42, `${label}: follow-up SELECT 42 value`);
  console.log(`[PASS] ${label}: cols=[${names.join(',')}] rows=0, SELECT 42 ok on same connection`);
}

async function run() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const srv = await startServer();
  console.log('[setup] server started');

  const conn = await mysql.createConnection({
    host: '127.0.0.1',
    port: PORT,
    user: TEST_USER,
    password: TEST_PASSWORD,
    database: 'wildmeta',
  });

  try {
    await conn.query('CREATE TABLE t1 (x INT, y VARCHAR(32))');
    await conn.query("INSERT INTO t1 VALUES (1, 'a'), (2, 'b')");
    await conn.query('CREATE TABLE empty_tbl (a INT, b VARCHAR(16))');
    await conn.query('CREATE TABLE t2 (x INT, z VARCHAR(8))');
    await conn.query('CREATE TABLE empty_l (id INT, x INT)');
    await conn.query("INSERT INTO t2 VALUES (1, 'p')");
    console.log('[setup] fixtures ready');

    await expectEmptyResultSet(conn, 'SELECT * FROM t1 WHERE x > 100', ['x', 'y'], 'filtered empty base table');
    await expectEmptyResultSet(conn, 'SELECT * FROM empty_tbl', ['a', 'b'], 'empty table');
    await expectEmptyResultSet(conn, 'SELECT t1.* FROM t1 WHERE x > 100', ['x', 'y'], 'qualified wildcard t1.*');
    await expectEmptyResultSet(conn, 'SELECT a.* FROM t1 a WHERE a.x > 100', ['x', 'y'], 'qualified wildcard alias a.*');
    await expectEmptyResultSet(conn, 'SELECT * FROM t1 JOIN t2 ON t1.x = t2.x WHERE 1=0', ['x', 'y', 'x', 'z'], 'inner join empty');
    await expectEmptyResultSet(conn, 'SELECT t1.*, t2.* FROM t1 LEFT JOIN t2 ON t1.x = t2.x WHERE 1=0', ['x', 'y', 'x', 'z'], 'left join multi-wildcard empty');
    await expectEmptyResultSet(conn, 'SELECT * FROM t1 JOIN t2 ON t1.x = t2.x AND t1.x > 100', ['x', 'y', 'x', 'z'], 'join ON matches nothing');

    // LEFT JOIN with nonempty left and EMPTY right: exact NULL-padded right columns.
    {
      const [rowsL, fieldsL] = await conn.query('SELECT r.* FROM t1 l LEFT JOIN empty_tbl r ON l.x = r.a WHERE l.x = 1');
      assert.equal(rowsL.length, 1, 'left join r.* row count');
      assert.deepEqual(fieldsL.map((f) => f.name), ['a', 'b'], 'left join r.* metadata');
      assert.equal(rowsL[0].a, null, 'left join r.* a is NULL');
      assert.equal(rowsL[0].b, null, 'left join r.* b is NULL');
      const [rowsL2, fieldsL2] = await conn.query('SELECT * FROM t1 l LEFT JOIN empty_tbl r ON l.x = r.a WHERE l.x = 1');
      assert.deepEqual(fieldsL2.map((f) => f.name), ['x', 'y', 'a', 'b'], 'left join * metadata');
      assert.equal(rowsL2[0].x, 1);
      assert.equal(rowsL2[0].y, 'a');
      assert.equal(rowsL2[0].a, null);
      assert.equal(rowsL2[0].b, null);
      const [s42] = await conn.query('SELECT 42');
      assert.equal(Number(Object.values(s42[0])[0]), 42, 'SELECT 42 after left join on same connection');
      console.log('[PASS] LEFT JOIN empty right: exact NULL-padded columns, SELECT 42 ok on same connection');
    }

    // Aggregate with wildcard: cols=[x,y,c], row={x:null,y:null,c:0}, no column shift.
    {
      const [rowsA, fieldsA] = await conn.query('SELECT *, COUNT(*) AS c FROM t1 WHERE x > 100');
      assert.deepEqual(fieldsA.map((f) => f.name), ['x', 'y', 'c'], 'aggregate wildcard metadata');
      assert.equal(rowsA.length, 1, 'aggregate row count');
      assert.equal(rowsA[0].x, null, 'aggregate wildcard x NULL');
      assert.equal(rowsA[0].y, null, 'aggregate wildcard y NULL');
      assert.equal(Number(rowsA[0].c), 0, 'COUNT(*) lands under c');
      console.log('[PASS] aggregate wildcard: cols=[x,y,c] row={x:null,y:null,c:0}');
    }

    // Nested empty derived tables: exact metadata, no exponential re-execution hang.
    await expectEmptyResultSet(conn, 'SELECT * FROM (SELECT * FROM (SELECT * FROM t1 WHERE x > 100) d1) d2', ['x', 'y'], 'nested empty derived tables');

    // Multi-statement batch stays consistent after successful empty wildcard selects.
    {
      const batch = await conn.query('SELECT * FROM t1 WHERE x > 100; SELECT 42');
      const [s42] = await conn.query('SELECT 42');
      assert.equal(Number(Object.values(s42[0])[0]), 42, 'SELECT 42 after batch on same connection');
      console.log('[PASS] batch after empty wildcard: connection in sync');
    }

    // Correlated RIGHT JOIN with empty left table: outer-query values must not be
    // shadowed by NULL padding — the real outer value is visible and rows match.
    {
      await conn.query('CREATE TABLE outer_t (id INT, x INT)');
      await conn.query("INSERT INTO outer_t VALUES (1, 10), (2, 20)");
      await conn.query('CREATE TABLE right_t (id INT, x INT)');
      await conn.query("INSERT INTO right_t VALUES (1, 10), (2, 99)");
      const [corr] = await conn.query('SELECT o.id, (SELECT r.x FROM empty_l l RIGHT JOIN right_t r ON l.id = r.id WHERE r.x = o.x) AS subx FROM outer_t o ORDER BY o.id');
      assert.equal(corr.length, 2, 'correlated row count');
      assert.equal(Number(corr[0].subx), 10, 'correlated outer value visible (id 1)');
      assert.equal(corr[1].subx, null, 'no match for id 2');
      const [ex] = await conn.query('SELECT o.id FROM outer_t o WHERE EXISTS (SELECT * FROM empty_l l RIGHT JOIN right_t r ON l.id = r.id WHERE r.x = o.x) ORDER BY o.id');
      assert.deepEqual(ex.map((r) => r.id), [1], 'EXISTS correlated right join keeps matching outer rows');
      console.log('[PASS] correlated RIGHT JOIN empty left: outer values not shadowed, matches preserved');
    }

    // Nested correlated subquery wildcard: projected values must be the factor's own
    // columns, never trailing outer-query values (c stays 99, not an outer_t value).
    {
      await conn.query('CREATE TABLE inner_t (z INT)');
      await conn.query('INSERT INTO inner_t VALUES (5)');
      const [nest] = await conn.query('SELECT (SELECT d.c FROM (SELECT *, 99 AS c FROM inner_t) d LIMIT 1) AS subc, x FROM outer_t ORDER BY x');
      assert.equal(nest.length, 2, 'nested correlated row count');
      assert.equal(Number(nest[0].subc), 99, 'nested wildcard c=99 (not outer value) row 1');
      assert.equal(Number(nest[1].subc), 99, 'nested wildcard c=99 (not outer value) row 2');
      console.log('[PASS] nested correlated wildcard: c=99, no outer-value leakage');
    }

    // Non-empty wildcard results are unaffected.
    const [rows7] = await conn.query('SELECT * FROM t1 WHERE x = 1');
    assert.equal(rows7.length, 1);
    assert.equal(rows7[0].x, 1);
    assert.equal(rows7[0].y, 'a');
    console.log('[PASS] non-empty wildcard rows unchanged');

    console.log('ALL EMPTY-WILDCARD METADATA TESTS PASSED');
  } finally {
    await conn.end().catch(() => {});
    srv.proc.kill('SIGKILL');
  }
}

run().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
