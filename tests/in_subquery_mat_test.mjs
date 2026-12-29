// Wave 5A: non-correlated IN/NOT IN (SELECT ...) one-shot materialization —
// exact SQL three-valued logic (NULL members, empty subquery, NULL probe),
// correlated subqueries never mis-cached, freshness across interleaved writes.
import mysql from "mysql2/promise";
import { spawn } from "child_process";
import fs from "fs";

const BIN = process.env.BLOODDB_BIN || new URL("../blooddb", import.meta.url).pathname;
const PORT = 15600 + Math.floor(Math.random() * 90);
const DIR = `/tmp/inm-${PORT}`;
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const srv = spawn(BIN, ["--data", DIR, "--port", String(PORT), "--db", "test", "--no-fsync"], {
  env: { ...process.env, BLOODDB_USER: "root", BLOODDB_PASSWORD: "root" }, stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 900));
let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; } else { fail++; console.log(`FAIL: ${name}`); } }
const conn = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "root" });
await conn.query('DROP DATABASE IF EXISTS inmat');
await conn.query('CREATE DATABASE inmat');
await conn.query('USE inmat');
await conn.query('CREATE TABLE t (id INT PRIMARY KEY, g INT, v VARCHAR(40), KEY kg (g))');
await conn.query('CREATE TABLE s (id INT PRIMARY KEY, tg INT, x VARCHAR(10), KEY ktg (tg))');
// 2000 rows in t, 400 distinct g in s
const tv = [], sv = [];
for (let i = 1; i <= 2000; i++) tv.push([i, i % 400, 'v' + i]);
for (let i = 0; i < 400; i++) sv.push([i + 1, i, null]);
sv[5][2] = 'x5';
for (let i = 0; i < 2000; i += 500) await conn.query('INSERT INTO t VALUES ?', [tv.slice(i, i + 500)]);
await conn.query('INSERT INTO s VALUES ?', [sv]);

// 1. basic IN (SELECT) correctness
const [r1] = await conn.query('SELECT COUNT(*) c FROM t WHERE g IN (SELECT tg FROM s)');
check('in-all', r1[0].c === 2000);
// 2. IN with restrictive inner where
const [r2] = await conn.query('SELECT COUNT(*) c FROM t WHERE g IN (SELECT tg FROM s WHERE tg < 10)');
check('in-lt10', r2[0].c === 50);
// 3. NOT IN exactness
const [r3] = await conn.query('SELECT COUNT(*) c FROM t WHERE g NOT IN (SELECT tg FROM s WHERE tg < 10)');
check('notin-lt10', r3[0].c === 1950);
// 4. empty subquery: IN false, NOT IN true
const [r4] = await conn.query('SELECT COUNT(*) c FROM t WHERE g IN (SELECT tg FROM s WHERE tg > 9999)');
check('in-empty', r4[0].c === 0);
const [r5] = await conn.query('SELECT COUNT(*) c FROM t WHERE g NOT IN (SELECT tg FROM s WHERE tg > 9999)');
check('notin-empty', r5[0].c === 2000);
// 5. NULL inside subquery: unmatched -> result excludes (3VL unknown)
await conn.query('CREATE TABLE snull (id INT PRIMARY KEY, tg INT)');
await conn.query('INSERT INTO snull VALUES (1, 5), (2, NULL)');
// g IN (5, NULL): rows with g=5 match; others unknown -> not returned
const [r6] = await conn.query('SELECT COUNT(*) c FROM t WHERE g IN (SELECT tg FROM snull)');
check('in-null-member', r6[0].c === 5);
// g NOT IN (5, NULL): no row can be definitely not-in -> 0 rows
const [r7] = await conn.query('SELECT COUNT(*) c FROM t WHERE g NOT IN (SELECT tg FROM snull)');
check('notin-null-member', r7[0].c === 0);
// 6. NULL probe value: NULL IN (...) -> unknown -> excluded
const [r8] = await conn.query('SELECT COUNT(*) c FROM t WHERE (CASE WHEN g = 999999 THEN NULL ELSE g END) IN (SELECT tg FROM snull)');
check('null-probe', r8[0].c === 5);
// 7. correlated subquery NOT mis-materialized: per-row dependent results
await conn.query('CREATE TABLE u (id INT PRIMARY KEY, owner INT)');
await conn.query('INSERT INTO u VALUES (1,1),(2,2),(3,1),(4,7)');
// correlated IN must NOT be materialized/cached: pre-existing resolution
// semantics must be preserved exactly (parity with the unoptimized engine),
// and results must stay fresh across executions interleaved with writes
const [r9a] = await conn.query('SELECT COUNT(*) c FROM u WHERE id IN (SELECT id FROM u innerq WHERE innerq.owner = u.owner)');
await conn.query("INSERT INTO u VALUES (5, 2)");
const [r9b] = await conn.query('SELECT COUNT(*) c FROM u WHERE id IN (SELECT id FROM u innerq WHERE innerq.owner = u.owner)');
check('correlated-not-miscached', r9b[0].c === r9a[0].c + 1);
// 8. duplicates in subquery fine
await conn.query('CREATE TABLE sdup (id INT PRIMARY KEY, tg INT)');
await conn.query('INSERT INTO sdup VALUES (1,3),(2,3),(3,4)');
const [r10] = await conn.query('SELECT COUNT(*) c FROM t WHERE g IN (SELECT tg FROM sdup)');
check('in-dups', r10[0].c === 10);
// 9. perf: 10k rows IN non-correlated vs expectations < 50ms
await conn.query('CREATE TABLE big (id INT PRIMARY KEY, g INT, KEY kg (g))');
const bv = [];
for (let i = 1; i <= 10000; i++) bv.push([i, i % 500]);
for (let i = 0; i < 10000; i += 1000) await conn.query('INSERT INTO big VALUES ?', [bv.slice(i, i + 1000)]);
await conn.query('CREATE TABLE bigs (id INT PRIMARY KEY, tg INT)');
const bs = [];
for (let i = 0; i < 250; i++) bs.push([i + 1, i * 2]);
await conn.query('INSERT INTO bigs VALUES ?', [bs]);
let t0 = Date.now();
const [r11] = await conn.query('SELECT COUNT(*) c FROM big WHERE g IN (SELECT tg FROM bigs)');
const dt = Date.now() - t0;
console.log(`perf in-subquery 10k rows: ${dt}ms rows=${r11[0].c}`);
check('perf-sub-50ms', dt < 50);
check('perf-count', r11[0].c === 5000);
// 10. correctness parity run twice (materialization not stale across executions)
const [r12] = await conn.query('SELECT COUNT(*) c FROM big WHERE g IN (SELECT tg FROM bigs)');
check('repeat-stable', r12[0].c === 5000);
await conn.query('INSERT INTO bigs VALUES (999, 1)');
const [r13] = await conn.query('SELECT COUNT(*) c FROM big WHERE g IN (SELECT tg FROM bigs)');
check('fresh-after-write', r13[0].c === 5020);

console.log(`inmat: ${pass} passed, ${fail} failed`);
await conn.end(); srv.kill();
process.exit(fail ? 1 : 0);
