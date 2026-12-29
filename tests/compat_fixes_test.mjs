import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = process.env.BLOODDB_BIN || new URL('../blooddb', import.meta.url).pathname;
const PORT = Number(process.env.BLOODDB_PORT || 3326);
const DATA_DIR = process.env.BLOODDB_DATA || '/tmp/blooddb-compatfixes-test';
const TEST_USER = process.env.BLOODDB_USER || 'root';
const TEST_PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-cf-secret';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, '--db', 'cfdb'], {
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
  const mk = () => mysql.createConnection({ host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD, database: 'cfdb' });
  const a = await mk();
  try {
    // ── UPDATE ... JOIN correctness ──
    await a.query('CREATE TABLE uj_t (id INT PRIMARY KEY, v INT)');
    await a.query('CREATE TABLE uj_s (id INT PRIMARY KEY, v INT)');
    await a.query('INSERT INTO uj_s VALUES (1, 5), (2, 7)');
    await a.query('INSERT INTO uj_t VALUES (1, 0), (2, 0), (3, 0)');

    await a.query('UPDATE uj_t t JOIN uj_s s ON s.id = t.id SET t.v = s.v');
    let [r] = await a.query('SELECT id, v FROM uj_t ORDER BY id');
    assert.deepEqual(r.map((x) => [x.id, x.v]), [[1, 5], [2, 7], [3, 0]]);
    ok('UPDATE INNER JOIN copies joined values into matching rows only');

    await a.query('UPDATE uj_t t SET t.v = 0');
    await a.query('UPDATE uj_t t LEFT JOIN uj_s s ON s.id = t.id SET t.v = s.v');
    [r] = await a.query('SELECT id, v FROM uj_t ORDER BY id');
    assert.deepEqual(r.map((x) => [x.id, x.v]), [[1, 5], [2, 7], [3, null]]);
    ok('UPDATE LEFT JOIN writes NULL for unmatched rows');

    await a.query('UPDATE uj_t t JOIN uj_s s ON s.id = t.id SET t.v = 99 WHERE t.id = 2');
    [r] = await a.query('SELECT id, v FROM uj_t ORDER BY id');
    assert.deepEqual(r.map((x) => [x.id, x.v]), [[1, 5], [2, 99], [3, null]]);
    ok('UPDATE JOIN with WHERE filters updated rows');

    // derived-table join with aggregation (idempotent-migration shape)
    await a.query('CREATE TABLE dj_h (id INT PRIMARY KEY, qty DECIMAL(16,6) NULL)');
    await a.query('CREATE TABLE dj_l (line_id INT, quantity DECIMAL(16,6))');
    await a.query('INSERT INTO dj_h VALUES (1, NULL), (2, NULL), (3, NULL)');
    await a.query('INSERT INTO dj_l VALUES (1, 10.5), (2, 3.0)');
    await a.query('UPDATE dj_h h LEFT JOIN (SELECT line_id, SUM(quantity) q FROM dj_l GROUP BY line_id) x ON x.line_id = h.id SET h.qty = x.q');
    [r] = await a.query('SELECT id, qty FROM dj_h ORDER BY id');
    assert.equal(String(r[0].qty), '10.500000');
    assert.equal(String(r[1].qty), '3.000000');
    assert.equal(r[2].qty, null);
    ok('UPDATE LEFT JOIN derived aggregation writes matched values and NULLs');

    // ── unknown function calls fail loudly ──
    await assert.rejects(a.query('SELECT NO_SUCH_FUNCTION_XYZ(1)'), (e) => e.errno === 1305);
    ok('unknown function raises error 1305 instead of silent NULL');

    await assert.rejects(a.query('SELECT * FROM uj_t WHERE NO_SUCH_FUNCTION_XYZ(v) = 1'), (e) => e.errno === 1305);
    ok('unknown function in WHERE raises 1305');

    [r] = await a.query("SELECT CONCAT('a','b') AS x, ABS(-3) AS y, IFNULL(NULL, 9) AS z");
    assert.equal(r[0].x, 'ab'); assert.equal(r[0].y, 3); assert.equal(r[0].z, 9);
    ok('implemented functions still evaluate');

    // ── missing tables fail loudly with 1146 ──
    await assert.rejects(a.query('SELECT * FROM table_that_does_not_exist'), (e) => e.errno === 1146);
    ok('SELECT * FROM missing table raises 1146');

    await assert.rejects(a.query('SELECT id FROM table_that_does_not_exist'), (e) => e.errno === 1146);
    ok('SELECT named cols FROM missing table raises 1146');

    await assert.rejects(a.query('SELECT t.id FROM uj_t t JOIN missing_tbl m ON m.id = t.id'), (e) => e.errno === 1146);
    ok('missing joined table raises 1146');

    [r] = await a.query('SELECT * FROM uj_t WHERE 0');
    assert.equal(r.length, 0);
    ok('empty result from existing table still valid');

    // ── advisory locks ──
    const val = (rows) => Object.values(rows[0])[0];
    [r] = await a.query("SELECT GET_LOCK('cfg_lk1', 2)");
    assert.equal(val(r), 1);
    ok('GET_LOCK acquires a free lock');

    [r] = await a.query("SELECT IS_USED_LOCK('cfg_lk1')");
    assert.notEqual(val(r), null);
    [r] = await a.query("SELECT IS_FREE_LOCK('cfg_lk1')");
    assert.equal(val(r), 0);
    ok('IS_USED_LOCK / IS_FREE_LOCK observe held state');

    const b = await mk();
    const t0 = Date.now();
    [r] = await b.query("SELECT GET_LOCK('cfg_lk1', 1)");
    const waited = Date.now() - t0;
    assert.equal(val(r), 0);
    assert.ok(waited >= 900, `waited only ${waited}ms`);
    ok('contended GET_LOCK blocks then times out with 0');

    [r] = await a.query("SELECT RELEASE_LOCK('cfg_lk1')");
    assert.equal(val(r), 1);
    [r] = await a.query("SELECT IS_FREE_LOCK('cfg_lk1')");
    assert.equal(val(r), 1);
    ok('RELEASE_LOCK releases the lock');

    // blocking acquisition succeeds after the holder releases
    [r] = await a.query("SELECT GET_LOCK('cfg_lk2', 5)");
    assert.equal(val(r), 1);
    const t1 = Date.now();
    const pending = b.query("SELECT GET_LOCK('cfg_lk2', 4)");
    setTimeout(() => a.query("SELECT RELEASE_LOCK('cfg_lk2')").catch(() => {}), 300);
    const [br] = await pending;
    assert.equal(val(br), 1);
    assert.ok(Date.now() - t1 >= 250);
    ok('waiting GET_LOCK acquires once the holder releases');

    // disconnect releases held locks
    const c2 = await mk();
    await c2.query("SELECT GET_LOCK('cfg_lk3', 2)");
    await c2.end();
    await new Promise((res) => setTimeout(res, 300));
    [r] = await a.query("SELECT IS_FREE_LOCK('cfg_lk3')");
    assert.equal(val(r), 1);
    ok('disconnect releases held advisory locks');
    await b.end();

    // ── PREPARE ... FROM @user_var ──
    await a.query("SET @pv = 'SELECT 42'");
    await a.query('PREPARE ps1 FROM @pv');
    [r] = await a.query('EXECUTE ps1');
    assert.equal(val(r), 42);
    ok('PREPARE FROM user variable resolves and executes');

    await a.query("SET @pv2 = IF(1=1, 'SELECT 7', 'SELECT 8')");
    await a.query('PREPARE ps2 FROM @pv2');
    [r] = await a.query('EXECUTE ps2');
    assert.equal(val(r), 7);
    ok('PREPARE FROM IF-computed user variable executes');

// ── SHA2 ──
    [r] = await a.query("SELECT SHA2('abc', 256) AS h");
    assert.equal(val(r), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    ok('SHA2(..., 256) matches the published digest vector');

    [r] = await a.query("SELECT SHA2('abc', 224) AS h");
    assert.equal(val(r), '23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7');
    [r] = await a.query("SELECT SHA2('abc', 384) AS h");
    assert.equal(val(r), 'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7');
    [r] = await a.query("SELECT SHA2('abc', 512) AS h");
    assert.equal(val(r), 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');
    ok('SHA2 224/384/512 match published vectors');

    [r] = await a.query("SELECT SHA2('abc', 0) AS h");
    assert.equal(val(r), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    [r] = await a.query("SELECT SHA2('abc', 999) AS h");
    assert.equal(val(r), null);
    [r] = await a.query("SELECT SHA2(NULL, 256) AS h");
    assert.equal(val(r), null);
    ok('SHA2 length 0 means 256; invalid length and NULL input return NULL');

    // advisory lock keys composed from function evaluation
    [r] = await a.query("SELECT GET_LOCK(SHA2(CONCAT(DATABASE(), ':', 'k'), 256), 5) AS acquired");
    assert.equal(val(r), 1);
    const [kh] = await a.query("SELECT SHA2(CONCAT(DATABASE(), ':', 'k'), 256) AS x");
    [r] = await a.query(`SELECT IS_USED_LOCK('${val(kh)}') AS y`);
    assert.notEqual(val(r), null);
    await a.query(`SELECT RELEASE_LOCK('${val(kh)}')`);
    ok('GET_LOCK composes with SHA2(CONCAT(DATABASE(), ...)) key arguments');

    await assert.rejects(a.query("SELECT GET_LOCK(NOPE_UNKNOWN_FN('x'), 1)"), (e) => e.errno === 1305);
    ok('unknown function inside GET_LOCK args raises 1305 instead of folding to NULL');

    // ── CTE column lists ──
    [r] = await a.query('WITH x (a, b) AS (SELECT 1, 2) SELECT a, b FROM x');
    assert.equal(r[0].a, 1); assert.equal(r[0].b, 2);
    ok('WITH x (a, b) AS (...) renames output columns');

    [r] = await a.query('WITH tally (n, sq) AS (SELECT 3, 9) SELECT n * sq AS prod FROM tally');
    assert.equal(r[0].prod, 27);
    ok('CTE column list supports arithmetic over renamed columns');

    [r] = await a.query('WITH x AS (SELECT 1 AS z) SELECT z FROM x');
    assert.equal(r[0].z, 1);
    ok('CTEs without column lists unchanged');


    // ── wide DECIMAL arithmetic: adaptive scale reduction, no false 1690 ──
    await a.query('DROP TABLE IF EXISTS dq');
    await a.query('CREATE TABLE dq (qty DECIMAL(16,6), unit_cost DECIMAL(16,6))');
    const rows = [];
    for (let i = 0; i < 20; i++) rows.push('(9999.999999, 999999.999999)');
    await a.query('INSERT INTO dq VALUES ' + rows.join(','));
    [r] = await a.query('SELECT SUM(qty * unit_cost) AS x FROM dq');
    assert.equal(r[0].x, '199999999979.8000000');
    ok('SUM of scale-8 products reduces scale adaptively instead of 1690');

    [r] = await a.query('SELECT SUM(qty * unit_cost) * 100 AS x FROM dq');
    assert.equal(r[0].x, '19999999997980.00000');
    ok('large decimal sum times integer keeps exact value');

    [r] = await a.query('SELECT FLOOR(SUM(qty * unit_cost) * 100 + 0.5) AS x FROM dq');
    assert.equal(String(r[0].x), '19999999997980');
    ok('FLOOR(SUM(...) * 100 + 0.5) rounding shape exact');

    [r] = await a.query("SELECT FLOOR((SUM(qty * unit_cost) - CAST('5.000000' AS DECIMAL(16,6))) * 100 + 0.5) AS x FROM dq");
    assert.equal(String(r[0].x), '19999999997480');
    ok('FLOOR((a - b) * 100 + 0.5) difference shape exact');

    [r] = await a.query("SELECT CAST('9999.999999' AS DECIMAL(16,6)) * CAST('999999.999999' AS DECIMAL(16,6)) * 100 + 0.5 AS x");
    assert.equal(r[0].x, '999999999899.500000');
    ok('DECIMAL(16,6) * DECIMAL(16,6) * 100 + 0.5 exact');

    [r] = await a.query('SELECT qty * unit_cost AS x FROM dq LIMIT 1');
    assert.equal(r[0].x, '9999999998.99000000');
    ok('single product keeps full scale-8 precision');

    [r] = await a.query("SELECT 1.5 + 2.25 AS x");
    assert.equal(r[0].x, '3.75');
    ok('small-scale decimal addition exact and unreduced');

    await assert.rejects(a.query('SELECT CAST(9223372036854775807 AS DECIMAL(18,0)) + 1 AS x'), (e) => e.errno === 1690);
    ok('true magnitude overflow still errors 1690');

    [r] = await a.query('SELECT CAST(72.500 AS DECIMAL(38,20)) / 10.000000 AS x');
    assert.equal(r[0].x, '7.25000000');
    ok('CAST(72.500 AS DECIMAL(38,20)) / 10.000000 exact (high-scale cast adapts)');

    [r] = await a.query('SELECT CAST(72.500 AS DECIMAL(38,20)) AS x');
    assert.equal(r[0].x, '72.50000000000000000');
    ok('high-scale DECIMAL cast reduces target scale adaptively, value exact');

    [r] = await a.query("SELECT CAST('999999999999.999999' AS DECIMAL(18,6)) / 3 AS x");
    assert.equal(r[0].x, '333333333333.3333330');
    ok('large-magnitude division stays exact at representable scale');

    await a.query('DROP TABLE IF EXISTS dprec');
    await a.query('CREATE TABLE dprec (v DECIMAL(5,2))');
    await assert.rejects(a.query('INSERT INTO dprec VALUES (1000.00)'), (e) => e.errno === 1264);
    await a.query('INSERT INTO dprec VALUES (999.99)');
    ok('DECIMAL(p,s) column integer-digit range enforcement intact');

    
    console.log(`compat fixes wire test: ${passed} groups passed`);
  } finally {
    await a.end().catch(() => {});
    srv.proc.kill();
  }
}

run().catch((e) => { console.error(e); process.exit(1); });
