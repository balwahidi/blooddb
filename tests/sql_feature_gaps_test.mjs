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

function fnv1a(buf) {
  let h = 0xcbf29ce484222325n;
  for (const b of buf) { h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h;
}
function walFrame(kind, payload) {
  const body = Buffer.concat([Buffer.from([kind]), payload]);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(0x57424442, 0);
  head.writeUInt32LE(body.length, 4);
  head.writeBigUInt64LE(fnv1a(body), 8);
  return Buffer.concat([head, body]);
}
function encStr(s) {
  const b = Buffer.from(s);
  const o = Buffer.alloc(4);
  o.writeUInt32LE(b.length, 0);
  return Buffer.concat([o, b]);
}
function encInt(n) {
  const o = Buffer.alloc(9);
  o.writeUInt8(1, 0);
  o.writeBigUInt64LE(BigInt(n), 1);
  return o;
}
function crc32(buf) {
  if (!crc32.table) {
    crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crc32.table[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = (crc32.table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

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

      // ALTER ADD CHECK validates existing rows and leaves the table unmodified on violation
      await pool2.query('CREATE TABLE acx (id INT PRIMARY KEY, n INT)');
      await pool2.query('INSERT INTO acx VALUES (1, -5)');
      await assert.rejects(pool2.query('ALTER TABLE acx ADD CHECK (n >= 0)'), /heck constraint/i);
      await pool2.query('INSERT INTO acx VALUES (2, -1)');
      await pool2.query('DELETE FROM acx');
      await pool2.query('INSERT INTO acx VALUES (3, 5)');
      await pool2.query('ALTER TABLE acx ADD CHECK (n >= 0)');
      await assert.rejects(pool2.query('INSERT INTO acx VALUES (4, -1)'), /heck constraint/i);
      // in-flight transactions cannot bypass a concurrently added CHECK at commit
      await pool2.query('CREATE TABLE ccx (id INT PRIMARY KEY, n INT)');
      const xc1 = await pool2.getConnection();
      const xc2 = await pool2.getConnection();
      try {
        await xc1.query('BEGIN');
        await xc1.query('INSERT INTO ccx VALUES (1, -9)');
        await xc2.query('ALTER TABLE ccx ADD CHECK (n >= 0)');
        await assert.rejects(xc1.query('COMMIT'), /heck constraint/i);
        const [crows] = await xc2.query('SELECT COUNT(*) c FROM ccx');
        assert.equal(Number(crows[0].c), 0);
      } finally {
        xc1.release();
        xc2.release();
      }
      // XOR end to end
      const [xr] = await pool2.query('SELECT 1 XOR 0 a, 1 XOR 1 b, 0 XOR 0 c, 1 XOR NULL d');
      assert.equal(Number(xr[0].a), 1);
      assert.equal(Number(xr[0].b), 0);
      assert.equal(Number(xr[0].c), 0);
      assert.equal(xr[0].d, null);
      ok('ADD CHECK validates rows, commit re-checks in-flight writes, XOR');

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
      // 7b. Rename serializes against other sessions' pending writes
      await pool2.query('CREATE TABLE tsr (id INT PRIMARY KEY)');
      const connA = await pool2.getConnection();
      const connB = await pool2.getConnection();
      try {
        await connA.query('BEGIN');
        await connA.query('INSERT INTO tsr VALUES (1)');
        await connB.query('RENAME TABLE tsr TO tsr2');
        await connA.query('COMMIT');
        const [tcheck] = await connB.query('SELECT COUNT(*) c FROM tsr2');
        assert.equal(Number(tcheck[0].c), 1);
        // single-session rename inside a tx implicitly commits pending writes
        await connA.query('CREATE TABLE sst (id INT PRIMARY KEY)');
        await connA.query('BEGIN');
        await connA.query('INSERT INTO sst VALUES (1)');
        await connA.query('RENAME TABLE sst TO sst2');
        await connA.query('COMMIT');
        const [scheck] = await connA.query('SELECT COUNT(*) c FROM sst2');
        assert.equal(Number(scheck[0].c), 1);
        ok('cross-session rename preserves pending writes, single-session rename commits them');
      } finally {
        connA.release();
        connB.release();
      }

      // 8. Legacy snapshot fixture: rows keyed under the pre-rename name must
      // survive upgrade recovery (snapshot format v4+ applies renames during
      // DDL replay; older versions must skip them). Written by the current
      // binary, then rewritten in place to look exactly like a v3 snapshot
      // from before rename execution existed: rows under old name, rename in DDL.
      await pool2.query('CREATE TABLE lega (id INT PRIMARY KEY, v INT)');
      await pool2.query('INSERT INTO lega VALUES (1, 77)');
      await pool2.query('RENAME TABLE lega TO legb');
      await pool2.query('CHECKPOINT');
      await pool2.end();
      srv2.proc.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 300));

      const snapPath = `${DATA_DIR}/snapshot.bdbs`;
      const snap = fs.readFileSync(snapPath);
      assert.equal(snap.readUInt16LE(4), 4, 'fixture written as v4');
      // rows were stored under legb; a legacy snapshot had them under lega
      // (rename was a no-op when written). Both names are 4 bytes, so the
      // length-prefixed string can be rewritten in place.
      const legb = Buffer.from([4, 0, 0, 0, ...Buffer.from('legb')]);
      const lega = Buffer.from([4, 0, 0, 0, ...Buffer.from('lega')]);
      let patched = 0;
      for (let i = 0; i + legb.length <= snap.length; i++) {
        if (snap.subarray(i, i + legb.length).equals(legb)) {
          lega.copy(snap, i);
          patched++;
        }
      }
      assert.ok(patched >= 1, 'row-section table name patched');
      // downgrade the format version and refresh the trailing crc32c
      snap.writeUInt16LE(3, 4);
      const crc = crc32(snap.subarray(0, snap.length - 8));
      snap.writeBigUInt64LE(BigInt(crc), snap.length - 8);
      fs.writeFileSync(snapPath, snap);
      // match the legacy fixture shape: checkpoint covers everything, so the
      // wal is a header-only empty file (avoids depending on kill timing).
      const walHeader = Buffer.alloc(8);
      walHeader.write('BDBH', 0);
      walHeader.writeUInt16LE(1, 4);
      fs.writeFileSync(`${DATA_DIR}/wal.bdb`, walHeader);
      const srv3 = await startServer();
      const pool3 = mysql.createPool({
        host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
        database: 'feat', connectionLimit: 2,
      });
      try {
        const [lr] = await pool3.query('SELECT v FROM lega');
        assert.equal(lr.length, 1);
        assert.equal(Number(lr[0].v), 77);
        await assert.rejects(pool3.query('INSERT INTO legb VALUES (2, 1)'), /doesn't exist|Table/i);
        ok('legacy v3 snapshot replay preserves rows under the pre-rename name');
      } finally {
        await pool3.end();
        srv3.proc.kill('SIGKILL');
      }
    } finally {
      await pool2.end().catch(() => {});
      srv2.proc.kill('SIGKILL');
    }

    // 8b. Legacy WAL tail upgrade: a v3 checkpoint followed by legacy WAL
    // records (rename written when renames were no-ops + a commit into the
    // original name) must replay with the rename suppressed so committed rows
    // are not lost; frames after the recovery-written epoch marker must apply
    // renames with active semantics.
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    const srvL = await startServer();
    const poolL = mysql.createPool({
      host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
      database: 'feat', connectionLimit: 2,
    });
    await poolL.query('CREATE TABLE legw (id INT PRIMARY KEY, v INT)');
    await poolL.query('INSERT INTO legw VALUES (1, 10)');
    await poolL.query('CHECKPOINT');
    await poolL.end();
    srvL.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    // downgrade the snapshot to v3 (legacy) and refresh crc
    const snapPathL = `${DATA_DIR}/snapshot.bdbs`;
    const snapL = fs.readFileSync(snapPathL);
    snapL.writeUInt16LE(3, 4);
    snapL.writeBigUInt64LE(BigInt(crc32(snapL.subarray(0, snapL.length - 8))), snapL.length - 8);
    fs.writeFileSync(snapPathL, snapL);
    // the rotated WAL already holds the checkpoint marker for this cpid;
    // append legacy-style frames exactly as a pre-upgrade server would have:
    // a rename that was a no-op when written, then a commit into the ORIGINAL
    // table name.
    const walPath = `${DATA_DIR}/wal.bdb`;
    const walCur = fs.readFileSync(walPath);
    const ddlPayload = Buffer.concat([encStr('feat'), encStr('ALTER TABLE legw ADD COLUMN w INT, RENAME TO legw2')]);
    const insPayload = Buffer.concat([
      (() => { const o = Buffer.alloc(4); o.writeUInt32LE(1, 0); return o; })(),
      Buffer.from([1]),
      encStr('feat'), encStr('legw'),
      (() => { const o = Buffer.alloc(8); o.writeBigUInt64LE(2n, 0); return o; })(),
      (() => { const o = Buffer.alloc(4); o.writeUInt32LE(2, 0); return o; })(),
      encInt(2), encInt(20),
    ]);
    fs.writeFileSync(walPath, Buffer.concat([walCur, walFrame(1, ddlPayload), walFrame(2, insPayload)]));
    const srvL2 = await startServer();
    const poolL2 = mysql.createPool({
      host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
      database: 'feat', connectionLimit: 2,
    });
    try {
      const [lw] = await poolL2.query('SELECT COUNT(*) c, SUM(v) s FROM legw');
      assert.equal(Number(lw[0].c), 2, 'both pre/post rename rows present under original name');
      assert.equal(Number(lw[0].s), 30);
      await assert.rejects(poolL2.query('INSERT INTO legw2 VALUES (9, 9)'), /doesn't exist|Table/i);
      // mixed legacy ALTER: the non-rename ADD COLUMN applies under the original name
      await poolL2.query('INSERT INTO legw VALUES (5, 50, 500)');
      // frames written after recovery land past the epoch marker: renames
      // execute with active semantics again and survive a crash without checkpoint
      await poolL2.query('RENAME TABLE legw TO legw3');
      await poolL2.query('INSERT INTO legw3 VALUES (3, 30)');
      await poolL2.end();
      srvL2.proc.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 300));
      const srvL3 = await startServer();
      const poolL3 = mysql.createPool({
        host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
        database: 'feat', connectionLimit: 2,
      });
      try {
        const [lw3] = await poolL3.query('SELECT COUNT(*) c, SUM(v) s FROM legw3');
        assert.equal(Number(lw3[0].c), 4);
        assert.equal(Number(lw3[0].s), 110);
        // the stripped ADD COLUMN was retained in schema_ddls: it must survive
        // a v4 checkpoint + restart (not just the row pages)
        await poolL3.query('CHECKPOINT');
        await poolL3.end();
        srvL3.proc.kill('SIGKILL');
        await new Promise((r) => setTimeout(r, 300));
        const srvL4 = await startServer();
        const poolL4 = mysql.createPool({
          host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
          database: 'feat', connectionLimit: 2,
        });
        try {
          await poolL4.query('INSERT INTO legw3 VALUES (9, 90, 900)');
          const [lw4] = await poolL4.query('SELECT w FROM legw3 WHERE id = 5');
          assert.equal(Number(lw4[0].w), 500);
          ok('legacy WAL tail renames suppressed, mixed ALTER retained, post-epoch renames active');
        } finally {
          await poolL4.end();
          srvL4.proc.kill('SIGKILL');
        }
      } finally {
        await poolL3.end().catch(() => {});
        srvL3.proc.kill('SIGKILL');
      }
    } finally {
      await poolL2.end().catch(() => {});
      srvL2.proc.kill('SIGKILL');
    }

    // 9. cross-session rename + commit: WAL encodes the live table name, so
    // crash recovery without a checkpoint preserves the committed row
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    const srvW = await startServer();
    const poolW = mysql.createPool({
      host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
      database: 'feat', connectionLimit: 2,
    });
    await poolW.query('CREATE TABLE wr (id INT PRIMARY KEY, v INT)');
    const wa = await poolW.getConnection();
    const wb = await poolW.getConnection();
    await wa.query('BEGIN');
    await wa.query('INSERT INTO wr VALUES (1, 11)');
    await wb.query('RENAME TABLE wr TO wr2');
    await wa.query('COMMIT');
    // a second insert under the new name must not collide with the buffered one
    await wb.query('INSERT INTO wr2 VALUES (2, 22)');
    wa.release();
    wb.release();
    await poolW.end();
    srvW.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    const srvW2 = await startServer();
    const poolW2 = mysql.createPool({
      host: '127.0.0.1', port: PORT, user: TEST_USER, password: TEST_PASSWORD,
      database: 'feat', connectionLimit: 2,
    });
    try {
      const [wrows] = await poolW2.query('SELECT COUNT(*) c, SUM(v) s FROM wr2');
      assert.equal(Number(wrows[0].c), 2);
      assert.equal(Number(wrows[0].s), 33);
      ok('cross-session rename commit survives crash recovery (WAL live names)');
    } finally {
      await poolW2.end();
      srvW2.proc.kill('SIGKILL');
    }
    srvW.proc.kill('SIGKILL');

    console.log(`ALL PASS (${passed} groups)`);
  } finally {
    srv.proc.kill('SIGKILL');
  }
}

run().catch((err) => { console.error('FAIL:', err.message); process.exit(1); });
