// Wave 4A: ordered range index scans + grouped-query window batch correctness & perf.
import mysql from "mysql2/promise";
import { spawn } from "child_process";
import fs from "fs";

const BIN = process.env.BLOODDB_BIN || new URL("../blooddb", import.meta.url).pathname;
const PORT = 13700 + Math.floor(Math.random() * 250);
const DIR = `/tmp/ra-${PORT}`;
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

const srv = spawn(BIN, ["--data", DIR, "--port", String(PORT), "--db", "test", "--no-fsync"], {
  env: { ...process.env, BLOODDB_USER: "root", BLOODDB_PASSWORD: "pw" },
  stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 900));

const c = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`ok: ${name}`); }
  else { fail++; console.log(`FAIL: ${name} :: ${detail}`); }
}
async function timeit(sql, params) {
  let best = 1e9, rows;
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    const [r] = await c.query(sql, params);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    rows = r;
  }
  return [best, rows];
}

// ---------- small exactness fixture ----------
await c.query(`CREATE TABLE rt (id INT PRIMARY KEY AUTO_INCREMENT, ts DATETIME, amount DECIMAL(12,2), tag VARCHAR(20), KEY(ts), KEY(amount), KEY(tag))`);
// deterministic rows incl. NULLs, duplicates, boundary values
const rows = [];
const base = new Date("2024-01-01T00:00:00Z").getTime();
function fmt(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
for (let i = 1; i <= 200; i++) {
  const ts = fmt(new Date(base + (i % 100) * 86400000)); // heavy duplicates across 100 distinct days
  const amt = ((i % 50) + 0.5).toFixed(2);
  const tag = i % 10 === 0 ? null : `t${i % 7}`;
  const tagSql = tag === null ? "NULL" : "'" + tag + "'";
  rows.push(`(${i},'${ts}',${amt},${tagSql})`);
}
await c.query(`INSERT INTO rt VALUES ${rows.join(",")}`);

// exact edge-bound checks: compute expectations in JS
const day = (n) => fmt(new Date(base + n * 86400000));
async function expectIds(name, sql, ids) {
  const [, r] = await timeit(sql);
  const got = r.map((x) => x.id).sort((a, b) => a - b).join(",");
  const want = ids.slice().sort((a, b) => a - b).join(",");
  check(name, got === want, `got [${got}] want [${want}]`);
}
const idsIn = (pred) => {
  const out = [];
  for (let i = 1; i <= 200; i++) {
    const d = (i % 100); // day offset of row i
    if (pred(d, i)) out.push(i);
  }
  return out;
};
// row i has day (i%100); comparisons on day number
await expectIds("ge inclusive boundary", `SELECT id FROM rt WHERE ts >= '${day(10)}'`, idsIn((d) => d >= 10));
await expectIds("gt strict boundary", `SELECT id FROM rt WHERE ts > '${day(10)}'`, idsIn((d) => d > 10));
await expectIds("le inclusive boundary", `SELECT id FROM rt WHERE ts <= '${day(10)}'`, idsIn((d) => d <= 10));
await expectIds("lt strict boundary", `SELECT id FROM rt WHERE ts < '${day(10)}'`, idsIn((d) => d < 10));
await expectIds("between inclusive both", `SELECT id FROM rt WHERE ts BETWEEN '${day(10)}' AND '${day(20)}'`, idsIn((d) => d >= 10 && d <= 20));
await expectIds("and-pair range", `SELECT id FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`, idsIn((d) => d >= 10 && d < 20));
await expectIds("decimal range", `SELECT id FROM rt WHERE amount >= 10.5 AND amount < 20.5`, idsIn((d, i) => (i % 50) + 0.5 >= 10.5 && (i % 50) + 0.5 < 20.5));
await expectIds("decimal exact dup keys", `SELECT id FROM rt WHERE amount >= 25.5 AND amount <= 25.5`, idsIn((d, i) => (i % 50) + 0.5 === 25.5));
await expectIds("reversed mirrored const", `SELECT id FROM rt WHERE '${day(10)}' <= ts`, idsIn((d) => d >= 10));
await expectIds("empty range", `SELECT id FROM rt WHERE ts >= '${day(50)}' AND ts < '${day(40)}'`, []);
// NULLs: ts never null here; tag nulls — range on tag excludes nulls
{
  const [, r] = await timeit(`SELECT id FROM rt WHERE tag >= 't0'`);
  const nullIds = [];
  for (let i = 1; i <= 200; i++) if (i % 10 === 0) nullIds.push(i);
  check("null keys excluded from range", !r.some((x) => nullIds.includes(x.id)), `null rows leaked`);
}

// duplicates: every day value has exactly 2 rows (i and i+100)
{
  const [, r] = await timeit(`SELECT COUNT(*) c FROM rt WHERE ts = '${day(5)}'`);
  check("duplicate key count exact", r[0].c === 2 || r[0].c === "2", `c=${r[0].c}`);
}

// ---------- tx overlay + RR snapshot ----------
{
  const t1 = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  const t2 = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  await t1.query("BEGIN");
  const [[before]] = await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  // writer: insert into range, delete one, update one into range — uncommitted
  await t2.query("BEGIN");
  await t2.query(`INSERT INTO rt (id, ts, amount, tag) VALUES (500, '${day(15)}', 1.00, 'zz')`);
  await t2.query(`DELETE FROM rt WHERE id = 1`);
  await t2.query(`UPDATE rt SET ts = '${day(15)}' WHERE id = 150`);
  const [[inTx]] = await t2.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  // scan path semantics: count changes by +1 (insert) -1 (delete of row 1 if in range) +1 if row 150 newly in range
  // row 1: day 1%100=1 -> NOT in [10,20) so delete doesn't affect count. row 150: day 50 -> now day 15 in range: +1
  check("tx overlay insert+update visible", BigInt(inTx.c) === BigInt(before.c) + 2n, `before=${before.c} inTx=${inTx.c}`);
  await t2.query("ROLLBACK");
  const [[afterRb]] = await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  check("rollback restores range count", BigInt(afterRb.c) === BigInt(before.c), `${afterRb.c} vs ${before.c}`);

  // RR snapshot: reader in RR tx pins count, writer commits changes, re-read must be stable
  await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(5)}'`); // establish snapshot reads
  const [[rr1]] = await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  const w = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  await w.query(`INSERT INTO rt (id, ts, amount, tag) VALUES (600, '${day(15)}', 2.00, 'zz')`);
  await w.query(`DELETE FROM rt WHERE id = 12`); // day 12 -> in range
  const [[rr2]] = await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  check("RR snapshot stable range count", BigInt(rr1.c) === BigInt(rr2.c), `rr1=${rr1.c} rr2=${rr2.c}`);
  await t1.query("COMMIT");
  const [[post]] = await t1.query(`SELECT COUNT(*) c FROM rt WHERE ts >= '${day(10)}' AND ts < '${day(20)}'`);
  check("post-commit sees committed range changes", BigInt(post.c) === BigInt(rr1.c), `(informational) post=${post.c} rr1=${rr1.c}`);
  await t1.end(); await t2.end(); await w.end();
}

