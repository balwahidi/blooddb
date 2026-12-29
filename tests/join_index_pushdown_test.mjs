// Wave 3A: driving-table WHERE pushdown + right-side indexed ON probe.
// Generic shapes on 2k parents / 6k children / 500 items + kv table.
import mysql from "mysql2/promise";
import { spawn, execSync } from "child_process";
import fs from "fs";

const BIN = process.env.BLOODDB_BIN || new URL("../blooddb", import.meta.url).pathname;
const PORT = 13300 + Math.floor(Math.random() * 400);
const DIR = `/tmp/jp-${PORT}`;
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
  const t0 = process.hrtime.bigint();
  const [rows] = await c.query(sql, params);
  return [Number(process.hrtime.bigint() - t0) / 1e6, rows];
}

// ---- seed ----
await c.query(`CREATE TABLE parent (id INT PRIMARY KEY AUTO_INCREMENT, b_id INT, t_id INT, name VARCHAR(40), KEY(b_id), KEY(t_id))`);
await c.query(`CREATE TABLE child (id INT PRIMARY KEY AUTO_INCREMENT, parent_id INT, item_id INT, qty INT, KEY(parent_id), KEY(item_id))`);
await c.query(`CREATE TABLE items (id INT PRIMARY KEY AUTO_INCREMENT, code VARCHAR(30), name VARCHAR(60), active INT, KEY(code))`);
await c.query(`CREATE TABLE kv (k VARCHAR(30), v VARCHAR(80), KEY(k))`);
await c.query(`CREATE TABLE lookup1 (id INT PRIMARY KEY, name VARCHAR(40))`);
await c.query(`CREATE TABLE lookup2 (id INT PRIMARY KEY, num VARCHAR(20))`);

{
  const batch = [];
  for (let i = 1; i <= 2000; i++) batch.push(`(${i},${(i % 50) + 1},${(i % 20) + 1},'p${i}')`);
  for (let i = 0; i < batch.length; i += 200) await c.query(`INSERT INTO parent VALUES ${batch.slice(i, i + 200).join(",")}`);
}
{
  const batch = [];
  for (let i = 1; i <= 6000; i++) batch.push(`(${i},${(i % 2000) + 1},${(i % 500) + 1},${i % 5})`);
  for (let i = 0; i < batch.length; i += 250) await c.query(`INSERT INTO child VALUES ${batch.slice(i, i + 250).join(",")}`);
}
{
  const batch = [];
  for (let i = 1; i <= 500; i++) batch.push(`(${i},'code${i}','item${i}',1)`);
  await c.query(`INSERT INTO items VALUES ${batch.join(",")}`);
}
{
  const batch = [];
  for (let i = 1; i <= 2000; i++) for (const k of ["c1", "c2", "c3", "c4"]) batch.push(`('${k}-${i}','val${i}')`);
  for (let i = 0; i < batch.length; i += 300) await c.query(`INSERT INTO kv VALUES ${batch.slice(i, i + 300).join(",")}`);
}
for (let i = 1; i <= 50; i++) await c.query(`INSERT INTO lookup1 VALUES (${i},'n${i}')`);
for (let i = 1; i <= 20; i++) await c.query(`INSERT INTO lookup2 VALUES (${i},'t${i}')`);

console.log("seeded");

// kv keys are 'c1-<parentid>' style: shape 1 uses k = 'c1-7' constants
const s1 = `SELECT a.*, k1.v v1, k2.v v2, k3.v v3, k4.v v4, c.id cid
  FROM parent a
  LEFT JOIN kv k1 ON k1.k = CONCAT('c1-', a.id)
  LEFT JOIN kv k2 ON k2.k = CONCAT('c2-', a.id)
  LEFT JOIN kv k3 ON k3.k = CONCAT('c3-', a.id)
  LEFT JOIN kv k4 ON k4.k = CONCAT('c4-', a.id)
  LEFT JOIN child c ON c.parent_id = a.id
  WHERE a.id = ?`;
const s2 = `SELECT c.*, i.name iname FROM child c LEFT JOIN items i ON i.id = c.item_id WHERE c.parent_id = ?`;
const s3 = `SELECT a.*, b.name, t.num FROM parent a LEFT JOIN lookup1 b ON b.id = a.b_id LEFT JOIN lookup2 t ON t.id = a.t_id WHERE a.id = ?`;
const s4 = `SELECT i.*, c.id cid FROM items i LEFT JOIN child c ON c.item_id = i.id WHERE i.code = ?`;

// correctness references first
const [t1, r1] = await timeit(s1, [7]);
check("shape1 rows: parent 7 + its children", r1.length === 3 && r1.every((r) => r.id === 7), JSON.stringify(r1).slice(0, 200));
const [t2, r2] = await timeit(s2, [7]);
check("shape2 rows: children of parent 7 with item names", r2.length === 3 && r2.every((r) => r.parent_id === 7 && r.iname), JSON.stringify(r2).slice(0, 200));
const [t3, r3] = await timeit(s3, [7]);
check("shape3 rows: single parent w lookups", r3.length === 1 && r3[0].name === "n8" && r3[0].num === "t8", JSON.stringify(r3).slice(0, 200));
const [t4, r4] = await timeit(s4, ["code7"]);
check("shape4 rows: item code7 + children", r4.length >= 1 && r4[0].code === "code7", JSON.stringify(r4).slice(0, 200));

