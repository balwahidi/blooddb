// correlated EXISTS semi-join decorrelation: correctness + timing regression
import mysql from 'mysql2/promise.js';
import { spawn } from 'child_process';
import fs from 'fs';
fs.rmSync('/tmp/xs-data', { recursive: true, force: true });
const BIN = process.env.BLOODDB_BIN;
const srv = spawn(BIN, ['--port', '3399', '--data', '/tmp/xs-data', '--db', 'xsdb', '--wait-timeout', '60'], { env: { ...process.env, BLOODDB_PASSWORD: 'pw' }, stdio: ['ignore', 'ignore', 'pipe'] });
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1200));
const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3399, user: 'root', password: 'pw', database: 'xsdb' });
let pass = 0, fail = 0;
const chk = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

// parent: 1000 rows, child: 3000 rows (3 per parent, one with val>0 & parent_id NULL for even keys)
await conn.query('CREATE TABLE t1 (k INT PRIMARY KEY, name VARCHAR(32))');
await conn.query('CREATE TABLE t2 (id INT PRIMARY KEY, k INT, parent_id INT NULL, val INT)');
let batch = [];
for (let i = 1; i <= 1000; i++) { batch.push(`(${i},'p${i}')`); if (i % 100 === 0) { await conn.query(`INSERT INTO t1 VALUES ${batch.join(',')}`); batch = []; } }
batch = [];
let id = 1;
for (let k = 1; k <= 1000; k++) {
    for (let j = 0; j < 3; j++) {
        // even keys: one row matches (parent_id NULL, val>0); odd keys: none match
        const pid = (k % 2 === 0 && j === 0) ? 'NULL' : '5';
        const val = (k % 2 === 0 && j === 0) ? 7 : 0;
        batch.push(`(${id},${k},${pid},${val})`);
        id++;
        if (batch.length >= 500) { await conn.query(`INSERT INTO t2 VALUES ${batch.join(',')}`); batch = []; }
    }
}
if (batch.length) await conn.query(`INSERT INTO t2 VALUES ${batch.join(',')}`);

// the generic benchmark shape: EXISTS inside a JOIN derived table, in an OR branch
const sql = `SELECT t1.k, ld.cnt FROM t1 LEFT JOIN (
  SELECT d.k AS k, COUNT(*) AS cnt FROM t2 JOIN t1 d ON d.k = t2.k
  WHERE t2.val >= 0 AND (t2.val > 5 OR EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = d.k AND sub.parent_id IS NULL AND sub.val > 0))
  GROUP BY d.k
) ld ON ld.k = t1.k ORDER BY t1.k LIMIT 20`;
const t0 = Date.now();
const [rows] = await conn.query(sql);
const dt = Date.now() - t0;
chk('derived-table correlated exists completes <100ms', dt < 100);
console.log('derived query ms:', dt, 'rows:', rows.length);
// exact results: even keys in first 20 rows have cnt matching rows with val>5 OR exists-matching
// compute expectation in JS: child rows with val>=0 and (val>5 OR (k even and has matching sub row))
const child = [];
id = 1;
for (let k = 1; k <= 1000; k++) for (let j = 0; j < 3; j++) { child.push({ k, pid: (k % 2 === 0 && j === 0) ? null : 5, val: (k % 2 === 0 && j === 0) ? 7 : 0 }); }
const hasSub = {};
for (const c of child) if (c.pid === null && c.val > 0) hasSub[c.k] = true;
const expectCnt = {};
for (const c of child) {
    if (c.val >= 0 && (c.val > 5 || hasSub[c.k])) expectCnt[c.k] = (expectCnt[c.k] || 0) + 1;
}
let ok = rows.length === 20;
for (const r of rows) {
    const exp = expectCnt[r.k] || null;
    const got = r.cnt === null ? null : Number(r.cnt);
    if (exp !== got) { ok = false; console.log('mismatch k', r.k, 'exp', exp, 'got', got); }
}
chk('derived results exact for matched+unmatched rows', ok);

// plain correlated EXISTS in WHERE (no derived table) — matched and unmatched
const t1b = Date.now();
const [r2] = await conn.query('SELECT k FROM t1 WHERE EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = t1.k AND sub.parent_id IS NULL AND sub.val > 0) ORDER BY k');
const dt2 = Date.now() - t1b;
chk('where-exists completes <100ms', dt2 < 100);
chk('where-exists exact even keys', r2.length === 500 && r2.every(r => r.k % 2 === 0));
const [r3] = await conn.query('SELECT COUNT(*) c FROM t1 WHERE NOT EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = t1.k AND sub.parent_id IS NULL AND sub.val > 0)');
chk('not-exists exact odd keys', Number(r3[0].c) === 500);

// cross-type fallback correctness: text outer vs int inner must not produce wrong results
await conn.query('CREATE TABLE tt (k VARCHAR(16) PRIMARY KEY)');
await conn.query("INSERT INTO tt VALUES ('1'),('2'),('x')");
const [r4] = await conn.query("SELECT k FROM tt WHERE EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = tt.k AND sub.parent_id IS NULL) ORDER BY k");
chk('cross-type exists no crash', Array.isArray(r4));

// multi-column correlation
const [r5] = await conn.query('SELECT COUNT(*) c FROM t1 WHERE EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = t1.k AND sub.id > 0 AND sub.val = 0)');
chk('equality-plus-residual exact', Number(r5[0].c) === 1000);


// aggregate-projection EXISTS must NOT be decorrelated: SELECT COUNT(*) always
// returns one row, so EXISTS is true even for unmatched parents
const [r6] = await conn.query('SELECT COUNT(*) c FROM t1 WHERE EXISTS (SELECT COUNT(*) FROM t2 sub WHERE sub.k = 999999 AND sub.k = t1.k)');
chk('aggregate exists always true', Number(r6[0].c) === 1000);

