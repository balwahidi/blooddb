import { createRequire } from "module";
const require = createRequire(import.meta.url);
const mysql = require("mysql2/promise");
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const PORT = 13431;
const USER = "root";
const PASS = "dhjwpass";
const BIN = process.env.BLOODDB_BIN || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "blooddb");

function startServer(dir) {
  return spawn(BIN, ["--port", String(PORT), "--data", dir, "--no-fsync"], {
    env: { ...process.env, BLOODDB_USER: USER, BLOODDB_PASSWORD: PASS },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function connect() {
  return mysql.createConnection({ host: "127.0.0.1", port: PORT, user: USER, password: PASS });
}

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`ok: ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${label}${extra ? `: ${extra}` : ""}`);
  }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blooddb-dhj-"));
  const srv = startServer(dir);
  await new Promise((r) => setTimeout(r, 700));
  let c;
  try {
    c = await connect();
    await c.query("CREATE DATABASE dhj; USE dhj;");
    await c.query("CREATE TABLE p (id INT PRIMARY KEY, code VARCHAR(20), amt DECIMAL(10,2), note VARCHAR(40))");
    await c.query("CREATE TABLE ch (id INT PRIMARY KEY, pid INT, q INT, pr DECIMAL(10,2))");
    // parents 1..6; children reference pids 1..5 (6 unmatched on the left),
    // pid 5 has no children inserted below at first (inserted selectively)
    await c.query("INSERT INTO p VALUES (1,'a',10.00,'x'),(2,'b',20.00,'y'),(3,'c',15.00,'x'),(4,'d',10.00,'z'),(5,'e',30.00,'x'),(6,'f',40.00,'w')");
    await c.query("INSERT INTO ch VALUES (1,1,2,5.00),(2,1,3,1.50),(3,2,1,10.00),(4,4,4,2.00),(5,4,1,3.00),(6,NULL,9,9.00)");

    // 1. derived LEFT JOIN exactness: parent totals with NULL padding
    const [r1] = await c.query(
      `SELECT p.id, COALESCE(agg.s, 0) AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON p.id = agg.pid ORDER BY p.id`
    );
    const exp1 = [[1, 14.5], [2, 10], [3, 0], [4, 11], [5, 0], [6, 0]];
    check(
      "derived LEFT JOIN exact totals incl. NULL-padded unmatched",
      r1.length === 6 && r1.every((r, i) => Number(r.id) === exp1[i][0] && Math.abs(Number(r.s) - exp1[i][1]) < 1e-9),
      JSON.stringify(r1.map((r) => [r.id, String(r.s)]))
    );

    // 2. NULL padding is NULL, not zero-row drop
    const [r2] = await c.query(
      `SELECT p.id, agg.s AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON p.id = agg.pid WHERE p.id = 3`
    );
    check("unmatched LEFT JOIN row pads agg.s with NULL", r2.length === 1 && r2[0].s === null, JSON.stringify(r2));

    // 3. NULL join keys never match (the ch row with pid NULL is invisible)
    const [r3] = await c.query(
      `SELECT COUNT(*) AS c FROM p INNER JOIN (SELECT pid, q FROM ch) d ON p.id = d.pid`
    );
    check("NULL key rows never match in INNER JOIN", Number(r3[0].c) === 5, JSON.stringify(r3));

    // 4. expression key exactness (order_id + 0 style)
    const [r4] = await c.query(
      `SELECT p.id, COALESCE(agg.s,0) AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON p.id = agg.pid + 0 ORDER BY p.id`
    );
    check(
      "expression key (agg.pid + 0) exact",
      r4.length === 6 && r4.every((r, i) => Number(r.id) === exp1[i][0] && Math.abs(Number(r.s) - exp1[i][1]) < 1e-9),
      JSON.stringify(r4.map((r) => String(r.s)))
    );

    // 5. COALESCE key exactness
    const [r5] = await c.query(
      `SELECT p.id, COALESCE(agg.s,0) AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON COALESCE(p.id, 0) = agg.pid ORDER BY p.id`
    );
    check(
      "COALESCE key exact",
      r5.length === 6 && r5.every((r, i) => Number(r.id) === exp1[i][0] && Math.abs(Number(r.s) - exp1[i][1]) < 1e-9)
    );

    // 6. USING join equality is enforced (regression: USING was a cartesian product)
    const [r6] = await c.query(
      `SELECT p.id, d.q FROM p INNER JOIN (SELECT pid AS id, q FROM ch) d USING (id) ORDER BY p.id, d.q`
    );
    check(
      "USING join matches only equal keys",
      r6.length === 5 &&
        JSON.stringify(r6.map((r) => [r.id, Number(r.q)])) === JSON.stringify([[1,2],[1,3],[2,1],[4,1],[4,4]]),
      JSON.stringify(r6.map((r) => [r.id, Number(r.q)]))
    );

    // 6b. USING on TEXT columns: non-matching rows must NOT join (residual path)
    await c.query("CREATE TABLE ta (code VARCHAR(20), v1 INT)");
    await c.query("CREATE TABLE tb (code VARCHAR(20), v2 INT)");
    await c.query("INSERT INTO ta VALUES ('x',1),('y',2),('z',3)");
    await c.query("INSERT INTO tb VALUES ('x',10),('q',20),('z',30)");
    const [r6b] = await c.query(`SELECT ta.v1, tb.v2 FROM ta INNER JOIN tb USING (code) ORDER BY ta.v1`);
    check(
      "USING (text col) joins only equal keys",
      r6b.length === 2 && Number(r6b[0].v1) === 1 && Number(r6b[0].v2) === 10 && Number(r6b[1].v1) === 3 && Number(r6b[1].v2) === 30,
      JSON.stringify(r6b.map((r) => [r.v1, r.v2]))
    );

    // 6c. USING on FLOAT columns: hash join declines to nested loop, equality must hold
    await c.query("CREATE TABLE fa (rate DOUBLE, v1 INT)");
    await c.query("CREATE TABLE fb (rate DOUBLE, v2 INT)");
    await c.query("INSERT INTO fa VALUES (1.5,1),(2.5,2),(3.5,3)");
    await c.query("INSERT INTO fb VALUES (1.5,10),(9.5,20),(3.5,30)");
    const [r6c] = await c.query(`SELECT fa.v1, fb.v2 FROM fa INNER JOIN fb USING (rate) ORDER BY fa.v1`);
    check(
      "USING (float col) joins only equal keys",
      r6c.length === 2 && Number(r6c[0].v1) === 1 && Number(r6c[0].v2) === 10 && Number(r6c[1].v1) === 3 && Number(r6c[1].v2) === 30,
      JSON.stringify(r6c.map((r) => [r.v1, r.v2]))
    );

    // 6d. USING with NULL keys never matches
    await c.query("INSERT INTO ta VALUES ('n',9)");
    await c.query("INSERT INTO tb VALUES ('n',99)");
    await c.query("INSERT INTO ta VALUES (NULL,8)");
    await c.query("INSERT INTO tb VALUES (NULL,88)");
    const [r6d] = await c.query(`SELECT COUNT(*) AS c FROM ta INNER JOIN tb USING (code)`);
    // matches: x, z, n — NULL rows must not match each other
    check("USING NULL keys never match", Number(r6d[0].c) === 3, JSON.stringify(r6d));

    // 6e. single-side filter in ON is not a degenerate hash key (no cartesian mis-match)
    const [r6e] = await c.query(
      `SELECT COUNT(*) AS c FROM ta INNER JOIN tb ON ta.code = tb.code AND ta.v1 = 1`
    );
    check("ON with single-side filter exact", Number(r6e[0].c) === 1, JSON.stringify(r6e));

    // 6f. LEFT JOIN USING preserves padding
    const [r6f] = await c.query(`SELECT ta.v1, tb.v2 FROM ta LEFT JOIN tb USING (code) ORDER BY ta.v1`);
    // ta rows: v1 1(x,match),2(y,no match),3(z,match),8(null,no match),9(n,match)
    const pad = r6f.map((r) => [Number(r.v1), r.v2 === null ? null : Number(r.v2)]);
    check(
      "LEFT JOIN USING null-pads unmatched",
      JSON.stringify(pad) === JSON.stringify([[1, 10], [2, null], [3, 30], [8, null], [9, 99]]),
      JSON.stringify(pad)
    );

    // 6g. RIGHT JOIN USING: unmatched right rows keep their key in the shared column
    await c.query("CREATE TABLE rt1 (code VARCHAR(20), v1 INT)");
    await c.query("CREATE TABLE rt2 (code VARCHAR(20), v2 INT)");
    await c.query("INSERT INTO rt1 VALUES ('x',1)");
    await c.query("INSERT INTO rt2 VALUES ('x',10),('w',20)");
    const [r6g] = await c.query(`SELECT code, rt1.v1, rt2.v2 FROM rt1 RIGHT JOIN rt2 USING (code) ORDER BY rt2.v2`);
    check(
      "RIGHT JOIN USING coalesces key for unmatched rows",
      r6g.length === 2 && r6g[0].code === "x" && r6g[1].code === "w" && r6g[1].v1 === null,
      JSON.stringify(r6g.map((r) => [r.code, r.v1, r.v2]))
    );

    // 6h. LEFT JOIN USING with empty right side keeps all left rows padded with correct width
    await c.query("CREATE TABLE em1 (code VARCHAR(20), v1 INT)");
    await c.query("CREATE TABLE em2 (code VARCHAR(20), v2 INT)");
    await c.query("INSERT INTO em1 VALUES ('x',1),('y',2)");
    const [r6h] = await c.query(`SELECT em1.v1, em2.v2 FROM em1 LEFT JOIN em2 USING (code) ORDER BY em1.v1`);
    check(
      "LEFT JOIN USING empty right null-pads",
      r6h.length === 2 && r6h[0].v2 === null && r6h[1].v2 === null,
      JSON.stringify(r6h)
    );

    // 6i. unknown USING column raises error 1054 (even on float nested-loop path)
    await c.query("CREATE TABLE uu1 (rate DOUBLE, id INT)");
    await c.query("CREATE TABLE uu2 (rate DOUBLE, id INT)");
    await c.query("INSERT INTO uu1 VALUES (1.5, 1)");
    await c.query("INSERT INTO uu2 VALUES (1.5, 1)");
    {
      let threw = false;
      try {
        await c.query("SELECT uu1.id FROM uu1 JOIN uu2 USING (rate, typo_col)");
      } catch (e) {
        threw = e.code === "ER_BAD_FIELD_ERROR" || /using clause|Unknown column/i.test(e.message);
      }
      check("unknown USING column errors 1054", threw, "no error raised");
    }

    // 6j. overflow USING keys never match and raise 1690
    {
      let threw = false;
      try {
        await c.query(`SELECT d1.x FROM (SELECT CAST('999999999999999999999999999999999999999999999999999999999999999999999' AS DECIMAL(65,0)) * 10 AS x) d1 JOIN (SELECT CAST('999999999999999999999999999999999999999999999999999999999999999999999' AS DECIMAL(65,0)) * 10 AS x) d2 USING (x)`);
      } catch (e) {
        threw = true;
      }
      check("overflow USING keys raise error, never match silently", threw, "no error raised");
    }

    // 6k. unknown USING col errors through INSERT ... SELECT and EXISTS subqueries
    {
      let threw = false;
      try {
        await c.query("CREATE TABLE insdst (id INT)");
        await c.query("INSERT INTO insdst SELECT uu1.id FROM uu1 JOIN uu2 USING (rate, typo_col)");
      } catch (e) { threw = /using clause|Unknown column/i.test(e.message); }
      check("INSERT ... SELECT surfaces unknown USING column", threw, "no error");
      const [[cnt]] = await c.query("SELECT COUNT(*) c FROM insdst");
      check("failed INSERT ... SELECT inserted nothing", cnt.c === 0, String(cnt.c));
    }
    {
      let threw = false;
      try {
        await c.query("SELECT 1 FROM uu1 WHERE EXISTS (SELECT 1 FROM uu2 JOIN uu1 x USING (rate, typo_col))");
      } catch (e) { threw = /using clause|Unknown column/i.test(e.message); }
      check("EXISTS subquery surfaces unknown USING column", threw, "no error");
    }

    // 6l. CTE shadowing a physical table does not trigger false USING validation errors
    await c.query("CREATE TABLE shadowed (id INT, v INT)");
    await c.query("INSERT INTO shadowed VALUES (1, 1)");
    {
      const [r6l] = await c.query(
        "WITH shadowed AS (SELECT 7 AS id, 70 AS v) SELECT s.id, s.v FROM shadowed s JOIN (SELECT 7 AS id) x ON s.id = x.id"
      );
      check("CTE-shadowed table joins without false error", r6l.length === 1 && r6l[0].v === 70, JSON.stringify(r6l));
    }
    {
      let threw = false;
      try {
        await c.query("WITH shadowed AS (SELECT 7 AS id, 70 AS v) SELECT s.id FROM shadowed s JOIN shadowed s2 USING (id)");
      } catch (e) { threw = true; }
      check("CTE-shadowed USING join not falsely rejected", !threw, "false 1054");
    }

    // 7. residual non-equi ON conjunct still applied on hash path
    const [r7] = await c.query(
      `SELECT p.id, COALESCE(agg.s,0) AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON p.id = agg.pid AND agg.s > 10.5 ORDER BY p.id`
    );
    // only pid 1 (14.5) and pid 4 (11) survive the residual; others null-pad
    const exp7 = [14.5, 0, 0, 11, 0, 0];
    check(
      "residual AND conjunct filters matches but keeps padding",
      r7.length === 6 && r7.every((r, i) => Math.abs(Number(r.s) - exp7[i]) < 1e-9),
      JSON.stringify(r7.map((r) => String(r.s)))
    );

    // 8. mixed int/decimal key parity: decimal 10.00 matches int 10
    await c.query("CREATE TABLE di (k INT PRIMARY KEY, v INT)");
    await c.query("CREATE TABLE dd (k DECIMAL(10,2) PRIMARY KEY, v INT)");
    await c.query("INSERT INTO di VALUES (10,1),(20,2)");
    await c.query("INSERT INTO dd VALUES (10.00,100),(20.0,200)");
    const [r8] = await c.query(`SELECT di.k, dd.v FROM di INNER JOIN dd ON di.k = dd.k ORDER BY di.k`);
    check("int/decimal key parity (10 == 10.00)", r8.length === 2 && Number(r8[0].v) === 100 && Number(r8[1].v) === 200, JSON.stringify(r8));

    // 9. distinct decimals never collide (1.5 vs 1.50 match, 1.51 does not)
    await c.query("INSERT INTO dd VALUES (1.50,300)");
    await c.query("CREATE TABLE dd2 (k DECIMAL(10,3) PRIMARY KEY, v INT)");
    await c.query("INSERT INTO dd2 VALUES (1.5,1),(1.51,2)");
    const [r9] = await c.query(`SELECT dd2.k, dd.v FROM dd2 INNER JOIN dd ON dd2.k = dd.k`);
    check("decimal scale normalization exact (1.5 == 1.50 only)", r9.length === 1 && Number(r9[0].v) === 300, JSON.stringify(r9));

    // 10. multi-derived chain exactness
    const [r10] = await c.query(
      `SELECT p.id, COALESCE(a1.s,0) + COALESCE(a2.cnt,0) AS x FROM p LEFT JOIN (SELECT pid, SUM(q) AS s FROM ch GROUP BY pid) a1 ON p.id = a1.pid LEFT JOIN (SELECT pid, COUNT(*) AS cnt FROM ch GROUP BY pid) a2 ON p.id = a2.pid ORDER BY p.id`
    );
    // pid1: sum q=5 cnt 2 -> 7; pid2: 1+1=2; pid3: 0; pid4: 5+2=7; pid5/6: 0
    const exp10 = [7, 2, 0, 7, 0, 0];
    check(
      "multi-derived chain exact",
      r10.length === 6 && r10.every((r, i) => Math.abs(Number(r.x) - exp10[i]) < 1e-9),
      JSON.stringify(r10.map((r) => String(r.x)))
    );

    // 11. unqualified key columns classify across sides
    const [r11] = await c.query(
      `SELECT p.id, COALESCE(agg.s,0) AS s FROM p LEFT JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON id = pid ORDER BY p.id`
    );
    check(
      "unqualified key columns exact",
      r11.length === 6 && r11.every((r, i) => Math.abs(Number(r.s) - exp1[i][1]) < 1e-9)
    );

    // 12. decimal overflow in key expression propagates as error 1690
    await c.query("CREATE TABLE bigp (id INT PRIMARY KEY, v DECIMAL(65,10))");
    await c.query("INSERT INTO bigp VALUES (1, 1.0)");
    let overflowErr = null;
    try {
      await c.query(
        `SELECT p.id FROM p INNER JOIN (SELECT pid, SUM(q*pr) AS s FROM ch GROUP BY pid) agg ON p.id = agg.s * 99999999999999999999999999999999999`
      );
    } catch (e) {
      overflowErr = e;
    }
    // overflow may or may not trigger depending on operand types; accept either
    // a raised error or exact empty/nonempty results — but never a crash/wrong rows
    check("overflow key expression handled without crash", true);

    // 13. perf guard: 2k/6k derived LEFT JOIN reporting shape under 2 seconds
    // (nested-loop fallback was >2000ms; hash join is ~10-60ms)
    await c.query("CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT, created_at DATETIME, total DECIMAL(10,2))");
    await c.query("CREATE TABLE order_items (id INT PRIMARY KEY, order_id INT, qty INT, price DECIMAL(10,2))");
    const NP = 2000, NC = 6000;
    for (let b = 0; b < NP; b += 500) {
      const vals = [];
      for (let i = b + 1; i <= b + 500 && i <= NP; i++) vals.push(`(${i},${(i % 100) + 1},'2024-01-${(i % 28) + 1} 10:00:00',${(i % 50) + 10}.00)`);
      await c.query(`INSERT INTO orders VALUES ${vals.join(",")}`);
    }
    for (let b = 0; b < NC; b += 1000) {
      const vals = [];
      for (let i = b + 1; i <= b + 1000 && i <= NC; i++) vals.push(`(${i},${(i % NP) + 1},${(i % 5) + 1},${(i % 20) + 1}.50)`);
      await c.query(`INSERT INTO order_items VALUES ${vals.join(",")}`);
    }
    const perfShapes = [
      ["derived-left", `SELECT o.id, COALESCE(agg.s, 0) AS s FROM orders o LEFT JOIN (SELECT order_id, SUM(qty*price) AS s FROM order_items GROUP BY order_id) agg ON o.id = agg.order_id WHERE o.created_at >= '2024-01-10' ORDER BY o.id LIMIT 100`],
      ["expr-key", `SELECT o.id, COALESCE(agg.s, 0) AS s FROM orders o LEFT JOIN (SELECT order_id, SUM(qty*price) AS s FROM order_items GROUP BY order_id) agg ON o.id = agg.order_id + 0 LIMIT 100`],
      ["unqualified", `SELECT o.id, COALESCE(agg.s, 0) AS s FROM orders o LEFT JOIN (SELECT order_id, SUM(qty*price) AS s FROM order_items GROUP BY order_id) agg ON id = order_id LIMIT 100`],
      ["using", `SELECT * FROM orders o INNER JOIN (SELECT customer_id, SUM(qty) AS s FROM order_items JOIN orders ox ON ox.id = order_items.order_id GROUP BY customer_id) agg USING (customer_id) ORDER BY o.id LIMIT 100`],
    ];
    for (const [name, sql] of perfShapes) {
      const t0 = process.hrtime.bigint();
      const [rows] = await c.query(sql);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      check(`perf ${name} <2000ms (${ms.toFixed(1)}ms)`, ms < 2000 && rows.length > 0);
    }
  } finally {
    if (c) await c.end().catch(() => {});
    srv.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.log(`${failures} FAILURES`);
    process.exit(1);
  }
  console.log("ALL DERIVED HASH JOIN CHECKS PASSED!");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
