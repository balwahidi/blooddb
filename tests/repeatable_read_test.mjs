import { createRequire } from "module";
const require = createRequire(import.meta.url);
const mysql = require("mysql2/promise");
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const PORT = 13411;
const USER = "root";
const PASS = "rrtestpass";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blooddb-rr-e2e-"));
  let srv = startServer(dir);
  await new Promise((r) => setTimeout(r, 700));
  let cA, cB;
  try {
    cA = await connect();
    cB = await connect();

    await cA.query("CREATE DATABASE rrdb; USE rrdb;");
    await cB.query("USE rrdb");
    await cA.query("CREATE TABLE accts (id INT PRIMARY KEY, bal INT)");
    await cA.query("CREATE TABLE ledger (id INT PRIMARY KEY, amt INT)");
    await cA.query("INSERT INTO accts VALUES (1, 100), (2, 100)");
    await cA.query("INSERT INTO ledger VALUES (1, 0)");

    // 1. Multi-table snapshot consistency across two clients
    await cA.query("BEGIN");
    const [[aSum1]] = await cA.query("SELECT SUM(bal) AS s FROM accts");
    assertEq(Number(aSum1.s), 200, "A initial accts sum");

    // B commits transfer across accts + ledger
    await cB.query("BEGIN");
    await cB.query("UPDATE accts SET bal = 40 WHERE id = 1");
    await cB.query("UPDATE accts SET bal = 160 WHERE id = 2");
    await cB.query("INSERT INTO ledger VALUES (2, 60)");
    await cB.query("COMMIT");

    // A must still see acct 1 = 100 AND ledger count = 1 (no cross-table skew!)
    const [[aAcct1]] = await cA.query("SELECT bal FROM accts WHERE id = 1");
    const [[aLed1]] = await cA.query("SELECT COUNT(*) AS c FROM ledger");
    assertEq(Number(aAcct1.bal), 100, "A repeatable acct 1");
    assertEq(Number(aLed1.c), 1, "A repeatable ledger count");
    console.log("[1/6] Multi-table snapshot consistency passed");

    // 2. Own writes + savepoints on top of pinned snapshot
    await cA.query("INSERT INTO ledger VALUES (3, 77)");
    await cA.query("SAVEPOINT sp1");
    await cA.query("INSERT INTO ledger VALUES (4, 88)");
    const [[aSp1]] = await cA.query("SELECT COUNT(*) AS c FROM ledger");
    assertEq(Number(aSp1.c), 3, "A sees own inserts before rollback to sp1");
    await cA.query("ROLLBACK TO sp1");
    const [[aSp2]] = await cA.query("SELECT COUNT(*) AS c FROM ledger");
    assertEq(Number(aSp2.c), 2, "A sees rollback to sp1");
    await cA.query("COMMIT");
    const [[bLedAfter]] = await cB.query("SELECT COUNT(*) AS c FROM ledger");
    assertEq(Number(bLedAfter.c), 3, "B sees A committed id=3 (1,2,3)");
    console.log("[2/6] Own writes + savepoints passed");

    // 3. Locking read (FOR UPDATE) waits for uncommitted writer and rechecks current state
    await cA.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    const [[aSnapBefore]] = await cA.query("SELECT bal FROM accts WHERE id = 1");
    assertEq(Number(aSnapBefore.bal), 40, "A snapshot bal=40");

    await cB.query("BEGIN");
    await cB.query("UPDATE accts SET bal = 777 WHERE id = 1");

    // Start A's FOR UPDATE concurrently; release B after 120ms so A must wait & recheck!
    const tStart = Date.now();
    const fuPromise = cA.query("SELECT bal FROM accts WHERE id = 1 FOR UPDATE");
    await new Promise((r) => setTimeout(r, 120));
    await cB.query("COMMIT");
    const [[fuRow]] = await fuPromise;
    const waitedMs = Date.now() - tStart;
    assertEq(Number(fuRow.bal), 777, "A FOR UPDATE rechecks current committed bal=777");
    if (waitedMs < 80) throw new Error("FOR UPDATE did not wait for B commit: " + waitedMs + "ms");

    // Non-locking SELECT inside A STILL sees pinned snapshot (40)!
    const [[aStillSnap]] = await cA.query("SELECT bal FROM accts WHERE id = 1");
    assertEq(Number(aStillSnap.bal), 40, "A plain SELECT still sees pinned snapshot 40");
    await cA.query("ROLLBACK");
    console.log(`[3/6] Locking read current-state wait/recheck passed (waited=${waitedMs}ms)`);

    // 4. Concurrent DDL (ALTER + TRUNCATE + DROP) does not corrupt active RR snapshot
    await cA.query("CREATE TABLE ddl_t (id INT PRIMARY KEY, v INT)");
    await cA.query("INSERT INTO ddl_t VALUES (1, 11), (2, 22)");
    await cA.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    await cB.query("ALTER TABLE ddl_t ADD COLUMN extra TEXT");
    await cB.query("TRUNCATE TABLE ddl_t");
    await cB.query("DROP TABLE ddl_t");
    const [[ddlSnap]] = await cA.query("SELECT COUNT(*) AS c, SUM(v) AS s FROM ddl_t");
    assertEq(Number(ddlSnap.c), 2, "A snapshot survives concurrent ALTER+TRUNCATE+DROP");
    assertEq(Number(ddlSnap.s), 33, "A snapshot sum survives concurrent DDL");
    await cA.query("ROLLBACK");
    console.log("[4/6] Concurrent DDL isolation passed");

    // 5. Abrupt client disconnect cleans up open RR transaction pins cleanly
    const cTemp = await connect();
    await cTemp.query("USE rrdb");
    await cTemp.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    await cB.query("UPDATE accts SET bal = 888 WHERE id = 1");
    cTemp.destroy(); // abrupt TCP close without COMMIT/ROLLBACK
    await new Promise((r) => setTimeout(r, 200));
    // Subsequent writes and TRUNCATE/DDL proceed cleanly with zero leaked lock/pin
    await cB.query("UPDATE accts SET bal = 900 WHERE id = 1");
    const [[bBal]] = await cB.query("SELECT bal FROM accts WHERE id = 1");
    assertEq(Number(bBal.bal), 900, "B writes cleanly after idle RR client disconnect");
    console.log("[5/6] Disconnected client RR pin cleanup passed");

    // 6. SIGKILL crash recovery parity
    const [preAccts] = await cB.query("SELECT id, bal FROM accts ORDER BY id");
    const [preLed] = await cB.query("SELECT id, amt FROM ledger ORDER BY id");
    await cA.end(); cA = null;
    await cB.end(); cB = null;
    srv.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 400));

    srv = startServer(dir);
    await new Promise((r) => setTimeout(r, 700));
    cA = await connect();
    await cA.query("USE rrdb");
    const [postAccts] = await cA.query("SELECT id, bal FROM accts ORDER BY id");
    const [postLed] = await cA.query("SELECT id, amt FROM ledger ORDER BY id");
    assertEq(JSON.stringify(postAccts), JSON.stringify(preAccts), "SIGKILL accts parity");
    assertEq(JSON.stringify(postLed), JSON.stringify(preLed), "SIGKILL ledger parity");
    console.log("[6/9] SIGKILL crash recovery parity passed");

    // 7. SET autocommit=0 implicit RR snapshot + READ COMMITTED + unsupported level rejection
    cB = await connect();
    await cB.query("USE rrdb");
    await cA.query("CREATE TABLE iso_t (id INT PRIMARY KEY, n INT)");
    await cA.query("INSERT INTO iso_t VALUES (1, 1)");
    await cA.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await cA.query("SET autocommit = 0");
    const [[iso1]] = await cA.query("SELECT n FROM iso_t WHERE id = 1");
    assertEq(Number(iso1.n), 1, "autocommit=0 first SELECT sees 1");
    await cB.query("UPDATE iso_t SET n = 2 WHERE id = 1");
    const [[iso2]] = await cA.query("SELECT n FROM iso_t WHERE id = 1");
    assertEq(Number(iso2.n), 1, "autocommit=0 second SELECT still sees 1 (RR)");
    await cA.query("ROLLBACK");
    await cA.query("SET autocommit = 1");

    let rejErr = null;
    try { await cA.query("SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE"); } catch (e) { rejErr = e; }
    if (!rejErr || rejErr.errno !== 1235) throw new Error("Expected 1235 for SERIALIZABLE, got " + rejErr);

    await cA.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await cA.query("BEGIN");
    const [[rc1]] = await cA.query("SELECT n FROM iso_t WHERE id = 1");
    assertEq(Number(rc1.n), 2, "READ COMMITTED first SELECT sees 2");
    await cB.query("UPDATE iso_t SET n = 3 WHERE id = 1");
    const [[rc2]] = await cA.query("SELECT n FROM iso_t WHERE id = 1");
    assertEq(Number(rc2.n), 3, "READ COMMITTED second SELECT sees 3");
    await cA.query("ROLLBACK");
    await cA.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    console.log("[7/9] autocommit=0 implicit RR, READ COMMITTED, and unsupported level 1235 passed");

    // 8. Slot reuse under RR: B deletes id=1 & inserts id=2 into freed slot; A updates id=2 -> sees BOTH id=1 & id=2
    await cA.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    await cB.query("DELETE FROM iso_t WHERE id = 1");
    await cB.query("INSERT INTO iso_t VALUES (2, 20)");
    await cA.query("UPDATE iso_t SET n = 200 WHERE id = 2");
    const [srRows] = await cA.query("SELECT id, n FROM iso_t ORDER BY id");
    assertEq(JSON.stringify(srRows.map((r) => [Number(r.id), Number(r.n)])), "[[1,3],[2,200]]", "RR slot reuse preserves snapshot id=1 + own updated id=2");
    await cA.query("ROLLBACK");
    console.log("[8/9] RR slot-reuse row_gen isolation passed");

    // 9. Table drop/recreate identity isolation
    await cA.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    await cB.query("DROP TABLE iso_t");
    await cB.query("CREATE TABLE iso_t (id INT PRIMARY KEY, n INT)");
    await cB.query("INSERT INTO iso_t VALUES (9, 99)");
    await cA.query("UPDATE iso_t SET n = 999 WHERE id = 9");
    const [drRows] = await cA.query("SELECT id, n FROM iso_t ORDER BY id");
    assertEq(JSON.stringify(drRows.map((r) => [Number(r.id), Number(r.n)])), "[[2,20]]", "RR drop/recreate table_id isolation");
    await cA.query("ROLLBACK");
    console.log("[9/10] RR table drop/recreate identity isolation passed");

    // 10. SELECT *, aliases, joins + own UPDATE/INSERT + ROLLBACK after concurrent ALTER TABLE ADD COLUMN
    await cA.query("CREATE TABLE alt_t (id INT PRIMARY KEY, n INT)");
    await cA.query("INSERT INTO alt_t VALUES (1, 0)");
    await cA.query("BEGIN");
    const [preAlt] = await cA.query("SELECT * FROM alt_t");
    assertEq(preAlt.length, 1, "pre-ALTER SELECT * row count");
    await cB.query("ALTER TABLE alt_t ADD COLUMN m INT");
    await cA.query("UPDATE alt_t SET n = 9 WHERE id = 1");
    await cA.query("INSERT INTO alt_t (id, n, m) VALUES (2, 10, 99)");
    const [starRows] = await cA.query("SELECT * FROM alt_t ORDER BY id");
    assertEq(JSON.stringify(starRows), JSON.stringify([{ id: 1, n: 9 }, { id: 2, n: 10 }]), "post-ALTER SELECT * aligns to snapshot schema");
    const [aliasRows] = await cA.query("SELECT a.* FROM alt_t a JOIN alt_t b ON a.id = b.id ORDER BY a.id");
    assertEq(JSON.stringify(aliasRows), JSON.stringify([{ id: 1, n: 9 }, { id: 2, n: 10 }]), "post-ALTER aliased JOIN SELECT a.*");
    await cA.query("ROLLBACK");
    const [afterRb] = await cB.query("SELECT * FROM alt_t ORDER BY id");
    assertEq(JSON.stringify(afterRb), JSON.stringify([{ id: 1, n: 0, m: null }]), "post-ROLLBACK B sees original 3-col row");
    console.log("[10/11] post-ALTER SELECT *, aliases, joins, INSERT/UPDATE, and ROLLBACK passed");

    // 11. Multi-item SET atomicity: buffered writes SET autocommit=1, @mid=@@autocommit, autocommit=0
    //     + rejected SET preserves RR snapshot & global isolation default
    await cA.query("CREATE TABLE set_t (id INT PRIMARY KEY, n INT)");
    await cA.query("INSERT INTO set_t VALUES (1, 10)");
    await cA.query("SET autocommit = 0");
    await cA.query("INSERT INTO set_t VALUES (2, 20)");
    await cA.query("SET autocommit = 1, @mid_ac = @@autocommit, autocommit = 0");
    const [[acCheck]] = await cA.query("SELECT @mid_ac AS mid_ac, @@autocommit AS end_ac");
    const [[bSeen]] = await cB.query("SELECT COUNT(*) AS c FROM set_t");
    assertEq(Number(acCheck.mid_ac), 1, "mid-list @@autocommit sees 1");
    assertEq(Number(acCheck.end_ac), 0, "later autocommit=0 is preserved");
    assertEq(Number(bSeen.c), 2, "buffered writes committed on autocommit=1 transition");
    const [[snapPre]] = await cA.query("SELECT n FROM set_t WHERE id = 1");
    await cB.query("UPDATE set_t SET n = 99 WHERE id = 1");
    let rejectedSet = false;
    try {
      await cA.query("SET GLOBAL transaction_isolation = 'READ COMMITTED', autocommit = 1, transaction_isolation = 'SERIALIZABLE'");
    } catch (e) {
      rejectedSet = e && e.errno === 1235;
    }
    assertEq(rejectedSet, true, "rejected multi-item SET returns 1235");
    const [[snapPost]] = await cA.query("SELECT n FROM set_t WHERE id = 1");
    const [[gIso]] = await cB.query("SELECT @@global.transaction_isolation AS g");
    assertEq(Number(snapPre.n), 10, "RR snapshot before rejected SET");
    assertEq(Number(snapPost.n), 10, "RR snapshot preserved after rejected SET");
    assertEq(gIso.g, "REPEATABLE-READ", "global isolation unchanged after rejected SET");
    await cA.query("ROLLBACK");
    console.log("[11/11] multi-item SET autocommit=1/0, mid-list @@autocommit, and rejected SET snapshot/global preservation passed");
    console.log("ALL 11/11 REPEATABLE READ E2E CHECKS PASSED!");
  } finally {
    if (cA) await cA.end().catch(() => {});
    if (cB) await cB.end().catch(() => {});
    srv.kill("SIGTERM");
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