// perf: best-of-5
async function best(sql, params, n = 5) {
  let b = 1e9;
  for (let i = 0; i < n; i++) {
    const [ms] = await timeit(sql, params);
    if (ms < b) b = ms;
  }
  return b;
}
const b1 = await best(s1, [7]);
const b2 = await best(s2, [7]);
const b3 = await best(s3, [7]);
const b4 = await best(s4, ["code7"]);
console.log(`shape1 best: ${b1.toFixed(2)}ms`);
console.log(`shape2 best: ${b2.toFixed(2)}ms`);
console.log(`shape3 best: ${b3.toFixed(2)}ms`);
console.log(`shape4 best: ${b4.toFixed(2)}ms`);
check("shape1 < 5ms", b1 < 5, `${b1}ms`);
check("shape2 < 5ms", b2 < 5, `${b2}ms`);
check("shape3 < 3ms", b3 < 3, `${b3}ms`);
check("shape4 < 5ms", b4 < 5, `${b4}ms`);

// LEFT JOIN null-padding exactness: parent with no children still padded
await c.query(`INSERT INTO parent (id, b_id, t_id, name) VALUES (9999, 1, 1, 'lonely')`);
const [rpad] = await c.query(s2.replace("c.parent_id = ?", "c.parent_id = 999999"));
check("shape2 empty result for missing parent", rpad.length === 0, String(rpad.length));
const [rpad2] = await c.query(`SELECT a.*, c.id cid FROM parent a LEFT JOIN child c ON c.parent_id = a.id WHERE a.id = 9999`);
check("LEFT JOIN padding: childless parent row kept with NULL cid", rpad2.length === 1 && rpad2[0].cid === null, JSON.stringify(rpad2).slice(0, 150));

// unmatched kv (constant key present but no kv row) still pads
const [rpad3] = await c.query(`SELECT a.id, k1.v FROM parent a LEFT JOIN kv k1 ON k1.k = 'nonexistent-key' WHERE a.id = 5`);
check("const-key LEFT JOIN padding on no kv match", rpad3.length === 1 && rpad3[0].v === null, JSON.stringify(rpad3));


// regression: leading UNINDEXED conjunct must not mask a later indexed one (driving side)
{
  const t0 = performance.now();
  const [rm] = await c.query(`SELECT a.id aid, c.id cid FROM parent a LEFT JOIN child c ON c.parent_id = a.id WHERE a.name = 'zzz-nomatch' AND a.id = 5`);
  const ms = performance.now() - t0;
  const [ctrl] = await c.query(`SELECT a.id aid, c.id cid FROM parent a LEFT JOIN child c ON c.parent_id = a.id WHERE a.id = 5 AND a.name = 'zzz-nomatch'`);
  check("unindexed-leading driving conjunct: exact rows match reordered control", JSON.stringify(rm) === JSON.stringify(ctrl), JSON.stringify(rm).slice(0, 150));
  check("unindexed-leading driving conjunct still uses index (fast)", ms < 5, ms.toFixed(2) + "ms");
}

// regression: leading UNINDEXED conjunct must not mask the indexed join probe key (ON side)
{
  const t0 = performance.now();
  const [rm] = await c.query(`SELECT a.id aid, c.id cid FROM parent a LEFT JOIN child c ON c.qty = 3 AND c.parent_id = a.id WHERE a.id = 5`);
  const ms = performance.now() - t0;
  const [ctrl] = await c.query(`SELECT a.id aid, c.id cid FROM parent a LEFT JOIN child c ON c.parent_id = a.id AND c.qty = 3 WHERE a.id = 5`);
  check("unindexed-leading ON conjunct: exact rows match reordered control", JSON.stringify(rm) === JSON.stringify(ctrl), JSON.stringify(rm).slice(0, 150));
  check("unindexed-leading ON conjunct still probes index (fast)", ms < 5, ms.toFixed(2) + "ms");
}

// regression: an overflowing decimal probe key must surface error 1690, not silently return empty
{
  let errno = 0;
  try {
    await c.query(`SELECT a.id FROM parent a LEFT JOIN child c ON c.parent_id = a.id WHERE a.id = 99999999999999999999999999.5 * 99999999999999999999999999.5`);
  } catch (e) {
    errno = e.errno || 0;
  }
  check("overflowing decimal probe key raises 1690", errno === 1690, "errno=" + errno);
}


// regression: overflow in a non-key conjunct must surface 1690 even when the probe hits zero rows
{
  let errno = 0;
  try {
    await c.query(`SELECT a.id FROM parent a LEFT JOIN child c ON c.parent_id = a.id WHERE a.b_id = 99999999999999999999999999.5 * 99999999999999999999999999.5 AND a.id = 99999999`);
  } catch (e) {
    errno = e.errno || 0;
  }
  check("zero-hit probe still surfaces overflow 1690", errno === 1690, "errno=" + errno);
}


