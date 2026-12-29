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

console.log(`xs-test: ${pass} pass ${fail} fail`);
await conn.end();
srv.kill('SIGKILL');
process.exit(fail === 0 ? 0 : 1);