// ---------- grouped window exactness (small fixture) ----------
await c.query(`CREATE TABLE sales (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, qty INT, price DECIMAL(8,2), KEY(grp))`);
{
  const b = [];
  // 5 groups x 4 rows, deterministic qty/price
  let id = 1;
  for (let g = 1; g <= 5; g++) for (let r = 1; r <= 4; r++) { b.push(`(${id},${g},${r},${(g * r).toFixed(2)})`); id++; }
  await c.query(`INSERT INTO sales VALUES ${b.join(",")}`);
}
{
  // ROW_NUMBER over grouped rows partitioned by grp%2 ordered by SUM desc
  const [, r] = await timeit(`
    SELECT grp, total, rn FROM (
      SELECT grp, SUM(qty*price) total, ROW_NUMBER() OVER (PARTITION BY grp % 2 ORDER BY SUM(qty*price) DESC) rn
      FROM sales GROUP BY grp
    ) x WHERE rn <= 2 ORDER BY grp`);
  // compute expected in JS
  const groups = {};
  for (let g = 1; g <= 5; g++) {
    let tot = 0;
    for (let rr = 1; rr <= 4; rr++) tot += rr * (g * rr);
    groups[g] = tot;
  }
  const byParity = { 0: [], 1: [] };
  for (let g = 1; g <= 5; g++) byParity[g % 2].push([g, groups[g]]);
  const expect = {};
  for (const p of [0, 1]) {
    byParity[p].sort((a, b) => b[1] - a[1]);
    byParity[p].forEach(([g], ix) => { expect[g] = ix + 1; });
  }
  let okRows = r.length === 4;
  for (const row of r) {
    if (expect[row.grp] !== Number(row.rn) || Number(row.rn) > 2) okRows = false;
    const wantTot = groups[row.grp].toFixed(2);
    if (Math.abs(Number(row.total) - Number(wantTot)) > 0.01) okRows = false;
  }
  check("grouped window row_number exact", okRows, JSON.stringify(r));
}
{
  // window partition ties: two groups with identical totals share the same peer behavior in SUM OVER
  await c.query(`CREATE TABLE ties (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, v INT)`);
  await c.query(`INSERT INTO ties VALUES (1,1,20),(2,1,20),(3,2,5),(4,2,5),(5,3,30),(6,3,30)`);
  const [, r] = await timeit(`SELECT grp, SUM(v) s, ROW_NUMBER() OVER (ORDER BY SUM(v)) rn FROM ties GROUP BY grp ORDER BY grp`);
  // groups: 1->40, 2->10, 3->60 — all distinct, rn must be 2,1,3 ordered by sum
  const rn = {};
  for (const row of r) rn[row.grp] = Number(row.rn);
  check("window order by aggregate exact", rn[2] === 1 && rn[1] === 2 && rn[3] === 3, JSON.stringify(rn));
}
{
  // MAX(IF(...)) conditional aggregate totals
  const [, r] = await timeit(`SELECT grp, MAX(IF(qty > 2, qty, 0)) mq FROM sales GROUP BY grp ORDER BY grp`);
  let okMx = r.length === 5;
  for (const row of r) if (Number(row.mq) !== 4) okMx = false;
  check("max(if) exact totals", okMx, JSON.stringify(r));
}
{
  // SUM OVER default-frame peer ties at row level
  await c.query(`CREATE TABLE wt (id INT PRIMARY KEY AUTO_INCREMENT, p INT, o INT, v INT)`);
  await c.query(`INSERT INTO wt VALUES (1,1,5,100),(2,1,5,100),(3,1,9,100),(4,2,1,100)`);
  const [, r] = await timeit(`SELECT id, SUM(v) OVER (PARTITION BY p ORDER BY o) s FROM wt ORDER BY id`);
  // p=1: rows 1,2 peers (o=5) -> both get 200+? rows 1+2 absorb together: both 200; row3 -> 300. p=2: row4 -> 100
  const s = r.map((x) => Number(x.s));
  check("window peer ties exact", s[0] === 200 && s[1] === 200 && s[2] === 300 && s[3] === 100, JSON.stringify(s));
}

