import mysql from "mysql2/promise";
import { spawn } from "child_process";
import fs from "fs";
const BIN = process.env.BLOODDB_BIN || new URL("../blooddb", import.meta.url).pathname;
const PORT = 15300 + Math.floor(Math.random() * 90);
const DIR = `/tmp/or5-${PORT}`;
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const srv = spawn(BIN, ["--data", DIR, "--port", String(PORT), "--db", "test", "--no-fsync"], {
  env: { ...process.env, BLOODDB_USER: "root", BLOODDB_PASSWORD: "pw" }, stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 900));
const c = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
let pass = 0, fail = 0;
const check = (n, ok, d) => { if (ok) { pass++; console.log("ok: " + n); } else { fail++; console.log("FAIL: " + n + " :: " + d); } };

// exactness fixture: indexed vs unindexed copies must agree
await c.query(`CREATE TABLE oi (id INT PRIMARY KEY AUTO_INCREMENT, a INT, b INT, ts DATETIME, tag VARCHAR(10), KEY(a), KEY(b), KEY(ts))`);
await c.query(`CREATE TABLE op2 (id INT PRIMARY KEY AUTO_INCREMENT, a INT, b INT, ts DATETIME, tag VARCHAR(10))`);
{
  const ba = [], bb = [];
  for (let i = 1; i <= 2000; i++) {
    const tagSql = i % 11 === 0 ? "NULL" : "'t" + (i % 5) + "'";
    const row = `(${i},${i % 100},${(i * 7) % 100},'2024-01-${String((i % 28) + 1).padStart(2, "0")} 10:00:00',${tagSql})`;
    ba.push(row); bb.push(row);
  }
  await c.query(`INSERT INTO oi VALUES ${ba.join(",")}`);
  await c.query(`INSERT INTO op2 VALUES ${bb.join(",")}`);
}
async function agree(name, sql, params = []) {
  const [ri] = await c.execute(sql.replace(/TBL/g, "oi"), params);
  const [rp] = await c.execute(sql.replace(/TBL/g, "op2"), params);
  const norm = (rows) => JSON.stringify(rows.map((r) => Object.values(r).map(String)).sort());
  check(name, norm(ri) === norm(rp), `ix ${norm(ri).slice(0, 120)} vs pl ${norm(rp).slice(0, 120)}`);
  return ri;
}
// basic OR of two ranges on same col
await agree("or same-col ranges", `SELECT id FROM TBL WHERE (a >= 10 AND a < 20) OR (a >= 30 AND a < 40)`);
// overlapping branches — dedupe required
await agree("or overlapping dedupes", `SELECT id FROM TBL WHERE (a >= 10 AND a < 30) OR (a >= 20 AND a < 40)`);
// eq or eq
await agree("or eq chains", `SELECT id FROM TBL WHERE a = 5 OR a = 55 OR a = 95`);
// mixed eq + range branches
await agree("or mixed eq range", `SELECT id FROM TBL WHERE a = 7 OR (b >= 20 AND b < 30)`);
// range on different cols with extra non-index conjunct in one branch
await agree("or branch extra conjunct", `SELECT id FROM TBL WHERE (a >= 10 AND a < 20 AND tag = 't1') OR (b >= 50 AND b < 60)`);
// nested or tree
await agree("or nested tree", `SELECT id FROM TBL WHERE ((a = 1 OR a = 2) OR (a = 3 OR (b >= 90 AND b < 95)))`);
// datetime ranges
await agree("or datetime ranges", `SELECT id FROM TBL WHERE (ts >= '2024-01-05 00:00:00' AND ts < '2024-01-08 00:00:00') OR (ts >= '2024-01-20 00:00:00' AND ts < '2024-01-25 00:00:00')`);
// branch with NULL-producing comparisons
await agree("or null col rows", `SELECT id FROM TBL WHERE tag IS NULL OR a = 3`);
// non-indexable branch fallback: full-scan branch must still yield correct results
await agree("or nonindex leaf branch", `SELECT id FROM TBL WHERE a = 5 OR (a % 3) = 0`);
// overflow safety: constant overflow in or-write raises via scan semantics
{
  let err = null;
  try {
    await c.query(`DELETE FROM oi WHERE (a = 5) OR (9223372036854775807 + 1 > 0 AND b = 5)`);
  } catch (e) { err = e; }
  check("or-write overflow raises 1690", err && err.errno === 1690, err ? `errno=${err.errno}` : "no error");
}
// tx overlay visibility
{
  const t1 = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  await t1.query("BEGIN");
  await t1.query(`INSERT INTO oi (id, a, b, ts, tag) VALUES (9001, 5, 5, '2024-01-01 00:00:00', 'zz')`);
  const [r] = await t1.query(`SELECT id FROM oi WHERE a = 5 OR a = 55`);
  const has9001 = r.some((x) => x.id === 9001);
  check("tx overlay insert visible in or scan", has9001, `missing`);
  await t1.query("ROLLBACK");
  await t1.end();
}
// RR snapshot stability
{
  const t1 = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  await t1.query("BEGIN");
  const [[r1]] = await t1.query(`SELECT COUNT(*) c FROM oi WHERE a = 5 OR a = 55`);
  const w = await mysql.createConnection({ host: "127.0.0.1", port: PORT, user: "root", password: "pw", database: "test" });
  await w.query(`INSERT INTO oi (id, a, b) VALUES (9002, 5, 5)`);
  const [[r2]] = await t1.query(`SELECT COUNT(*) c FROM oi WHERE a = 5 OR a = 55`);
  check("RR or-scan count stable", BigInt(r1.c) === BigInt(r2.c), `${r1.c} vs ${r2.c}`);
  await t1.query("COMMIT"); await t1.end(); await w.end();
}
// perf: OR of ranges on 10k rows < 20ms
await c.query(`CREATE TABLE big (id INT PRIMARY KEY AUTO_INCREMENT, a INT, b INT, ts DATETIME, KEY(a), KEY(b), KEY(ts))`);
{
  const batch = [];
  for (let i = 1; i <= 10000; i++) batch.push(`(${i},${i % 500},${(i * 13) % 500},'2024-02-${String((i % 28) + 1).padStart(2, "0")} 10:00:00')`);
  for (let i = 0; i < batch.length; i += 500) await c.query(`INSERT INTO big VALUES ${batch.slice(i, i + 500).join(",")}`);
}
{
  let best = 1e9, rows;
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    const [r] = await c.query(`SELECT id FROM big WHERE (a >= 100 AND a < 200) OR (b >= 300 AND b < 400)`);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    rows = r.length;
  }
  check("perf or-range-union < 20ms", best < 20, `${best.toFixed(1)}ms rows=${rows}`);
  console.log(`or-union timing: ${best.toFixed(1)}ms rows=${rows}`);
}
{
  let best = 1e9;
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    await c.query(`SELECT COUNT(*) c FROM big WHERE (ts >= '2024-02-05 00:00:00' AND ts < '2024-02-10 00:00:00') OR (ts >= '2024-02-15 00:00:00' AND ts < '2024-02-20 00:00:00')`);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  check("perf or-datetime-union < 20ms", best < 20, `${best.toFixed(1)}ms`);
  console.log(`or-datetime timing: ${best.toFixed(1)}ms`);
}
console.log(`${pass} passed, ${fail} failed`);
await c.end(); srv.kill();
process.exit(fail ? 1 : 0);
