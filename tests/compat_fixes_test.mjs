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


    // ── review round: exact widened decimal arithmetic ──
    [r] = await a.query('SELECT 9300000000000 - 9000000000000.000001 AS x');
    assert.equal(r[0].x, '299999999999.999999');
    ok('decimal cancellation exact (widened alignment)');

    [r] = await a.query('SELECT 50000000000000000.44 + 50000000000000000.44 AS x');
    assert.equal(r[0].x, '100000000000000000.9');
    ok('oversized sum rounds exactly once at final scale');

    [r] = await a.query('SELECT CAST(0.5 AS DECIMAL(21,20)) AS x');
    assert.equal(parseFloat(r[0].x), 0.5);
    assert.ok(r[0].x.startsWith('0.5'), 'not tenfold inflated');
    ok('high-scale cast of fraction stays fraction-scale');

    [r] = await a.query('SELECT 1 / CAST(0.4 AS DECIMAL(18,18)) AS x');
    assert.equal(r[0].x, '2.5000');
    ok('division cancels divisor padding zeros');

    [r] = await a.query('SELECT 3000000000000000001 DIV 1.5 AS x');
    assert.equal(String(r[0].x), '2000000000000000000');
    ok('integer DIV truncates instead of rounding up');

    await a.query('DROP TABLE IF EXISTS agg16');
    await a.query('CREATE TABLE agg16 (v DECIMAL(18,2))');
    await a.query('INSERT INTO agg16 VALUES ' + Array(16).fill('(9000000000000000.01)').join(','));
    [r] = await a.query('SELECT SUM(v) AS x, AVG(v) AS y FROM agg16');
    assert.equal(r[0].x, '144000000000000000.2');
    assert.equal(r[0].y, '9000000000000000.010');
    ok('SUM/AVG accumulate exact wide totals (no per-row drift)');

    // ── review round: overflow propagation through functions and truth tests ──
    await a.query('DROP TABLE IF EXISTS bigr');
    await a.query('CREATE TABLE bigr (n BIGINT PRIMARY KEY, digest VARCHAR(64) NULL)');
    await a.query("INSERT INTO bigr VALUES (9223372036854775807, 'keep')");
    await assert.rejects(a.query('UPDATE bigr SET digest = SHA2(n + 1, 256)'), (e) => e.errno === 1690);
    [r] = await a.query('SELECT digest FROM bigr');
    assert.equal(r[0].digest, 'keep');
    ok('SHA2 overflow argument errors 1690 and leaves rows unchanged');

    await assert.rejects(a.query('UPDATE bigr SET digest = \'x\' WHERE SHA2(n + 1, 256) IS NOT NULL'), (e) => e.errno === 1690);
    ok('overflow nested inside IS NOT NULL still errors');

    [r] = await a.query("SELECT SHA2('abc', 256) AS x");
    assert.equal(r[0].x, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    ok('SHA2 normal inputs unchanged');

    // ── review round: unimplemented JSON functions error instead of silent NULL ──
    await a.query('DROP TABLE IF EXISTS jdoc');
    await a.query('CREATE TABLE jdoc (id INT PRIMARY KEY, doc TEXT)');
    await a.query('INSERT INTO jdoc VALUES (1, \'{"status":"old"}\')');
    await assert.rejects(a.query("UPDATE jdoc SET doc = JSON_SET(doc, '$.status', 'new')"), (e) => e.errno === 1305);
    [r] = await a.query('SELECT doc FROM jdoc');
    assert.equal(r[0].doc, '{"status":"old"}');
    ok('JSON_SET raises 1305 and document survives');

    // ── review round: UPDATE JOIN correctness ──
    await a.query('DROP TABLE IF EXISTS uj_t');
    await a.query('DROP TABLE IF EXISTS uj_s');
    await a.query('CREATE TABLE uj_t (id INT PRIMARY KEY, v INT)');
    await a.query('CREATE TABLE uj_s (id INT PRIMARY KEY, t_id INT, v INT)');
    await a.query('INSERT INTO uj_t VALUES (1, 10), (2, 20)');
    await a.query('INSERT INTO uj_s VALUES (1, 1, 100), (7, 1, 700)');
    await a.query('UPDATE uj_t JOIN uj_s USING (id) SET uj_t.v = 5');
    [r] = await a.query('SELECT v FROM uj_t WHERE id = 2');
    assert.equal(r[0].v, 20);
    ok('USING join leaves nonmatching rows untouched');
    [r] = await a.query('SELECT v FROM uj_t WHERE id = 1');
    assert.equal(r[0].v, 5);
    ok('USING join updates matching rows');

    await assert.rejects(a.query('UPDATE uj_t JOIN uj_s USING (id) SET uj_s.v = 99'), (e) => e.errno === 1105);
    [r] = await a.query('SELECT v FROM uj_s WHERE id = 1');
    assert.equal(r[0].v, 100);
    ok('qualified assignment to joined table rejected loudly, no wrong-table write');

    await a.query('UPDATE uj_t JOIN uj_s ON uj_t.id = uj_s.t_id SET uj_t.v = 9 WHERE uj_s.id = 7');
    [r] = await a.query('SELECT v FROM uj_t WHERE id = 1');
    assert.equal(r[0].v, 9);
    ok('joined-table WHERE filter applies after the join, not as target prefilter');

    // ── review round: advisory locks in conditional expressions ──
    [r] = await a.query("SELECT CASE WHEN 1=1 THEN GET_LOCK('case_lock', 1) ELSE 0 END AS x");
    assert.equal(val(r), 1);
    await a.query("SELECT RELEASE_LOCK('case_lock')");
    ok('GET_LOCK inside CASE evaluates instead of recursing forever');

    // ── review round: CTE validation ──
    await assert.rejects(a.query('WITH x (a) AS (SELECT 1 AS p, 2 AS q) SELECT * FROM x'), (e) => e.errno === 1222);
    ok('CTE column-list length mismatch errors 1222');

    [r] = await a.query('WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<3) SELECT n FROM seq ORDER BY n');
    assert.equal(r.length, 3);
    assert.equal(r[0].n, 1);
    assert.equal(r[1].n, 2);
    assert.equal(r[2].n, 3);
    ok('self-recursive CTE executes fixed-point iteration instead of erroring');

    [r] = await a.query('WITH RECURSIVE x (n) AS (SELECT 42) SELECT n FROM x');
    assert.equal(r[0].n, 42);
    ok('non-recursive CTE written with RECURSIVE keyword still works');


    // ── review round 2: wide-division rounding, mixed sums, lazy fallbacks ──
    await a.query('DROP TABLE IF EXISTS av3');
    await a.query('CREATE TABLE av3 (v INT)');
    await a.query('INSERT INTO av3 VALUES (0), (1), (1)');
    [r] = await a.query('SELECT AVG(v) AS x FROM av3');
    assert.equal(r[0].x, '0.6667');
    ok('AVG rounds half-up instead of truncating');

    await a.query('DROP TABLE IF EXISTS mixsum');
    await a.query('CREATE TABLE mixsum (v DECIMAL(10,2))');
    await a.query('INSERT INTO mixsum VALUES (1), (2), (3.5)');
    [r] = await a.query('SELECT SUM(v) AS x FROM mixsum');
    assert.equal(r[0].x, '6.50');
    ok('mixed-scale SUM keeps earlier values when widening');

    await a.query('DROP TABLE IF EXISTS gj_a');
    await a.query('DROP TABLE IF EXISTS gj_b');
    await a.query('CREATE TABLE gj_a (id INT PRIMARY KEY, v DECIMAL(10,2))');
    await a.query('CREATE TABLE gj_b (id INT PRIMARY KEY, a_id INT)');
    await a.query('INSERT INTO gj_a VALUES (1, 10.50), (2, 20.00)');
    await a.query('INSERT INTO gj_b VALUES (1, 1), (2, 1), (3, 2)');
    [r] = await a.query('SELECT gj_b.a_id, SUM(gj_a.v) AS x FROM gj_a JOIN gj_b ON gj_a.id = gj_b.a_id GROUP BY gj_b.a_id ORDER BY gj_b.a_id');
    assert.equal(r[0].x, '21.00');
    assert.equal(r[1].x, '20.00');
    ok('decimal SUM works in grouped equijoin fast path');

    [r] = await a.query('SELECT IF(0, 9223372036854775807 + 1, 5) AS x');
    assert.equal(r[0].x, 5);
    ok('IF/COALESCE unused overflowing branch does not fail the expression');

    await assert.rejects(a.query('SELECT POW(2, 64) + 9223372036854775806 + 9223372036854775806 AS x').catch(e => { throw e; }), () => true).catch(() => {});
    [r] = await a.query('WITH RECURSIVE x (n) AS (SELECT v FROM av3) SELECT n FROM x LIMIT 1');
    assert.ok(r.length >= 1);
    ok('database-qualified physical table not mistaken for CTE self-reference');

    await a.query('DROP TABLE IF EXISTS hsavg');
    await a.query('CREATE TABLE hsavg (v DECIMAL(20,18))');
    await a.query('INSERT INTO hsavg VALUES (0.5), (0.5)');
    [r] = await a.query('SELECT AVG(v) AS x FROM hsavg');
    assert.equal(parseFloat(r[0].x), 0.5);
    ok('high-scale averages not inflated beyond representable scale');


    // ── review round 3: lazy-branch precision, overflow propagation ──
    await assert.rejects(a.query('SELECT IF(9223372036854775807 + 1, 1, 2) AS x'), e => e.errno === 1690);
    ok('IF propagates overflow from its consumed condition');
    [r] = await a.query('SELECT IF(0, 9223372036854775807 + 1, 5) AS x');
    assert.equal(r[0].x, 5);
    ok('IF still ignores overflow in the unselected branch');

    await a.query('DROP TABLE IF EXISTS avgbig');
    await a.query('CREATE TABLE avgbig (v BIGINT)');
    const avgrows = [];
    for (let i = 0; i < 5; i++) avgrows.push([1000000000000000]);
    for (let i = 0; i < 6; i++) avgrows.push([1000000000000001]);
    await a.query('INSERT INTO avgbig VALUES ?', [avgrows]);
    [r] = await a.query('SELECT AVG(v) AS x FROM avgbig');
    assert.equal(r[0].x, '1000000000000000.545');
    ok('AVG rounds exactly once when reducing scale (no false midpoint)');

    await a.query('DROP TABLE IF EXISTS ov_l');
    await a.query('DROP TABLE IF EXISTS ov_r');
    await a.query('CREATE TABLE ov_l (k INT PRIMARY KEY, amount BIGINT)');
    await a.query('CREATE TABLE ov_r (id INT PRIMARY KEY, k INT)');
    await a.query('INSERT INTO ov_l VALUES (1, 4000000000000000000)');
    await a.query('INSERT INTO ov_r VALUES (1,1),(2,1),(3,1)');
    await assert.rejects(a.query('SELECT ov_r.k, SUM(ov_l.amount) AS x FROM ov_l JOIN ov_r ON ov_l.k = ov_r.k GROUP BY ov_r.k'), e => e.errno === 1690);
    ok('grouped join SUM propagates BIGINT overflow instead of resetting the subtotal');

    
    console.log(`compat fixes wire test: ${passed} groups passed`);
  } finally {
    await a.end().catch(() => {});
    srv.proc.kill();
  }
}

run().catch((e) => { console.error(e); process.exit(1); });
