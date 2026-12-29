import { createRequire } from "module";
const require = createRequire(import.meta.url);
const mysql = require("mysql2/promise");
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const PORT = 13419;
const USER = "root";
const PASS = "rridxpass";
const BIN = process.env.BLOODDB_BIN || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "blooddb");

function startServer(dir) {
  return spawn(BIN, ["--port", String(PORT), "--data", dir], {
    env: { ...process.env, BLOODDB_USER: USER, BLOODDB_PASSWORD: PASS },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function connect() {
  return mysql.createConnection({ host: "127.0.0.1", port: PORT, user: USER, password: PASS });
}

function assertEq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blooddb-rridx-"));
  const srv = startServer(dir);
  await new Promise((r) => setTimeout(r, 700));
  let cA, cB;
  let failures = 0;
  const check = async (label, fn) => {
    try {
      await fn();
      console.log(`ok: ${label}`);
    } catch (e) {
      failures += 1;
      console.log(`FAIL: ${label}: ${e.message}`);
    }
  };
  try {
    cA = await connect();
    cB = await connect();
    await cA.query("CREATE DATABASE rridx; USE rridx;");
    await cB.query("USE rridx");
    await cA.query("CREATE TABLE items (id INT PRIMARY KEY, sku VARCHAR(40), qty INT, UNIQUE KEY uq_sku (sku), KEY k_qty (qty))");
    await cA.query("INSERT INTO items VALUES (1, 'a1', 10), (2, 'b2', 20), (3, 'c3', 30)");

    // Snapshot isolation via secondary unique-index probe
    await check("unique-index probe sees snapshot value after concurrent committed update", async () => {
      await cA.query("BEGIN");
      const [[r0]] = await cA.query("SELECT qty FROM items WHERE sku = 'a1'");
      assertEq(Number(r0.qty), 10, "pre-change qty");
      await cB.query("UPDATE items SET qty = 99 WHERE sku = 'a1'");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE sku = 'a1'");
      assertEq(Number(r1.qty), 10, "snapshot qty via unique index");
      const [[r2]] = await cA.query("SELECT qty FROM items WHERE id = 1");
      assertEq(Number(r2.qty), 10, "snapshot qty via pk");
      await cA.query("COMMIT");
    });

    // Rows inserted after the snapshot must stay invisible through the index probe
    await check("unique-index probe does not see rows inserted after snapshot", async () => {
      await cA.query("BEGIN");
      const [pre] = await cA.query("SELECT COUNT(*) AS c FROM items");
      assertEq(Number(pre[0].c), 3, "pre count");
      await cB.query("INSERT INTO items VALUES (4, 'd4', 40)");
      const [rows] = await cA.query("SELECT id FROM items WHERE sku = 'd4'");
      assertEq(rows.length, 0, "post-snapshot insert invisible via unique index");
      const [rows2] = await cA.query("SELECT id FROM items WHERE id = 4");
      assertEq(rows2.length, 0, "post-snapshot insert invisible via pk");
      await cA.query("COMMIT");
    });

    // Rows deleted after the snapshot must stay visible
    await check("index probe still sees rows deleted after snapshot", async () => {
      await cA.query("BEGIN");
      const [[r0]] = await cA.query("SELECT qty FROM items WHERE sku = 'b2'");
      assertEq(Number(r0.qty), 20, "pre-delete qty");
      await cB.query("DELETE FROM items WHERE sku = 'b2'");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE sku = 'b2'");
      assertEq(Number(r1.qty), 20, "snapshot sees pre-delete row");
      await cA.query("COMMIT");
      const [chk] = await cA.query("SELECT id FROM items WHERE sku = 'b2'");
      assertEq(chk.length, 0, "delete is real after snapshot tx ends");
    });

    // Own writes visible through the pinned snapshot + overlay
    await check("own uncommitted writes visible through index probe", async () => {
      await cA.query("BEGIN");
      await cA.query("INSERT INTO items VALUES (5, 'e5', 50)");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE sku = 'e5'");
      assertEq(Number(r1.qty), 50, "own insert via unique index");
      await cA.query("UPDATE items SET qty = 55 WHERE sku = 'e5'");
      const [[r2]] = await cA.query("SELECT qty FROM items WHERE sku = 'e5'");
      assertEq(Number(r2.qty), 55, "own update via unique index");
      const [r3] = await cA.query("SELECT qty FROM items WHERE sku = 'd4'");
      assertEq(r3.length, 1, "concurrent committed insert visible in fresh tx");
      await cA.query("COMMIT");
    });

    // Locking reads must observe the latest committed row, not the snapshot
    await check("FOR UPDATE reads latest committed row", async () => {
      await cA.query("BEGIN");
      const [[r0]] = await cA.query("SELECT qty FROM items WHERE id = 3");
      assertEq(Number(r0.qty), 30, "consistent read first");
      await cB.query("UPDATE items SET qty = 77 WHERE id = 3");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE id = 3 FOR UPDATE");
      assertEq(Number(r1.qty), 77, "locking read sees latest");
      const [[r2]] = await cA.query("SELECT qty FROM items WHERE id = 3");
      assertEq(Number(r2.qty), 30, "consistent read still pinned");
      await cA.query("COMMIT");
    });

    // TRUNCATE after the snapshot must not hide pre-truncate rows in the pinned tx
    await check("TRUNCATE after snapshot leaves pinned rows visible", async () => {
      await cA.query("BEGIN");
      const [[r0]] = await cA.query("SELECT qty FROM items WHERE sku = 'a1'");
      const beforeQty = Number(r0.qty);
      await cB.query("TRUNCATE TABLE items");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE sku = 'a1'");
      assertEq(Number(r1.qty), beforeQty, "pinned row survives concurrent TRUNCATE");
      const [cntPre] = await cA.query("SELECT COUNT(*) AS c FROM items");
      await cB.query("INSERT INTO items VALUES (9, 'z9', 90)");
      const [cnt] = await cA.query("SELECT COUNT(*) AS c FROM items");
      assertEq(Number(cnt[0].c), Number(cntPre[0].c), "pinned count stable across TRUNCATE+insert");
      await cB.query("DELETE FROM items WHERE id = 9");
      await cA.query("COMMIT");
      const [post] = await cA.query("SELECT COUNT(*) AS c FROM items");
      assertEq(Number(post[0].c), 0, "truncate real after tx ends");
      await cB.query("INSERT INTO items VALUES (1, 'a1', 10), (2, 'b2', 20), (3, 'c3', 30)");
    });

    // ALTER TABLE after the snapshot must not corrupt pinned reads
    await check("ALTER TABLE after snapshot leaves pinned reads intact", async () => {
      await cA.query("BEGIN");
      const [[r0]] = await cA.query("SELECT qty FROM items WHERE sku = 'b2'");
      const preAlterQty = Number(r0.qty);
      await cB.query("ALTER TABLE items ADD INDEX ix_q2 (qty)");
      const [[r1]] = await cA.query("SELECT qty FROM items WHERE sku = 'b2'");
      assertEq(Number(r1.qty), preAlterQty, "pinned row survives concurrent ALTER");
      await cA.query("COMMIT");
    });

    // Perf regression guard: in-tx indexed selects over a 1000-row table must not
    // clone-scan the table per statement (the pre-fix path was >300us/statement).
    await check("in-tx indexed point selects stay fast on 1000-row table", async () => {
      await cA.query("CREATE TABLE bigt (id INT PRIMARY KEY, v INT)");
      const vals = [];
      for (let i = 1; i <= 1000; i++) vals.push(`(${i},${i})`);
      await cA.query(`INSERT INTO bigt VALUES ${vals.join(",")}`);
      await cA.query("BEGIN");
      const t0 = process.hrtime.bigint();
      for (let i = 1; i <= 100; i++) {
        const [[r]] = await cA.query("SELECT v FROM bigt WHERE id = ?", [((i * 7) % 1000) + 1]);
        assertEq(Number(r.v), ((i * 7) % 1000) + 1, "probe value");
      }
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      await cA.query("COMMIT");
      if (ms > 2000) throw new Error(`100 in-tx point selects took ${ms.toFixed(1)}ms (>2s)`);
      console.log(`  (100 in-tx point selects: ${ms.toFixed(1)}ms)`);
    });
  } finally {
    if (cA) await cA.end().catch(() => {});
    if (cB) await cB.end().catch(() => {});
    srv.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.log(`${failures} FAILURES`);
    process.exit(1);
  }
  console.log("ALL RR INDEXED SCAN CHECKS PASSED!");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
