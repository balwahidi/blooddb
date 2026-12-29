import { createRequire } from "module";
const require = createRequire(import.meta.url);
const mysql = require("mysql2/promise");
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const PORT = 13412;
const USER = "root";
const PASS = "cptestpass";
const BIN = process.env.BLOODDB_BIN || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "blooddb");

function startServer(dir) {
  return spawn(BIN, ["--port", String(PORT), "--data", dir], {
    env: { ...process.env, BLOODDB_USER: USER, BLOODDB_PASSWORD: PASS },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitReady(srv) {
  for (let i = 0; i < 150; i++) {
    if (srv.exitCode !== null) throw new Error(`server exited early with code ${srv.exitCode}`);
    try {
      const c = await connect();
      await c.end();
      return "ready";
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  throw new Error("server start timeout");
}

async function connect(db) {
  return mysql.createConnection({
    host: "127.0.0.1",
    port: PORT,
    user: USER,
    password: PASS,
    database: db || undefined,
  });
}

function readVmHwmMiB(pid) {
  try {
    const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = txt.match(/VmHWM:\s+(\d+)\s+kB/);
    return m ? (Number(m[1]) / 1024).toFixed(2) : "n/a";
  } catch {
    return "n/a";
  }
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarize(lats, elapsedSec) {
  const s = [...lats].sort((a, b) => a - b);
  return {
    count: s.length,
    tps: Number((s.length / elapsedSec).toFixed(1)),
    p50: Number(pct(s, 50).toFixed(3)),
    p95: Number(pct(s, 95).toFixed(3)),
    p99: Number(pct(s, 99).toFixed(3)),
    max: Number((s[s.length - 1] || 0).toFixed(3)),
  };
}

async function runWriters(db, mode, numWorkers, durationMs, extraAsyncFn) {
  const conns = [];
  for (let i = 0; i < numWorkers; i++) conns.push(await connect(db));
  const lats = [];
  let stop = false;
  let errors = 0;
  let commits = 0;
  const errnos = {};
  const t0 = performance.now();

  const workers = conns.map(async (c, wi) => {
    let seq = 0;
    while (!stop) {
      seq++;
      const s = performance.now();
      try {
        if (mode === "separate") {
          await c.query("UPDATE accts SET bal = bal + 1.25, tx_cnt = tx_cnt + 1 WHERE id = ?", [wi + 1]);
        } else {
          await c.query("UPDATE hot_acct SET bal = bal + 0.50, tx_cnt = tx_cnt + 1 WHERE id = 1");
        }
        lats.push(performance.now() - s);
        commits++;
      } catch (e) {
        errors++;
        const k = `${e.errno || "??"}:${(e.sqlMessage || e.message || "").slice(0, 60)}`;
        errnos[k] = (errnos[k] || 0) + 1;
      }
    }
  });

  let extraRes = null;
  const extraPromise = extraAsyncFn ? extraAsyncFn() : Promise.resolve(null);
  await new Promise((r) => setTimeout(r, durationMs));
  stop = true;
  await Promise.all(workers);
  extraRes = await extraPromise;
  const elapsedSec = (performance.now() - t0) / 1000;
  for (const c of conns) await c.end().catch(() => {});
  return { stats: summarize(lats, elapsedSec), commits, errors, errnos, extraRes };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blooddb-cp-mixed-"));
  let srv = startServer(dir);
  try {
    await waitReady(srv);
    let admin = await connect();
    await admin.query("CREATE DATABASE cpdb");
    await admin.query("USE cpdb");
    await admin.query("CREATE TABLE tx_log (id INT PRIMARY KEY, worker INT, amt DECIMAL(12,2))");

    // === PART 0: 5 rounds of 5 overlapping staggered CHECKPOINT clients + 12 MiB big table + concurrent writer + SIGKILL + double restart ===
    await admin.query("CREATE TABLE overlap_t (id INT PRIMARY KEY, n INT)");
    await admin.query("CREATE TABLE big (id INT PRIMARY KEY, v TEXT)");
    const pad32k = "A".repeat(32000);
    for (let b = 0; b < 24; b++) {
      const vals = [];
      for (let j = 1; j <= 16; j++) vals.push(`(${b * 16 + j},'${pad32k}')`);
      await admin.query("INSERT INTO big VALUES " + vals.join(","));
    }
    const expOverlapIds = [];
    for (let r = 0; r < 5; r++) {
      const cpConns = [];
      for (let i = 0; i < 5; i++) cpConns.push(await connect("cpdb"));
      const wConn = await connect("cpdb");

      const cpTasks = cpConns.map(async (c, i) => {
        await new Promise((res) => setTimeout(res, i * 2));
        const [res] = await c.query("CHECKPOINT");
        return Number(res.insertId || 0);
      });
      const wTask = (async () => {
        for (let j = 1; j <= 40; j++) {
          const id = r * 40 + j;
          await wConn.query("INSERT INTO overlap_t VALUES (?, 1)", [id]);
          expOverlapIds.push(id);
        }
      })();
      const [cpIds] = await Promise.all([Promise.all(cpTasks), wTask]);
      await wConn.query("INSERT INTO overlap_t VALUES (?, 1)", [1000 + r]);
      expOverlapIds.push(1000 + r);
      expOverlapIds.sort((a, b) => a - b);

      const [preRows] = await admin.query("SELECT id FROM overlap_t ORDER BY id");
      const preIds = preRows.map((x) => Number(x.id));
      const preSum = preIds.reduce((a, b) => a + b, 0);
      if (JSON.stringify(preIds) !== JSON.stringify(expOverlapIds)) {
        throw new Error(`Overlap round ${r} pre-kill IDs mismatch`);
      }

      for (const c of [...cpConns, wConn, admin]) await c.end().catch(() => {});
      srv.kill("SIGKILL");
      await new Promise((res) => srv.once("exit", res));

      srv = startServer(dir);
      await waitReady(srv);
      admin = await connect("cpdb");
      const [postRows] = await admin.query("SELECT id FROM overlap_t ORDER BY id");
      const postIds = postRows.map((x) => Number(x.id));
      const postSum = postIds.reduce((a, b) => a + b, 0);
      if (postIds.length !== preIds.length || postSum !== preSum || JSON.stringify(postIds) !== JSON.stringify(preIds)) {
        throw new Error(`Overlap round ${r} LOST COMMITS: pre=${preIds.length} (sum=${preSum}) vs post=${postIds.length} (sum=${postSum}), cpIds=${JSON.stringify(cpIds)}`);
      }
      console.log(`[OVERLAP CP ${r + 1}/5] PASS: cpIds=${JSON.stringify(cpIds)}, rows=${postIds.length}/${preIds.length}, sum(id)=${postSum}`);
    }
    // Double restart check after overlapping checkpoints
    await admin.end();
    srv.kill("SIGKILL");
    await new Promise((res) => srv.once("exit", res));
    srv = startServer(dir);
    await waitReady(srv);
    admin = await connect("cpdb");
    const [dblRows] = await admin.query("SELECT id FROM overlap_t ORDER BY id");
    if (JSON.stringify(dblRows.map((x) => Number(x.id))) !== JSON.stringify(expOverlapIds)) {
      throw new Error("Overlap double-restart ID mismatch!");
    }
    await admin.query("DROP TABLE big");
    await admin.query("DROP TABLE overlap_t");

    // === PART 1: 3x SIGKILL crash tests DURING concurrent writes + explicit CHECKPOINT ===
    const acked = new Map(); // id -> cents
    let nextBase = 1;
    for (let round = 1; round <= 3; round++) {
      const wConns = [];
      for (let i = 0; i < 8; i++) wConns.push(await connect("cpdb"));
      const cpConn = await connect("cpdb");
      let running = true;
      const baseId = nextBase;
      nextBase += 10000;

      const writerTasks = wConns.map(async (c, wi) => {
        let local = 0;
        while (running) {
          local++;
          const id = baseId + wi * 1000 + local;
          const cents = 100 + ((id * 37) % 900);
          const amt = (cents / 100).toFixed(2);
          try {
            await c.query("INSERT INTO tx_log VALUES (?, ?, ?)", [id, wi, amt]);
            acked.set(id, cents);
          } catch {
            // Expected once SIGKILL hits
            break;
          }
        }
      });

      const cpTask = (async () => {
        while (running) {
          try {
            await cpConn.query("CHECKPOINT");
          } catch {
            break;
          }
        }
      })();

      // Let writers + checkpoint overlap, then SIGKILL mid-flight!
      await new Promise((r) => setTimeout(r, 180 + round * 40));
      running = false;
      srv.kill("SIGKILL");
      await new Promise((r) => srv.once("exit", r));
      await Promise.allSettled([...writerTasks, cpTask]);
      for (const c of [...wConns, cpConn]) await c.end().catch(() => {});

      const recStart = performance.now();
      srv = startServer(dir);
      const readyMsg = await waitReady(srv);
      const recMs = (performance.now() - recStart).toFixed(1);

      admin = await connect("cpdb");
      const [rows] = await admin.query("SELECT id, amt FROM tx_log ORDER BY id");
      const recovered = new Map();
      let recCents = 0;
      for (const r of rows) {
        const c = Math.round(Number(r.amt) * 100);
        recovered.set(Number(r.id), c);
        recCents += c;
      }
      // Every acknowledged commit MUST be recovered with exact money amount!
      let missing = 0;
      let mismatched = 0;
      for (const [id, cents] of acked.entries()) {
        if (!recovered.has(id)) missing++;
        else if (recovered.get(id) !== cents) mismatched++;
      }
      if (missing > 0 || mismatched > 0) {
        throw new Error(`Round ${round} recovery mismatch: missing=${missing}, mismatched=${mismatched}`);
      }
      // Sync any in-flight commit that landed right as SIGKILL fired
      for (const [id, cents] of recovered.entries()) {
        if (!acked.has(id)) acked.set(id, cents);
      }
      console.log(
        `[CRASH ${round}/3] PASS: acked=${acked.size}, recovered=${recovered.size}, missing=0, sum=$${(recCents / 100).toFixed(2)}, recovery=${recMs}ms, snap=${fileSize(path.join(dir, "snapshot.bdbs"))}B, wal=${fileSize(path.join(dir, "wal.bdb"))}B`
      );
    }

    // === PART 2: Mixed-load 16-writer benchmark with 5-year report + explicit CHECKPOINT ===
    await admin.query("CREATE TABLE accts (id INT PRIMARY KEY, bal DECIMAL(14,2), tx_cnt INT)");
    for (let i = 1; i <= 16; i++) {
      await admin.query("INSERT INTO accts VALUES (?, 0.00, 0)", [i]);
    }
    await admin.query("CREATE TABLE hot_acct (id INT PRIMARY KEY, bal DECIMAL(14,2), tx_cnt INT)");
    await admin.query("INSERT INTO hot_acct VALUES (1, 0.00, 0)");

    // Seed 200,000-row 5-year (60-month) ledger table for realistic multi-year report + checkpoint
    await admin.query("CREATE TABLE ledger_5y (id INT PRIMARY KEY, ym INT, cat INT, amt DECIMAL(12,2))");
    const TOTAL_HIST = 200000;
    const BATCH = 1000;
    let expectedHistCents = 0;
    const loadT0 = performance.now();
    for (let b = 0; b < TOTAL_HIST; b += BATCH) {
      const vals = [];
      for (let j = 1; j <= BATCH; j++) {
        const id = b + j;
        const ym = 202101 + Math.floor(((id - 1) % 60) / 12) * 100 + ((id - 1) % 12);
        const cat = id % 12;
        const cents = 500 + ((id * 19) % 4500);
        expectedHistCents += cents;
        vals.push(`(${id},${ym},${cat},${(cents / 100).toFixed(2)})`);
      }
      await admin.query("INSERT INTO ledger_5y VALUES " + vals.join(","));
    }
    console.log(`[LOAD] Seeded ${TOTAL_HIST} 5-year rows in ${((performance.now() - loadT0) / 1000).toFixed(2)}s, expected_sum=$${(expectedHistCents / 100).toFixed(2)}`);

    // Warm checkpoint once so snapshot_encode_capacity has steady-state baseline
    await admin.query("CHECKPOINT");

    const runReportAndCheckpoint = async () => {
      const rConn = await connect("cpdb");
      const cConn = await connect("cpdb");
      const rt0 = performance.now();
      const [repRows] = await rConn.query("SELECT cat, COUNT(*) AS cnt, SUM(amt) AS total FROM ledger_5y GROUP BY cat ORDER BY cat");
      const repMs = Number((performance.now() - rt0).toFixed(1));
      const ct0 = performance.now();
      await cConn.query("CHECKPOINT");
      const cpMs = Number((performance.now() - ct0).toFixed(1));
      const repSumCents = repRows.reduce((acc, r) => acc + Math.round(Number(r.total) * 100), 0);
      if (repSumCents !== expectedHistCents) {
        throw new Error(`5-year report sum mismatch: got ${repSumCents}, expected ${expectedHistCents}`);
      }
      await rConn.end();
      await cConn.end();
      return { repMs, cpMs, repGroups: repRows.length };
    };

    const runOverlapReportAndCheckpoint = async () => {
      const rConn = await connect("cpdb");
      const cConn = await connect("cpdb");
      const t0 = performance.now();
      let repStart = 0, repEnd = 0, cpStart = 0, cpEnd = 0;
      const [[repRows]] = await Promise.all([
        (async () => {
          repStart = performance.now() - t0;
          const res = await rConn.query("SELECT cat, COUNT(*) AS cnt, SUM(amt) AS total FROM ledger_5y GROUP BY cat ORDER BY cat");
          repEnd = performance.now() - t0;
          return res;
        })(),
        (async () => {
          cpStart = performance.now() - t0;
          await cConn.query("CHECKPOINT");
          cpEnd = performance.now() - t0;
        })(),
      ]);
      const repSumCents = repRows.reduce((acc, r) => acc + Math.round(Number(r.total) * 100), 0);
      if (repSumCents !== expectedHistCents) {
        throw new Error(`5-year overlap report sum mismatch: got ${repSumCents}, expected ${expectedHistCents}`);
      }
      await rConn.end();
      await cConn.end();
      const overlapMs = Math.max(0, Math.min(repEnd, cpEnd) - Math.max(repStart, cpStart));
      return {
        repMs: Number((repEnd - repStart).toFixed(1)),
        cpMs: Number((cpEnd - cpStart).toFixed(1)),
        overlapMs: Number(overlapMs.toFixed(1)),
        repWin: `${repStart.toFixed(1)}..${repEnd.toFixed(1)}`,
        cpWin: `${cpStart.toFixed(1)}..${cpEnd.toFixed(1)}`,
        repGroups: repRows.length,
      };
    };

    // (A) 16 separate-row writers: Baseline vs sequential Report+Checkpoint vs true Promise.all overlap
    const sepBase = await runWriters("cpdb", "separate", 16, 2000, null);
    const sepMixed = await runWriters("cpdb", "separate", 16, 2000, runReportAndCheckpoint);
    const sepOverlap = await runWriters("cpdb", "separate", 16, 2000, runOverlapReportAndCheckpoint);
    const sepP99Delta = (((sepMixed.stats.p99 - sepBase.stats.p99) / Math.max(sepBase.stats.p99, 0.001)) * 100).toFixed(1);
    console.log(`[MIXED SEPARATE 16w] baseline: ${JSON.stringify(sepBase.stats)} errs=${sepBase.errors}`);
    console.log(`[MIXED SEPARATE 16w] +5y_report+checkpoint: ${JSON.stringify(sepMixed.stats)} errs=${sepMixed.errors} p99_delta=${sepP99Delta}% extra=${JSON.stringify(sepMixed.extraRes)}`);
    console.log(`[MIXED SEPARATE 16w OVERLAP] +Promise.all(5y_report,checkpoint): ${JSON.stringify(sepOverlap.stats)} errs=${sepOverlap.errors} extra=${JSON.stringify(sepOverlap.extraRes)}`);

    // (B) 16 hot-row writers: Baseline vs Report+Checkpoint
    const hotBase = await runWriters("cpdb", "hot", 16, 1500, null);
    const hotMixed = await runWriters("cpdb", "hot", 16, 1500, runReportAndCheckpoint);
    console.log(`[MIXED HOT-ROW 16w] baseline: ${JSON.stringify(hotBase.stats)} errs=${hotBase.errors}`);
    console.log(`[MIXED HOT-ROW 16w] +5y_report+checkpoint: ${JSON.stringify(hotMixed.stats)} errs=${hotMixed.errors} extra=${JSON.stringify(hotMixed.extraRes)}`);

    // Exact money & tx_cnt reconciliation + final SIGKILL recovery timing
    const [[acctSum]] = await admin.query("SELECT SUM(tx_cnt) AS c, SUM(bal) AS b FROM accts");
    const [preAccts] = await admin.query("SELECT id, tx_cnt, bal FROM accts ORDER BY id");
    const [[hotRow]] = await admin.query("SELECT tx_cnt AS c, bal AS b FROM hot_acct WHERE id = 1");
    const expSepCommits = sepBase.commits + sepMixed.commits + sepOverlap.commits;
    for (const [label, r] of [["sepBase", sepBase], ["sepMixed", sepMixed], ["sepOverlap", sepOverlap], ["hotBase", hotBase], ["hotMixed", hotMixed]]) {
      if (r.errors > 0) {
        throw new Error(`${label} writer errors (errno counts): ${JSON.stringify(r.errnos)}`);
      }
    }
    const expHotCommits = hotBase.commits + hotMixed.commits;
    if (Number(acctSum.c) !== expSepCommits || Math.round(Number(acctSum.b) * 100) !== expSepCommits * 125) {
      throw new Error(`Separate-row money mismatch: db=(${acctSum.c}, ${acctSum.b}), exp=(${expSepCommits}, ${(expSepCommits * 1.25).toFixed(2)})`);
    }
    if (Number(hotRow.c) !== expHotCommits || Math.round(Number(hotRow.b) * 100) !== expHotCommits * 50) {
      throw new Error(`Hot-row money mismatch: db=(${hotRow.c}, ${hotRow.b}), exp=(${expHotCommits}, ${(expHotCommits * 0.5).toFixed(2)})`);
    }

    const peakRss = readVmHwmMiB(srv.pid);
    const snapBytes = fileSize(path.join(dir, "snapshot.bdbs"));
    const walBytes = fileSize(path.join(dir, "wal.bdb"));

    await admin.end();
    srv.kill("SIGKILL");
    await new Promise((r) => srv.once("exit", r));

    const recT0 = performance.now();
    srv = startServer(dir);
    await waitReady(srv);
    const finalRecMs = (performance.now() - recT0).toFixed(1);
    admin = await connect("cpdb");
    const [[postAcct]] = await admin.query("SELECT SUM(tx_cnt) AS c, SUM(bal) AS b FROM accts");
    const [postAccts] = await admin.query("SELECT id, tx_cnt, bal FROM accts ORDER BY id");
    const [[postHot]] = await admin.query("SELECT tx_cnt AS c, bal AS b FROM hot_acct WHERE id = 1");
    const [[postHist]] = await admin.query("SELECT COUNT(*) AS c, MIN(id) AS min_id, MAX(id) AS max_id, SUM(amt) AS s FROM ledger_5y");
    if (
      Number(postAcct.c) !== expSepCommits ||
      Math.round(Number(postAcct.b) * 100) !== expSepCommits * 125 ||
      JSON.stringify(postAccts) !== JSON.stringify(preAccts) ||
      Number(postHot.c) !== expHotCommits ||
      Math.round(Number(postHot.b) * 100) !== expHotCommits * 50 ||
      Number(postHist.c) !== TOTAL_HIST ||
      Number(postHist.min_id) !== 1 ||
      Number(postHist.max_id) !== TOTAL_HIST ||
      Math.round(Number(postHist.s) * 100) !== expectedHistCents
    ) {
      throw new Error("Post-SIGKILL exact money / per-account / ID reconciliation failed!");
    }
    console.log(
      `[RECONCILE + RECOVERY] PASS: sep=${postAcct.c} ($${postAcct.b}), hot=${postHot.c} ($${postHot.b}), hist=${postHist.c} ($${postHist.s}), peak_VmHWM=${peakRss}MiB, snap=${(snapBytes / 1048576).toFixed(2)}MiB, wal=${(walBytes / 1024).toFixed(1)}KiB, final_recovery=${finalRecMs}ms`
    );
    await admin.end();
  } finally {
    srv.kill("SIGTERM");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error("CHECKPOINT + MIXED-LOAD TEST FAILED:", e);
  process.exit(1);
});