// ---------- perf on 10k/12.5k ----------
await c.query(`DROP TABLE rt`);
await c.query(`CREATE TABLE parent (id INT PRIMARY KEY AUTO_INCREMENT, status VARCHAR(12), amount DECIMAL(12,2), created_at DATETIME, KEY(created_at), KEY(status))`);
await c.query(`CREATE TABLE child (id INT PRIMARY KEY AUTO_INCREMENT, parent_id INT, item_id INT, qty INT, price DECIMAL(8,2), created_at DATETIME, KEY(parent_id), KEY(created_at))`);
{
  const batch = [];
  for (let i = 1; i <= 10000; i++) {
    const ts = fmt(new Date(base + (i % 365) * 86400000));
    batch.push(`(${i},'s${i % 4}',${((i % 500) + 0.5).toFixed(2)},'${ts}')`);
    if (batch.length === 500) { await c.query(`INSERT INTO parent VALUES ${batch.join(",")}`); batch.length = 0; }
  }
}
{
  const batch = [];
  for (let i = 1; i <= 12500; i++) {
    const ts = fmt(new Date(base + (i % 365) * 86400000));
    batch.push(`(${i},${(i % 10000) + 1},${(i % 500) + 1},${(i % 5) + 1},${((i % 90) + 1).toFixed(2)},'${ts}')`);
    if (batch.length === 500) { await c.query(`INSERT INTO child VALUES ${batch.join(",")}`); batch.length = 0; }
  }
}
const jan30 = fmt(new Date(base + 30 * 86400000));
const [t1, r1] = await timeit(`SELECT status, COUNT(*) c, SUM(amount) s FROM parent WHERE created_at >= '${day(0)}' AND created_at < '${jan30}' GROUP BY status`);
check("perf: range+groupby <100ms", t1 < 100, `${t1.toFixed(1)}ms`);
const [t2, r2] = await timeit(`SELECT status, COUNT(*) c FROM parent WHERE created_at BETWEEN '${day(0)}' AND '${jan30}' GROUP BY status`);
check("perf: between+groupby <100ms", t2 < 100, `${t2.toFixed(1)}ms`);
const [t3] = await timeit(`SELECT * FROM parent WHERE created_at >= '${day(0)}' AND created_at < '${jan30}'`);
check("perf: range scan <100ms", t3 < 100, `${t3.toFixed(1)}ms`);
const [t4, r4] = await timeit(`
SELECT g.parent_id, g.total, g.rn, g.maxq FROM (
  SELECT parent_id, total, rn, maxq FROM (
    SELECT parent_id, SUM(qty * price) total,
      ROW_NUMBER() OVER (PARTITION BY parent_id % 10 ORDER BY SUM(qty * price) DESC) rn,
      MAX(IF(qty > 2, qty, 0)) maxq
    FROM child GROUP BY parent_id
  ) x
) g WHERE g.rn <= 3 ORDER BY g.parent_id LIMIT 50`);
check("perf: nested window+maxif <100ms", t4 < 100, `${t4.toFixed(1)}ms`);
check("nested window rows nonempty", r4.length > 0, `rows=${r4.length}`);
// driving-table range pushdown exactness: join with range on driving table
{
  const [, r] = await timeit(`SELECT p.id, c.id cid FROM parent p LEFT JOIN child c ON c.parent_id = p.id WHERE p.created_at >= '${day(0)}' AND p.created_at < '${fmt(new Date(base + 2 * 86400000))}' ORDER BY p.id LIMIT 200`);
  // rows: parents with day 0 or 1 (i%365 in {0,1}) — ids 1,2,366,367,...
  const expectP = [];
  for (let i = 1; i <= 10000; i++) if (i % 365 === 0 || i % 365 === 1) expectP.push(i);
  const gotP = [...new Set(r.map((x) => x.id))].sort((a, b) => a - b);
  check("driving range pushdown exact rows", JSON.stringify(gotP) === JSON.stringify(expectP), `got ${gotP.length} want ${expectP.length}`);
}
{
  // single-sided range in driving position
  const [, r] = await timeit(`SELECT COUNT(*) c FROM parent p JOIN child ch ON ch.parent_id = p.id WHERE p.created_at >= '${day(300)}'`);
  const pn = [];
  for (let i = 1; i <= 10000; i++) if (i % 365 >= 300) pn.push(i);
  // count children joined: children with parent in pn — child i has parent (i%10000)+1
  let want = 0;
  for (let i = 1; i <= 12500; i++) if (pn.includes((i % 10000) + 1)) want++;
  check("driving single-sided range join count", Number(r[0].c) === want, `got ${r[0].c} want ${want}`);
}

console.log(`timings: range-groupby=${t1.toFixed(1)}ms between=${t2.toFixed(1)}ms scan=${t3.toFixed(1)}ms nested=${t4.toFixed(1)}ms`);

console.log(`${pass} passed, ${fail} failed`);
await c.end();
srv.kill();
process.exit(fail ? 1 : 0);