// regression: correlated EXISTS equijoin overflow surfaces 1690 through the hash join residual
{
  await c.query(`CREATE TABLE IF NOT EXISTS ovf_o (n BIGINT)`);
  await c.query(`DELETE FROM ovf_o`);
  await c.query(`INSERT INTO ovf_o VALUES (9223372036854775807)`);
  let errno = 0;
  try {
    await c.query(`SELECT o.n FROM ovf_o o WHERE EXISTS (SELECT 1 FROM parent p JOIN child c ON c.parent_id = p.id AND o.n + 1 > 0)`);
  } catch (e) {
    errno = e.errno || 0;
  }
  check("correlated hash-join residual overflow raises 1690", errno === 1690, "errno=" + errno);
  await c.query(`DROP TABLE ovf_o`);
}


// regression: rounded DOUBLE probes on integer columns at/above 2^53 must not miss BIGINT matches
{
  await c.query(`CREATE TABLE IF NOT EXISTS fp_bi (id BIGINT PRIMARY KEY, v INT)`);
  await c.query(`DELETE FROM fp_bi`);
  await c.query(`INSERT INTO fp_bi VALUES (9007199254740993, 1), (9007199254740992, 2), (5, 3)`);
  const [q1] = await c.query(`SELECT v FROM fp_bi WHERE id = 9007199254740993`);
  check("exact bigint probe hits only exact row", q1.length === 1 && q1[0].v === 1, JSON.stringify(q1));
  const [q2] = await c.query(`SELECT v FROM fp_bi WHERE id = 9007199254740992.0`);
  const [q3] = await c.query(`SELECT x.v FROM fp_bi x JOIN fp_bi y ON y.id = x.id WHERE x.id = 9007199254740992.0`);
  check("float>=2^53 scan vs join probe parity", JSON.stringify(q2.map((x) => x.v).sort()) === JSON.stringify(q3.map((x) => x.v).sort()), JSON.stringify({ q2, q3 }));
  const [q4] = await c.query(`SELECT v FROM fp_bi WHERE id = 5.0`);
  check("small integral float probe exact", q4.length === 1 && q4[0].v === 3, JSON.stringify(q4));
  await c.query(`DROP TABLE fp_bi`);
}


// regression: NaN probe keys return empty (never table-wide matches)
{
  await c.query(`CREATE TABLE IF NOT EXISTS nan_bi (id BIGINT PRIMARY KEY, v DOUBLE)`);
  await c.query(`DELETE FROM nan_bi`);
  await c.query(`INSERT INTO nan_bi VALUES (1, 1.5), (2, 2.5)`);
  const [n1] = await c.execute(`SELECT v FROM nan_bi WHERE id = ?`, [NaN]);
  check("NaN point probe returns empty", n1.length === 0, String(n1.length));
  const [n2] = await c.execute(`SELECT x.v FROM nan_bi x JOIN nan_bi y ON y.id = x.id WHERE x.id = ?`, [NaN]);
  check("NaN join probe returns empty", n2.length === 0, String(n2.length));
  const [n3] = await c.execute(`SELECT v FROM nan_bi WHERE id = ?`, [1]);
  check("normal probe unaffected by NaN guard", n3.length === 1, String(n3.length));
  await c.query(`DROP TABLE nan_bi`);
  // NaN decline keeps overflow surfacing on writes
  await c.query(`CREATE TABLE IF NOT EXISTS nan_bu (id BIGINT PRIMARY KEY, v DOUBLE)`);
  await c.query(`DELETE FROM nan_bu`);
  await c.query(`INSERT INTO nan_bu VALUES (1, 1.5), (2, 2.5)`);
  let uerrno = 0;
  try {
    await c.execute(`UPDATE nan_bu SET v = 0 WHERE v = 99999999999999999999999999.5 * 99999999999999999999999999.5 AND id = ?`, [NaN]);
  } catch (e) { uerrno = e.errno || 0; }
  check("NaN write probe still surfaces overflow 1690", uerrno === 1690, "errno=" + uerrno);
  const [u2] = await c.execute(`UPDATE nan_bu SET v = 9 WHERE id = ?`, [NaN]);
  check("NaN write probe affects zero rows", u2.affectedRows === 0, String(u2.affectedRows));
  await c.query(`DROP TABLE nan_bu`);

}

// RIGHT JOIN must NOT push down (correctness guard): right join shape still correct
await c.query(`INSERT INTO child (id, parent_id, item_id, qty) VALUES (99999, 8888, 1, 1)`);
const [rr] = await c.query(`SELECT a.id aid, c.id cid FROM parent a RIGHT JOIN child c ON c.parent_id = a.id WHERE a.id = 9999 OR c.id = 99999 ORDER BY cid`);
check("RIGHT JOIN shape still enumerates unmatched right rows", rr.some((r) => r.cid === 99999 && r.aid === null), JSON.stringify(rr).slice(0, 200));

console.log(fail === 0 ? `ALL JOIN PUSHDOWN CHECKS PASSED (${pass})` : `${fail} FAILURES`);
await c.end();
srv.kill();
process.exit(fail === 0 ? 0 : 1);
