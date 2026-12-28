// Reproducible multi-year capacity, sustained load, and deployment/rollback
// rehearsal suite for BloodDB (production Checks 8 and 9).
// Database-only: uses strictly synthetic, self-contained generic fixtures and
// verifies exact row counts and exact fixed-point DECIMAL sums (via BigInt).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN = process.env.BLOODDB_BIN || path.resolve(THIS_DIR, '..', 'blooddb');
const PORT = Number(process.env.BLOODDB_PORT || 3351);
const BASE_DIR = process.env.BLOODDB_REHEARSAL_DIR || os.tmpdir();
const DB_NAME = 'rehearsal_db';
const USER = process.env.BLOODDB_USER || 'root';
const PASSWORD = process.env.BLOODDB_PASSWORD || 'blooddb-rehearsal-secret';

// Configurable scale parameters (defaults: 5-year multi-table dataset ~500k+ rows)
const YEARS = Number(process.env.REHEARSAL_YEARS || 5);
const DAYS = YEARS * 365;
const ENTRIES_PER_DAY = Number(process.env.REHEARSAL_ENTRIES_PER_DAY || 80); // 146,000 entries
const ACCOUNT_COUNT = Number(process.env.REHEARSAL_ACCOUNTS || 1000);
const BULK_BATCH_SIZE = Number(process.env.REHEARSAL_BULK_BATCH || 5000);
const SINGLE_STMT_BULK_ROWS = Number(process.env.REHEARSAL_SINGLE_STMT_ROWS || 20000);
const SUSTAINED_MS = Number(process.env.REHEARSAL_SUSTAINED_MS || 12000);
const CHURN_CYCLES = Number(process.env.REHEARSAL_CHURN_CYCLES || 3);
const CHURN_ROWS = Number(process.env.REHEARSAL_CHURN_ROWS || 4000);

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function formatCents(centsBigInt) {
  const neg = centsBigInt < 0n;
  const abs = neg ? -centsBigInt : centsBigInt;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function procMemBytes(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = text.match(/^VmRSS:\s+(\d+) kB$/m);
    const hwm = text.match(/^VmHWM:\s+(\d+) kB$/m);
    return {
      rss_bytes: rss ? Number(rss[1]) * 1024 : 0,
      hwm_bytes: hwm ? Number(hwm[1]) * 1024 : 0,
    };
  } catch {
    return { rss_bytes: 0, hwm_bytes: 0 };
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const ix = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[ix].toFixed(3));
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50_ms: percentile(sorted, 50),
    p95_ms: percentile(sorted, 95),
    p99_ms: percentile(sorted, 99),
    max_ms: sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0,
  };
}