// decimal keys: exact matches hit, distinct values past 6 places never collide
await conn.query('CREATE TABLE dp (k DECIMAL(20,8) PRIMARY KEY, tag INT)');
await conn.query('CREATE TABLE dc (id INT PRIMARY KEY, k DECIMAL(20,8), val INT)');
await conn.query("INSERT INTO dp VALUES (1.00000001,1),(1.00000002,2),(2.5,3)");
await conn.query("INSERT INTO dc VALUES (1,1.00000001,5),(2,2.50000000,5)");
const [r7] = await conn.query('SELECT k FROM dp WHERE EXISTS (SELECT 1 FROM dc sub WHERE sub.k = dp.k AND sub.val = 5) ORDER BY k');
chk('decimal exact match hit', r7.length === 2 && Number(r7[0].k) === 1.00000001 && Number(r7[1].k) === 2.5);
chk('decimal near-miss no false match', !r7.some(r => Number(r.k) === 1.00000002));

// equal decimals at different scales match (1.50000000 vs 1.5)
await conn.query("INSERT INTO dp VALUES (1.50000000,4)");
await conn.query("INSERT INTO dc VALUES (3,1.5,5)");
const [r7b] = await conn.query('SELECT COUNT(*) c FROM dp WHERE EXISTS (SELECT 1 FROM dc sub WHERE sub.k = dp.k AND sub.val = 5 AND dp.k = 1.5)');
chk('decimal cross-scale equality', Number(r7b[0].c) === 1);

// overflow in the correlated outer expression must raise 1690, never a boolean
await conn.query('CREATE TABLE ov1 (k BIGINT PRIMARY KEY)');
await conn.query("INSERT INTO ov1 VALUES (9223372036854775807)");
let ovfErr = null;
try {
    await conn.query('SELECT k FROM ov1 WHERE EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = ov1.k * 9223372036854775807 AND sub.val >= 0)');
} catch (e) { ovfErr = e.errno; }
chk('overflow outer key raises 1690', ovfErr === 1690);

// overflow inside the residual inner predicate must also raise 1690
let ovfErr2 = null;
try {
    await conn.query('SELECT COUNT(*) c FROM t1 WHERE EXISTS (SELECT 1 FROM t2 sub WHERE sub.k = t1.k AND sub.val + 9223372036854775807 > 0) LIMIT 5');
} catch (e) { ovfErr2 = e.errno; }
chk('overflow residual raises 1690', ovfErr2 === 1690);

// mixed-case alias qualification must still decorrelate correctly and fast
await conn.query('CREATE TABLE mc_o (k INT PRIMARY KEY)');
await conn.query("INSERT INTO mc_o VALUES (2),(3)");
const t8 = Date.now();
const [r8] = await conn.query('SELECT k FROM mc_o WHERE EXISTS (SELECT 1 FROM t2 Sub WHERE Sub.k = mc_o.k AND sub.parent_id IS NULL AND SUB.val > 0)');
chk('mixed-case alias exact result', r8.length === 1 && Number(r8[0].k) === 2);
chk('mixed-case alias fast (decorrelated)', Date.now() - t8 < 100);


// float probe on an indexed decimal column must not miss exact-f64 matches
await conn.query('CREATE TABLE df1 (id INT PRIMARY KEY, dc DECIMAL(10,2), KEY ix_dc (dc))');
await conn.query("INSERT INTO df1 VALUES (1, 1.50), (2, 2.25)");
const [rf1] = await conn.query('SELECT id FROM df1 WHERE dc = CAST(1.5 AS DOUBLE) ORDER BY id');
chk('float probe finds decimal row', rf1.length === 1 && Number(rf1[0].id) === 1);
await conn.query("INSERT INTO df1 VALUES (3, 2.00)");
const [rf2] = await conn.query('SELECT id FROM df1 WHERE dc = 2 ORDER BY id');
chk('int probe finds integral decimal row', rf2.length === 1 && Number(rf2[0].id) === 3);
const [rf3] = await conn.query('SELECT COUNT(*) c FROM df1 WHERE dc = CAST(2.25 AS DOUBLE)');
chk('float probe exact second row', Number(rf3[0].c) === 1);

// case-colliding outer/inner aliases: correctness preserved (naive fallback)
await conn.query('CREATE TABLE ca_outer (k INT PRIMARY KEY, x INT)');
await conn.query('CREATE TABLE ca_inner (k INT PRIMARY KEY, v INT)');
await conn.query('INSERT INTO ca_outer VALUES (1, 10), (2, 20)');
await conn.query('INSERT INTO ca_inner VALUES (1, 5)');
// inner alias shadows the outer one (SQL case-insensitive binding): both rows
// satisfy the inner-inner comparison, and the decorrelated path must not
// diverge from that naive result
const [rc1] = await conn.query('SELECT k FROM ca_outer A WHERE EXISTS (SELECT 1 FROM ca_inner a WHERE a.k = A.k AND a.v = 5) ORDER BY k');
chk('case-colliding alias matches naive shadowing', rc1.length === 2);
// an outer-only column qualified through the colliding alias resolves outward
// in naive evaluation; decorrelation must decline rather than evaluate it
// against inner rows (where it would be null)
const [rc2] = await conn.query('SELECT k FROM ca_outer A WHERE EXISTS (SELECT 1 FROM ca_inner a WHERE a.k = A.k AND A.x = 10) ORDER BY k');
chk('outer-only column through colliding alias exact', rc2.length === 1 && Number(rc2[0].k) === 1);

console.log(`xs-test: ${pass} pass ${fail} fail`);
await conn.end();
srv.kill('SIGKILL');
process.exit(fail === 0 ? 0 : 1);
