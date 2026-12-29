// Wire-protocol E2E coverage for core SQL feature gaps closed in this change:
// scalar function coverage, RENAME TABLE / ALTER TABLE RENAME TO,
// INTERSECT/EXCEPT set operations, and unquoted timestamp units.
// Requires `mysql2` (pass NODE_PATH if installed outside this directory).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const BIN = process.env.BLOODDB_BIN || new URL('../blooddb', import.meta.url).pathname;
const PORT = Number(process.env.BLOODDB_PORT || 3321);
const DATA_DIR = process.env.BLOODDB_DATA || '/tmp/blooddb-features-test';
const TEST_USER = process.env.BLOODDB_USER || 'root';
const TEST_PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-features-secret';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--port', String(PORT), '--data', DATA_DIR, '--db', 'feat'], {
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
  const pool = mysql.createPool({
    host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
    database: 'feat', connectionLimit: 4,
  });
  try {
    // 1. Scalar function coverage over the wire
    const [sc] = await pool.query(
      "SELECT REVERSE('abc') r, LPAD('5',3,'0') lp, RPAD('5',3,'0') rp, REPEAT('ab',3) rep, " +
      "SPACE(2) sp, INSERT('abcdef',2,3,'XY') ins, ELT(2,'a','b','c') elt, FIELD('b','a','b') fld, " +
      "FIND_IN_SET('c','a,b,c') fis, SUBSTRING_INDEX('a.b.c','.',-1) ssi, HEX('Az') hx, UNHEX('41') unh, " +
      "ASCII('A') asc_, BIN(5) bin_, OCT(64) oct_, CONV('ff',16,10) conv, INET_ATON('1.2.3.4') aton, INET_NTOA(16909060) ntoa"
    );
    assert.equal(sc[0].r, 'cba');
    assert.equal(sc[0].lp, '005');
    assert.equal(sc[0].rp, '500');
    assert.equal(sc[0].rep, 'ababab');
    assert.equal(sc[0].sp, '  ');
    assert.equal(sc[0].ins, 'aXYef');
    assert.equal(sc[0].elt, 'b');
    assert.equal(Number(sc[0].fld), 2);
    assert.equal(Number(sc[0].fis), 3);
    assert.equal(sc[0].ssi, 'c');
    assert.equal(sc[0].hx, '417A');
    assert.equal(sc[0].unh, 'A');
    assert.equal(Number(sc[0].asc_), 65);
    assert.equal(sc[0].bin_, '101');
    assert.equal(sc[0].oct_, '100');
    assert.equal(sc[0].conv, '255');
    assert.equal(Number(sc[0].aton), 16909060);
    assert.equal(sc[0].ntoa, '1.2.3.4');
    ok('string/net/conv scalar functions over the wire');

    const [mt] = await pool.query('SELECT SQRT(16) sq, EXP(0) e, LN(EXP(1)) ln, LOG2(8) l2, LOG10(1000) l10, POW(2,10) p, SIGN(-4) sg, ROUND(PI(),4) pi, ROUND(DEGREES(PI()),1) deg, ROUND(RADIANS(180),4) rad');
    assert.ok(Math.abs(Number(mt[0].sq) - 4) < 1e-9);
    assert.equal(Number(mt[0].e), 1);
    assert.ok(Math.abs(Number(mt[0].ln) - 1) < 1e-9);
    assert.ok(Math.abs(Number(mt[0].l2) - 3) < 1e-9);
    assert.ok(Math.abs(Number(mt[0].l10) - 3) < 1e-9);
    assert.ok(Math.abs(Number(mt[0].p) - 1024) < 1e-6);
    assert.equal(Number(mt[0].sg), -1);
    assert.equal(Number(mt[0].pi), 3.1416);
    assert.equal(Number(mt[0].deg), 180);
    assert.equal(Number(mt[0].rad), 3.1416);
    ok('math scalar functions over the wire');

    const [dt] = await pool.query(
      "SELECT YEAR('2026-03-05') y, MONTH('2026-03-05') mo, DAY('2026-03-05') d, QUARTER('2026-03-05') q, " +
      "DAYOFYEAR('2024-12-31') doy, DAYOFWEEK('2026-03-05') dow, WEEKDAY('2026-03-05') wd, " +
      "DAYNAME('2026-03-05') dn, MONTHNAME('2026-03-05') mn, LAST_DAY('2026-02-10') ld, " +
      "TIME('2026-03-05 10:20:30') t, TIME_TO_SEC('01:30:45') tts, SEC_TO_TIME(5445) stt"
    );
    assert.equal(Number(dt[0].y), 2026);
    assert.equal(Number(dt[0].mo), 3);
    assert.equal(Number(dt[0].d), 5);
    assert.equal(Number(dt[0].q), 1);
    assert.equal(Number(dt[0].doy), 366);
    assert.equal(Number(dt[0].dow), 5);
    assert.equal(Number(dt[0].wd), 3);
    assert.equal(dt[0].dn, 'Thursday');
    assert.equal(dt[0].mn, 'March');
    assert.equal(String(dt[0].ld).slice(0, 10), '2026-02-28');
    assert.equal(String(dt[0].t), '10:20:30');
    assert.equal(Number(dt[0].tts), 5445);
    assert.equal(String(dt[0].stt), '01:30:45');
    ok('date/time scalar functions over the wire');

    // 2. Unquoted timestamp units
    const [td] = await pool.query("SELECT TIMESTAMPDIFF(DAY, '2026-01-01', '2026-01-11') dd, TIMESTAMPDIFF(MONTH, '2026-01-31', '2026-02-28') dm");
    assert.equal(Number(td[0].dd), 10);
    assert.equal(Number(td[0].dm), 0);
    const [ta] = await pool.query("SELECT TIMESTAMPADD(MONTH, 1, '2026-01-31 00:00:00') tm");
    assert.equal(String(ta[0].tm), '2026-02-28 00:00:00');
    ok('TIMESTAMPDIFF/TIMESTAMPADD unquoted units');

    // 3. RENAME TABLE + ALTER TABLE RENAME TO
    await pool.query('CREATE TABLE rn_wire (id INT PRIMARY KEY, v INT)');
    await pool.query('INSERT INTO rn_wire VALUES (1, 10)');
    await pool.query('RENAME TABLE rn_wire TO rn_wire2');
    const [rn] = await pool.query('SELECT v FROM rn_wire2');
    assert.equal(rn.length, 1);
    assert.equal(Number(rn[0].v), 10);
    await assert.rejects(pool.query('INSERT INTO rn_wire VALUES (2, 20)'), /doesn't exist|Table/i);
    await pool.query('ALTER TABLE rn_wire2 RENAME TO rn_wire3');
    const [rn3] = await pool.query('SELECT COUNT(*) c FROM rn_wire3');
    assert.equal(Number(rn3[0].c), 1);
    ok('RENAME TABLE + ALTER TABLE RENAME TO over the wire');

    // 4. INTERSECT / EXCEPT
    await pool.query('CREATE TABLE sa (x INT)');
    await pool.query('CREATE TABLE sb (x INT)');
    await pool.query('INSERT INTO sa VALUES (1),(2),(2),(3),(4)');
    await pool.query('INSERT INTO sb VALUES (2),(2),(2),(3),(5)');
    const [isd] = await pool.query('SELECT x FROM sa INTERSECT SELECT x FROM sb ORDER BY x');
    assert.deepEqual(isd.map((r) => Number(r.x)), [2, 3]);
    const [isa] = await pool.query('SELECT x FROM sa INTERSECT ALL SELECT x FROM sb ORDER BY x');
    assert.deepEqual(isa.map((r) => Number(r.x)), [2, 2, 3]);
    const [exd] = await pool.query('SELECT x FROM sa EXCEPT SELECT x FROM sb ORDER BY x');
    assert.deepEqual(exd.map((r) => Number(r.x)), [1, 4]);
    const [exa] = await pool.query('SELECT x FROM sa EXCEPT ALL SELECT x FROM sb ORDER BY x');
    assert.deepEqual(exa.map((r) => Number(r.x)), [1, 4]);
    ok('INTERSECT/EXCEPT distinct + all over the wire');

    // 5. UNION regression after set-op refactor
    const [un] = await pool.query('SELECT x FROM sa UNION SELECT x FROM sb ORDER BY x');
    assert.deepEqual(un.map((r) => Number(r.x)), [1, 2, 3, 4, 5]);
    const [una] = await pool.query('SELECT x FROM sa UNION ALL SELECT x FROM sb ORDER BY x');
    assert.equal(una.length, 10);
    ok('UNION/UNION ALL regression');

    // 5b. CHECK constraints over the wire
    await pool.query('CREATE TABLE ckw (id INT PRIMARY KEY, age INT CHECK (age >= 0), price INT, CHECK (price > 0))');
    await pool.query('INSERT INTO ckw VALUES (1, 25, 100)');
    await assert.rejects(pool.query('INSERT INTO ckw VALUES (2, -1, 100)'), /heck constraint/i);
    await assert.rejects(pool.query('INSERT INTO ckw VALUES (3, 10, 0)'), /heck constraint/i);
    await pool.query('INSERT INTO ckw VALUES (4, NULL, 5)');
    await assert.rejects(pool.query('UPDATE ckw SET age = -5 WHERE id = 1'), /heck constraint/i);
    const [ckok] = await pool.query('SELECT COUNT(*) c FROM ckw');
    assert.equal(Number(ckok[0].c), 2);
    ok('CHECK constraints enforced over the wire');

    // 5c. EXPLAIN over the wire
    const [exp] = await pool.query('EXPLAIN SELECT * FROM ckw WHERE id = 1');
    assert.equal(exp.length, 1);
    assert.equal(exp[0].type, 'const');
    assert.equal(exp[0].key, 'PRIMARY');
    const [expa] = await pool.query('EXPLAIN SELECT * FROM ckw WHERE price = 5');
    assert.equal(expa[0].type, 'ALL');
    const [desc] = await pool.query('EXPLAIN ckw');
    assert.ok(desc.length >= 2);
    ok('EXPLAIN select + EXPLAIN tbl over the wire');

    // 6. Rename survives checkpoint + restart under the new name
    await pool.query('CREATE TABLE rn_restart (id INT PRIMARY KEY, v INT)');
    await pool.query('INSERT INTO rn_restart VALUES (1, 42)');
    await pool.query('RENAME TABLE rn_restart TO rn_restarted');
    await pool.query('CHECKPOINT');
    await pool.end();
    srv.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    const srv2 = await startServer();
    const pool2 = mysql.createPool({
      host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
      database: 'feat', connectionLimit: 2,
    });
    try {
      // CHECK constraints survive checkpoint+restart (schema DDL is replayed as SQL text)
      await assert.rejects(pool2.query('INSERT INTO ckw VALUES (20, -1, 100)'), /heck constraint/i);
      // ALTER ADD CHECK + column-level CHECK via ALTER
      await pool2.query('CREATE TABLE acw (id INT PRIMARY KEY, v INT)');
      await pool2.query('ALTER TABLE acw ADD CHECK (v < 100)');
      await assert.rejects(pool2.query('INSERT INTO acw VALUES (1, 150)'), /heck constraint/i);
      await pool2.query('ALTER TABLE acw ADD COLUMN w INT CHECK (w >= 0)');
      await assert.rejects(pool2.query('INSERT INTO acw VALUES (2, 10, -1)'), /heck constraint/i);
      await pool2.query('INSERT INTO acw VALUES (3, 10, 5)');
      ok('CHECK survives restart; ALTER ADD CHECK enforced');

      const [rr] = await pool2.query('SELECT v FROM rn_restarted');
      assert.equal(rr.length, 1);
      assert.equal(Number(rr[0].v), 42);
      await assert.rejects(pool2.query('INSERT INTO rn_restart VALUES (2, 1)'), /doesn't exist|Table/i);
      ok('renamed table survives checkpoint + restart under its new name');

      // 7. Review-fix edge cases over the wire
      // EXP overflow surfaces as a clean out-of-range error (never corrupt wire bytes)
      await assert.rejects(pool2.query('SELECT EXP(800)'), /out of range|DECIMAL/i);
      const [edge] = await pool2.query('SELECT LN(0) ln0, SQRT(-4) sq, LOG(10, -5) lg');
      assert.equal(edge[0].ln0, null);
      assert.equal(edge[0].sq, null);
      assert.equal(edge[0].lg, null);
      const [tm] = await pool2.query("SELECT TIMESTAMPDIFF(MONTH, '2026-03-01', '2026-01-15') neg, TIMESTAMPADD(MONTH, -3, '2026-01-31 00:00:00') tadd");
      assert.equal(Number(tm[0].neg), -1);
      assert.equal(String(tm[0].tadd), '2025-10-31 00:00:00');
      const [la] = await pool2.query('SELECT 1 AS x EXCEPT SELECT 1 EXCEPT SELECT 1');
      assert.equal(la.length, 0);
      await assert.rejects(pool2.query('RENAME TABLE rn_restarted TO otherdb.nope').catch((e) => { throw e; }), /./);
      ok('finite guards, negative month arithmetic, left-assoc chains, cross-db rename rejection');
    } finally {
      await pool2.end();
      srv2.proc.kill('SIGKILL');
    }

    console.log(`ALL PASS (${passed} groups)`);
  } finally {
    srv.proc.kill('SIGKILL');
  }
}

run().catch((err) => { console.error('FAIL:', err.message); process.exit(1); });