function startServer(dataDir, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const proc = spawn(
      BIN,
      ['--port', String(PORT), '--data', dataDir, '--db', DB_NAME, ...extraArgs],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, BLOODDB_USER: USER, BLOODDB_PASSWORD: PASSWORD },
      },
    );
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`startup timeout: ${stderr}`)), 120000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('listening on')) {
        clearTimeout(timer);
        resolve({ proc, startup_ms: Number((performance.now() - t0).toFixed(2)) });
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${stderr}`));
    });
  });
}

function stopServer(proc, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!proc || proc.killed || proc.exitCode !== null) return resolve();
    proc.once('exit', () => resolve());
    try { proc.kill(signal); } catch { resolve(); }
    setTimeout(resolve, 3000);
  });
}

function makePool(connectionLimit = 12) {
  return mysql.createPool({
    host: '127.0.0.1',
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: DB_NAME,
    connectionLimit,
  });
}

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function querySnapshotTotals(conn) {
  const [[accts]] = await conn.query('SELECT COUNT(*) AS c, SUM(balance) AS s FROM accounts');
  const [[entries]] = await conn.query('SELECT COUNT(*) AS c, SUM(total_amt) AS s FROM ledger_entries');
  const [[lines]] = await conn.query('SELECT COUNT(*) AS c, SUM(amount) AS s, SUM(qty) AS q FROM ledger_lines');
  const [[events]] = await conn.query('SELECT COUNT(*) AS c, SUM(delta_amt) AS s FROM audit_events');
  return {
    accounts: { count: Number(accts.c), sum: String(accts.s) },
    ledger_entries: { count: Number(entries.c), sum: String(entries.s) },
    ledger_lines: { count: Number(lines.c), sum: String(lines.s), qty_sum: String(lines.q) },
    audit_events: { count: Number(events.c), sum: String(events.s) },
    total_rows: Number(accts.c) + Number(entries.c) + Number(lines.c) + Number(events.c),
  };
}

async function run() {
  const suiteStart = performance.now();
  fs.mkdirSync(BASE_DIR, { recursive: true });
  const RUN_DIR = fs.mkdtempSync(path.join(BASE_DIR, 'blooddb-capacity-rehearsal-'));
  const DATA_DIR = path.join(RUN_DIR, 'data');
  const BACKUP_DIR = path.join(RUN_DIR, 'pre-deploy-backup');
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let srv = null;
  let pool = null;

  try {
    srv = await startServer(DATA_DIR);
    pool = makePool(12);
    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 8A: Schema + Single-Statement 20k-Row Bulk INSERT Regression Gate
    // ─────────────────────────────────────────────────────────────────────────
    await pool.query(`CREATE TABLE accounts (
      id INT PRIMARY KEY,
      code VARCHAR(32) NOT NULL UNIQUE,
      tier INT NOT NULL,
      balance DECIMAL(14,2) NOT NULL,
      KEY idx_acct_tier (tier)
    )`);
    await pool.query(`CREATE TABLE ledger_entries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      acct_id INT NOT NULL,
      entry_day INT NOT NULL,
      status VARCHAR(16) NOT NULL,
      total_amt DECIMAL(14,2) NOT NULL,
      KEY idx_entry_day (entry_day),
      KEY idx_entry_acct (acct_id)
    )`);
    await pool.query(`CREATE TABLE ledger_lines (
      id INT AUTO_INCREMENT PRIMARY KEY,
      entry_id INT NOT NULL,
      acct_id INT NOT NULL,
      qty INT NOT NULL,
      amount DECIMAL(14,2) NOT NULL,
      KEY idx_line_entry (entry_id),
      KEY idx_line_acct (acct_id)
    )`);
    await pool.query(`CREATE TABLE audit_events (
      id INT AUTO_INCREMENT PRIMARY KEY,
      acct_id INT NOT NULL,
      event_day INT NOT NULL,
      kind VARCHAR(16) NOT NULL,
      delta_amt DECIMAL(14,2) NOT NULL,
      KEY idx_ev_day (event_day),
      KEY idx_ev_acct (acct_id)
    )`);
    await pool.query(`CREATE TABLE bulk_probe (
      id INT PRIMARY KEY,
      ym INT NOT NULL,
      cat INT NOT NULL,
      amt DECIMAL(12,2) NOT NULL
    )`);

    // 20k-row single-statement INSERT regression test with exact sum check
    let bulkExpectedCents = 0n;
    const probeValues = [];
    for (let i = 1; i <= SINGLE_STMT_BULK_ROWS; i++) {
      const cents = BigInt(1000 + (i % 100) * 25);
      bulkExpectedCents += cents;
      probeValues.push(`(${i},${202201 + (i % 60)},${i % 50},${formatCents(cents)})`);
    }
    const tBulk0 = performance.now();
    await pool.query(`INSERT INTO bulk_probe (id, ym, cat, amt) VALUES ${probeValues.join(',')}`);
    const bulkSingleStmtMs = performance.now() - tBulk0;
    const [[probeCheck]] = await pool.query('SELECT COUNT(*) AS c, SUM(amt) AS s FROM bulk_probe');
    assert(Number(probeCheck.c) === SINGLE_STMT_BULK_ROWS, `bulk_probe count mismatch: ${probeCheck.c}`);
    assert(String(probeCheck.s) === formatCents(bulkExpectedCents), `bulk_probe sum mismatch: ${probeCheck.s} != ${formatCents(bulkExpectedCents)}`);
    await pool.query('DROP TABLE bulk_probe');

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 8B: Multi-Year Capacity Load (5 Years, Multi-Table, Exact BigInt Sums)
    // ─────────────────────────────────────────────────────────────────────────
    const loadStart = performance.now();

    // 1. Seed accounts
    let expectedAcctCents = 0n;
    const acctParts = [];
    for (let i = 1; i <= ACCOUNT_COUNT; i++) {
      const cents = BigInt(100000 + (i % 500) * 125); // 1000.00 .. 1623.75
      expectedAcctCents += cents;
      acctParts.push(`(${i},'ACCT-${i}',${(i % 5) + 1},${formatCents(cents)})`);
    }
    await pool.query(`INSERT INTO accounts (id, code, tier, balance) VALUES ${acctParts.join(',')}`);

    // 2. Seed 5 years of ledger_entries + ledger_lines (2 lines/entry avg) + audit_events
    const totalEntries = DAYS * ENTRIES_PER_DAY;
    let expectedEntryCents = 0n;
    let expectedLineCents = 0n;
    let expectedLineQty = 0n;
    let expectedLineCount = 0;
    let expectedEventCents = 0n;
    let expectedEventCount = 0;

    let entryBuf = [];
    let lineBuf = [];
    let eventBuf = [];
    let nextEntryId = 0;

    const flushEntries = async () => {
      if (!entryBuf.length) return;
      await pool.query(`INSERT INTO ledger_entries (acct_id, entry_day, status, total_amt) VALUES ${entryBuf.join(',')}`);
      entryBuf = [];
    };
    const flushLines = async () => {
      if (!lineBuf.length) return;
      await pool.query(`INSERT INTO ledger_lines (entry_id, acct_id, qty, amount) VALUES ${lineBuf.join(',')}`);
      lineBuf = [];
    };
    const flushEvents = async () => {
      if (!eventBuf.length) return;
      await pool.query(`INSERT INTO audit_events (acct_id, event_day, kind, delta_amt) VALUES ${eventBuf.join(',')}`);
      eventBuf = [];
    };

    for (let day = 1; day <= DAYS; day++) {
      for (let seq = 0; seq < ENTRIES_PER_DAY; seq++) {
        nextEntryId++;
        const acctId = ((nextEntryId * 31 + day * 7) % ACCOUNT_COUNT) + 1;
        const nLines = 2 + (nextEntryId % 2); // 2 or 3 lines -> avg 2.5 lines/entry
        let entryCents = 0n;
        for (let p = 0; p < nLines; p++) {
          const lineAcct = ((acctId + p * 13) % ACCOUNT_COUNT) + 1;
          const qty = 1 + ((nextEntryId + p) % 5);
          const unitCents = BigInt(125 + ((lineAcct + p) % 80) * 15);
          const lineCents = BigInt(qty) * unitCents;
          entryCents += lineCents;
          expectedLineCents += lineCents;
          expectedLineQty += BigInt(qty);
          expectedLineCount++;
          lineBuf.push(`(${nextEntryId},${lineAcct},${qty},${formatCents(lineCents)})`);
          if (lineBuf.length >= BULK_BATCH_SIZE) await flushLines();
        }
        expectedEntryCents += entryCents;
        entryBuf.push(`(${acctId},${day},'posted',${formatCents(entryCents)})`);
        if (entryBuf.length >= BULK_BATCH_SIZE) await flushEntries();

        if (nextEntryId % 3 === 0) {
          const deltaCents = BigInt(((nextEntryId % 11) - 5) * 50);
          expectedEventCents += deltaCents;
          expectedEventCount++;
          eventBuf.push(`(${acctId},${day},'${nextEntryId % 6 === 0 ? 'adjust' : 'post'}',${formatCents(deltaCents)})`);
          if (eventBuf.length >= BULK_BATCH_SIZE) await flushEvents();
        }
      }
    }
    await flushEntries();
    await flushLines();
    await flushEvents();

    const loadMs = performance.now() - loadStart;
    const loadedTotals = await querySnapshotTotals(pool);
    assert(loadedTotals.accounts.count === ACCOUNT_COUNT, `accounts count mismatch: ${loadedTotals.accounts.count}`);
    assert(loadedTotals.accounts.sum === formatCents(expectedAcctCents), `accounts sum mismatch: ${loadedTotals.accounts.sum} != ${formatCents(expectedAcctCents)}`);
    assert(loadedTotals.ledger_entries.count === totalEntries, `entries count mismatch: ${loadedTotals.ledger_entries.count}`);
    assert(loadedTotals.ledger_entries.sum === formatCents(expectedEntryCents), `entries sum mismatch: ${loadedTotals.ledger_entries.sum} != ${formatCents(expectedEntryCents)}`);
    assert(loadedTotals.ledger_lines.count === expectedLineCount, `lines count mismatch: ${loadedTotals.ledger_lines.count}`);
    assert(loadedTotals.ledger_lines.sum === formatCents(expectedLineCents), `lines sum mismatch: ${loadedTotals.ledger_lines.sum} != ${formatCents(expectedLineCents)}`);
    assert(loadedTotals.ledger_lines.qty_sum === String(expectedLineQty), `lines qty mismatch: ${loadedTotals.ledger_lines.qty_sum}`);
    assert(loadedTotals.audit_events.count === expectedEventCount, `events count mismatch: ${loadedTotals.audit_events.count}`);
    assert(loadedTotals.audit_events.sum === formatCents(expectedEventCents), `events sum mismatch: ${loadedTotals.audit_events.sum} != ${formatCents(expectedEventCents)}`);
    // Double-entry invariant: SUM(ledger_entries.total_amt) === SUM(ledger_lines.amount)
    assert(loadedTotals.ledger_entries.sum === loadedTotals.ledger_lines.sum, 'entries vs lines double-entry sum mismatch');

    const memAfterLoad = procMemBytes(srv.proc.pid);

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 8C: Slot-Reuse Churn Cycles (Bounded Memory + Exact Totals)
    // ─────────────────────────────────────────────────────────────────────────
    const churnMetrics = [];
    for (let cycle = 0; cycle < CHURN_CYCLES; cycle++) {
      const batch = [];
      for (let j = 0; j < CHURN_ROWS; j++) {
        const acctId = ((j * 17 + cycle) % ACCOUNT_COUNT) + 1;
        batch.push(`(${acctId},${DAYS + 1},'churn_tmp',1.00)`);
      }
      const ti0 = performance.now();
      await pool.query(`INSERT INTO audit_events (acct_id, event_day, kind, delta_amt) VALUES ${batch.join(',')}`);
      const insertMs = performance.now() - ti0;
      const td0 = performance.now();
      await pool.query(`DELETE FROM audit_events WHERE kind = 'churn_tmp'`);
      const deleteMs = performance.now() - td0;
      churnMetrics.push({
        cycle,
        rows: CHURN_ROWS,
        insert_ms: Number(insertMs.toFixed(2)),
        delete_ms: Number(deleteMs.toFixed(2)),
        ...procMemBytes(srv.proc.pid),
      });
    }
    const afterChurn = await querySnapshotTotals(pool);
    assert(afterChurn.audit_events.count === expectedEventCount, 'churn leaked audit_events rows');
    assert(afterChurn.audit_events.sum === formatCents(expectedEventCents), 'churn drifted audit_events sum');

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 8D: Sustained Concurrent Mixed Load (Reads + Transfers + Appends)
    // ─────────────────────────────────────────────────────────────────────────
    const readPointLat = [];
    const readRangeLat = [];
    const readJoinAggLat = [];
    const writeTransferLat = [];
    const writeAppendLat = [];
    let sustainedErrors = 0;
    let sustainedAppendedEvents = 0;
    let sustainedAppendedCents = 0n;
    const stopFlag = { value: false };
    const sustainedStart = performance.now();

    const pointReader = async (w) => {
      let i = 0;
      while (!stopFlag.value) {
        const id = 1 + ((w * 997 + i * 389) % totalEntries);
        const t0 = performance.now();
        try {
          const [rows] = await pool.query('SELECT id, total_amt FROM ledger_entries WHERE id = ?', [id]);
          assert(rows.length === 1, `missing entry ${id}`);
          readPointLat.push(performance.now() - t0);
        } catch {
          sustainedErrors++;
        }
        i++;
      }
    };

    const rangeReader = async (w) => {
      let i = 0;
      while (!stopFlag.value) {
        const d0 = 1 + ((w * 131 + i * 29) % Math.max(1, DAYS - 30));
        const t0 = performance.now();
        try {
          await pool.query(
            'SELECT COUNT(*) AS c, SUM(total_amt) AS s FROM ledger_entries WHERE entry_day BETWEEN ? AND ?',
            [d0, d0 + 14],
          );
          readRangeLat.push(performance.now() - t0);
        } catch {
          sustainedErrors++;
        }
        i++;
      }
    };

    const joinAggReader = async () => {
      let i = 0;
      while (!stopFlag.value) {
        const tier = (i % 5) + 1;
        const t0 = performance.now();
        try {
          await pool.query(
            'SELECT a.tier, COUNT(*) AS c, SUM(e.total_amt) AS s FROM accounts a JOIN ledger_entries e ON a.id = e.acct_id WHERE a.tier = ? GROUP BY a.tier',
            [tier],
          );
          readJoinAggLat.push(performance.now() - t0);
        } catch {
          sustainedErrors++;
        }
        i++;
      }
    };

    // Conservation-preserving atomic transfers between disjoint account pairs
    const transferWriter = async (w) => {
      const conn = await pool.getConnection();
      let i = 0;
      try {
        while (!stopFlag.value) {
          const base = 1 + ((w * 200 + (i % 100) * 2) % (ACCOUNT_COUNT - 2));
          const a = base;
          const b = base + 1;
          const t0 = performance.now();
          try {
            await conn.beginTransaction();
            await conn.query('UPDATE accounts SET balance = balance - 1.25 WHERE id = ?', [a]);
            await conn.query('UPDATE accounts SET balance = balance + 1.25 WHERE id = ?', [b]);
            await conn.commit();
            writeTransferLat.push(performance.now() - t0);
          } catch {
            try { await conn.rollback(); } catch {}
            sustainedErrors++;
          }
          i++;
        }
      } finally {
        conn.release();
      }
    };

    // Append writer adding audit_events in small multi-row batches
    const appendWriter = async () => {
      let i = 0;
      while (!stopFlag.value) {
        const batchSize = 25;
        const parts = [];
        let batchCents = 0n;
        for (let k = 0; k < batchSize; k++) {
          const acctId = ((i * batchSize + k) % ACCOUNT_COUNT) + 1;
          const cents = BigInt(((k % 7) - 3) * 100);
          batchCents += cents;
          parts.push(`(${acctId},${DAYS},'live',${formatCents(cents)})`);
        }
        const t0 = performance.now();
        try {
          await pool.query(`INSERT INTO audit_events (acct_id, event_day, kind, delta_amt) VALUES ${parts.join(',')}`);
          writeAppendLat.push(performance.now() - t0);
          sustainedAppendedEvents += batchSize;
          sustainedAppendedCents += batchCents;
        } catch {
          sustainedErrors++;
        }
        i++;
      }
    };

    const workers = [
      pointReader(0), pointReader(1), pointReader(2),
      rangeReader(0), rangeReader(1),
      joinAggReader(),
      transferWriter(0), transferWriter(1),
      appendWriter(),
    ];
    await new Promise((r) => setTimeout(r, SUSTAINED_MS));
    stopFlag.value = true;
    await Promise.all(workers);
    const sustainedElapsedMs = performance.now() - sustainedStart;

    assert(sustainedErrors === 0, `sustained load saw ${sustainedErrors} errors`);
    expectedEventCount += sustainedAppendedEvents;
    expectedEventCents += sustainedAppendedCents;

    const afterSustained = await querySnapshotTotals(pool);
    assert(afterSustained.accounts.sum === formatCents(expectedAcctCents), `transfer conservation broke: ${afterSustained.accounts.sum} != ${formatCents(expectedAcctCents)}`);
    assert(afterSustained.audit_events.count === expectedEventCount, `sustained events count mismatch: ${afterSustained.audit_events.count} != ${expectedEventCount}`);
    assert(afterSustained.audit_events.sum === formatCents(expectedEventCents), `sustained events sum mismatch: ${afterSustained.audit_events.sum} != ${formatCents(expectedEventCents)}`);
    const memAfterSustained = procMemBytes(srv.proc.pid);

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 8E: SIGKILL Crash Recovery + Exact Parity
    // ─────────────────────────────────────────────────────────────────────────
    const [[maxEvBeforeCrash]] = await pool.query('SELECT MAX(id) AS m FROM audit_events');
    await pool.end();
    await stopServer(srv.proc, 'SIGKILL');

    srv = await startServer(DATA_DIR);
    const crashRecoveryMs = srv.startup_ms;
    const memAfterCrashRecovery = procMemBytes(srv.proc.pid);
    pool = makePool(8);

    const afterCrash = await querySnapshotTotals(pool);
    assert(JSON.stringify(afterCrash) === JSON.stringify(afterSustained), `crash recovery totals mismatch: ${JSON.stringify(afterCrash)} != ${JSON.stringify(afterSustained)}`);
    // Verify AUTO_INCREMENT high-water survived SIGKILL
    const [probeAi] = await pool.query(`INSERT INTO audit_events (acct_id, event_day, kind, delta_amt) VALUES (1, ${DAYS}, 'post_crash', 2.50)`);
    assert(Number(probeAi.insertId) > Number(maxEvBeforeCrash.m), `AUTO_INCREMENT regressed after SIGKILL: ${probeAi.insertId} <= ${maxEvBeforeCrash.m}`);
    expectedEventCount += 1;
    expectedEventCents += 250n;

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 9A: Pre-Deploy Clean Shutdown + Cold Backup Snapshot
    // ─────────────────────────────────────────────────────────────────────────
    const preDeployTotals = await querySnapshotTotals(pool);
    await pool.end();
    await stopServer(srv.proc, 'SIGTERM');

    const backupStart = performance.now();
    copyDirClean(DATA_DIR, BACKUP_DIR);
    const backupCopyMs = performance.now() - backupStart;
    const preDeployDisk = {
      snapshot_bytes: fileSize(path.join(BACKUP_DIR, 'snapshot.bdbs')),
      wal_bytes: fileSize(path.join(BACKUP_DIR, 'wal.bdb')),
    };

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 9B: Forward Deployment & Schema/Data Migration Rehearsal
    // ─────────────────────────────────────────────────────────────────────────
    srv = await startServer(DATA_DIR);
    const upgradeRestartMs = srv.startup_ms;
    pool = makePool(8);

    // Record schema migration table + ALTER TABLE ADD COLUMN + backfill + new rows
    await pool.query(`CREATE TABLE schema_migrations (
      version INT PRIMARY KEY,
      name VARCHAR(64) NOT NULL,
      applied_day INT NOT NULL
    )`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN region VARCHAR(16) DEFAULT 'core'`);
    await pool.query(`UPDATE accounts SET region = 'west' WHERE id % 2 = 0`);
    await pool.query(`INSERT INTO accounts (id, code, tier, balance, region) VALUES
      (${ACCOUNT_COUNT + 1},'ACCT-${ACCOUNT_COUNT + 1}',1,500.00,'east'),
      (${ACCOUNT_COUNT + 2},'ACCT-${ACCOUNT_COUNT + 2}',2,750.50,'east')`);
    await pool.query(`INSERT INTO schema_migrations (version, name, applied_day) VALUES (20261229, 'add_accounts_region', ${DAYS + 1})`);

    const migratedExpectedAcctCents = expectedAcctCents + 125050n;
    const migratedTotals = await querySnapshotTotals(pool);
    assert(migratedTotals.accounts.count === ACCOUNT_COUNT + 2, `migrated accounts count mismatch: ${migratedTotals.accounts.count}`);
    assert(migratedTotals.accounts.sum === formatCents(migratedExpectedAcctCents), `migrated accounts sum mismatch: ${migratedTotals.accounts.sum}`);

    // Verify ALTER-widened pages survive SIGKILL + cold restart cleanly
    await pool.end();
    await stopServer(srv.proc, 'SIGKILL');
    srv = await startServer(DATA_DIR);
    const migratedRecoveryMs = srv.startup_ms;
    pool = makePool(8);

    const migratedAfterRestart = await querySnapshotTotals(pool);
    assert(JSON.stringify(migratedAfterRestart) === JSON.stringify(migratedTotals), 'migrated state lost across restart');
    const [[westCount]] = await pool.query(`SELECT COUNT(*) AS c FROM accounts WHERE region = 'west'`);
    const [[eastCount]] = await pool.query(`SELECT COUNT(*) AS c FROM accounts WHERE region = 'east'`);
    assert(Number(westCount.c) === Math.floor(ACCOUNT_COUNT / 2), `west region count mismatch: ${westCount.c}`);
    assert(Number(eastCount.c) === 2, `east region count mismatch: ${eastCount.c}`);

    // ─────────────────────────────────────────────────────────────────────────
    // CHECK 9C: Rollback Rehearsal to Pre-Deploy Backup + Post-Rollback Writes
    // ─────────────────────────────────────────────────────────────────────────
    await pool.end();
    await stopServer(srv.proc, 'SIGTERM');

    const rollbackStart = performance.now();
    copyDirClean(BACKUP_DIR, DATA_DIR);
    srv = await startServer(DATA_DIR);
    const rollbackTotalMs = performance.now() - rollbackStart;
    const memAfterRollback = procMemBytes(srv.proc.pid);
    pool = makePool(8);

    const rolledBackTotals = await querySnapshotTotals(pool);
    assert(JSON.stringify(rolledBackTotals) === JSON.stringify(preDeployTotals), `rollback totals mismatch: ${JSON.stringify(rolledBackTotals)} != ${JSON.stringify(preDeployTotals)}`);

    // Verify migrated table is absent after rollback
    let migTableMissing = false;
    try {
      await pool.query('SELECT * FROM schema_migrations');
    } catch {
      migTableMissing = true;
    }
    assert(migTableMissing, 'schema_migrations still exists after rollback!');

    // Verify post-rollback writes work cleanly and persist across restart
    await pool.query(`INSERT INTO audit_events (acct_id, event_day, kind, delta_amt) VALUES (1, ${DAYS}, 'post_rollback', 10.00)`);
    const [[rbCheck]] = await pool.query('SELECT COUNT(*) AS c, SUM(delta_amt) AS s FROM audit_events');
    assert(Number(rbCheck.c) === expectedEventCount + 1, 'post-rollback insert count mismatch');
    assert(String(rbCheck.s) === formatCents(expectedEventCents + 1000n), 'post-rollback insert sum mismatch');

    const report = {
      status: 'PASS',
      config: {
        years: YEARS,
        days: DAYS,
        accounts: ACCOUNT_COUNT,
        entries_per_day: ENTRIES_PER_DAY,
        bulk_batch_size: BULK_BATCH_SIZE,
        single_stmt_bulk_rows: SINGLE_STMT_BULK_ROWS,
        sustained_ms: SUSTAINED_MS,
      },
      check_8_capacity_and_load: {
        single_stmt_20k_insert_ms: Number(bulkSingleStmtMs.toFixed(2)),
        single_stmt_20k_rows_per_sec: Math.round(SINGLE_STMT_BULK_ROWS / (bulkSingleStmtMs / 1000)),
        multiyear_load_ms: Number(loadMs.toFixed(2)),
        multiyear_rows_loaded: loadedTotals.total_rows,
        multiyear_load_rows_per_sec: Math.round(loadedTotals.total_rows / (loadMs / 1000)),
        exact_counts_and_sums_verified: true,
        double_entry_sum_parity: true,
        loaded_totals: loadedTotals,
        churn_cycles: churnMetrics,
        sustained_load: {
          elapsed_ms: Number(sustainedElapsedMs.toFixed(2)),
          errors: sustainedErrors,
          appended_events: sustainedAppendedEvents,
          latencies_ms: {
            read_point_pk: summarize(readPointLat),
            read_day_range: summarize(readRangeLat),
            read_join_group: summarize(readJoinAggLat),
            write_tx_transfer: summarize(writeTransferLat),
            write_batch_append: summarize(writeAppendLat),
          },
        },
        sigkill_recovery_ms: crashRecoveryMs,
        post_crash_totals_exact: true,
        memory: {
          after_multiyear_load: memAfterLoad,
          after_sustained_load: memAfterSustained,
          after_sigkill_recovery: memAfterCrashRecovery,
          after_rollback: memAfterRollback,
        },
      },
      check_9_deploy_and_rollback: {
        pre_deploy_disk: preDeployDisk,
        backup_copy_ms: Number(backupCopyMs.toFixed(2)),
        upgrade_restart_ms: upgradeRestartMs,
        migrated_accounts: migratedTotals.accounts,
        migrated_sigkill_recovery_ms: migratedRecoveryMs,
        migrated_state_exact: true,
        rollback_total_ms: Number(rollbackTotalMs.toFixed(2)),
        rollback_totals_exact: true,
        post_rollback_write_verified: true,
      },
      total_suite_ms: Number((performance.now() - suiteStart).toFixed(2)),
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (pool) {
      await pool.end().catch(() => {});
    }
    if (srv) {
      await stopServer(srv.proc, 'SIGTERM');
    }
    fs.rmSync(RUN_DIR, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('CAPACITY & REHEARSAL SUITE FAILED:', err);
  process.exit(1);
});
