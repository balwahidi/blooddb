// Wave 5B concurrency verification:
//  1. Cross-table isolation: sustained writes to hot table A must never
//     invalidate, error, or cancel pinned readers of table B (zero 1021s).
//  2. Retention pressure gating: healthy fast readers survive sustained
//     concurrent writers without spurious errno 1021, while memory stays
//     bounded (VmHWM well under the pre-fix multi-GiB blowups).
//  3. Unindexed-column UPDATEs keep index probes exactly correct (the
//     write_gen preservation fast path must never serve stale keys).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'blooddb');
const PORT = 3540 + (process.pid % 100);
const dataDir = `/tmp/bdb_w5btest_${process.pid}`;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const srv = spawn(BIN, ['--port', String(PORT), '--data', dataDir, '--db', 'w5b'], {
    env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' }, stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1500));

let failures = 0;
function ok(cond, label) {
    if (cond) { console.log(`ok - ${label}`); } else { failures++; console.log(`FAIL - ${label}`); }
}
function cfg() { return { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'w5b' }; }
function peakRssMb() {
    try {
        const st = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8');
        const m = st.match(/VmHWM:\s*(\d+) kB/);
        return m ? parseInt(m[1], 10) / 1024 : 0;
    } catch { return 0; }
}

try {
    const setup = await mysql.createConnection(cfg());
    await setup.query('CREATE TABLE hot_a (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, amount DECIMAL(18,6), note VARCHAR(64), KEY k_grp (grp))');
    await setup.query('CREATE TABLE read_b (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, amount DECIMAL(18,6), KEY k_grp (grp))');
    const rows = [];
    for (let i = 1; i <= 5000; i++) rows.push([i % 100, (i * 1.5).toFixed(6), 'n' + i]);
    await setup.query('INSERT INTO hot_a (grp, amount, note) VALUES ?', [rows]);
    await setup.query('INSERT INTO read_b (grp, amount) SELECT grp, amount FROM hot_a');
    await setup.end();

    // ── Part 1: unindexed-column UPDATE keeps index probes exact ────────────
    const conn = await mysql.createConnection(cfg());
    const [before] = await conn.query('SELECT COUNT(*) AS c FROM hot_a WHERE grp = 42');
    await conn.query("UPDATE hot_a SET note = 'renamed' WHERE grp = 42");
    const [after] = await conn.query('SELECT COUNT(*) AS c FROM hot_a WHERE grp = 42');
    ok(before[0].c === after[0].c && Number(before[0].c) > 0, `unindexed UPDATE keeps grp probe exact (${before[0].c} rows)`);
    const [idxchk] = await conn.query("SELECT COUNT(*) AS c FROM hot_a WHERE grp = 42 AND note = 'renamed'");
    ok(Number(idxchk[0].c) === Number(before[0].c), 'probe reflects updated unindexed values');
    // indexed-column update must move the key
    await conn.query('UPDATE hot_a SET grp = 43 WHERE grp = 42');
    const [moved] = await conn.query('SELECT COUNT(*) AS c FROM hot_a WHERE grp = 42');
    const [movedTo] = await conn.query('SELECT COUNT(*) AS c FROM hot_a WHERE grp = 43');
    ok(Number(moved[0].c) === 0 && Number(movedTo[0].c) === 2 * Number(before[0].c), 'indexed UPDATE moves keys exactly');
    await conn.end();

    // ── Part 2: cross-table isolation under sustained load ──────────────────
    let stop = false;
    let rdErr = 0, wrErr = 0, err1021 = 0, rdOps = 0, wrOps = 0;
    async function readerLoop(id) {
        const c = await mysql.createConnection(cfg());
        let n = 0;
        while (!stop) {
            try {
                await c.query('SELECT id, amount FROM read_b WHERE id = ?', [(n * 7 + id) % 5000 + 1]);
                rdOps++;
                n++;
            } catch (e) {
                rdErr++;
                if (e.errno === 1021) err1021++;
            }
        }
        await c.end();
    }
    async function writerLoop(id) {
        const c = await mysql.createConnection(cfg());
        let n = 0;
        while (!stop) {
            try {
                await c.query('UPDATE hot_a SET amount = amount + 1.000001 WHERE id = ?', [(n * 4 + id) % 5000 + 1]);
                wrOps++;
                n++;
            } catch (e) {
                wrErr++;
                if (e.errno === 1021) err1021++;
            }
        }
        await c.end();
    }
    const workers = [];
    for (let i = 0; i < 8; i++) workers.push(readerLoop(i));
    for (let i = 0; i < 8; i++) workers.push(writerLoop(i));
    await new Promise(r => setTimeout(r, 8000));
    stop = true;
    await Promise.allSettled(workers);
    const peak = peakRssMb();
    ok(err1021 === 0, `zero errno 1021 across ${rdOps} reads + ${wrOps} writes (err1021=${err1021})`);
    ok(rdErr === 0, `zero read errors under cross-table write load (rdErr=${rdErr})`);
    ok(wrErr === 0, `zero write errors (wrErr=${wrErr})`);
    ok(rdOps > 20000, `read throughput healthy under write load (${rdOps} reads in 8s)`);
    ok(peak < 250, `VmHWM bounded under sustained load (${peak.toFixed(0)} MiB < 250 MiB)`);

    // ── Part 3: same-table read+write pressure stays correct and bounded ────
    stop = false;
    rdErr = 0; wrErr = 0; err1021 = 0; rdOps = 0; wrOps = 0;
    async function sameReader(id) {
        const c = await mysql.createConnection(cfg());
        let n = 0;
        while (!stop) {
            try {
                const [r] = await c.query('SELECT id, amount FROM hot_a WHERE id = ?', [(n * 7 + id) % 5000 + 1]);
                if (r.length !== 1) rdErr++;
                rdOps++;
                n++;
            } catch (e) {
                rdErr++;
                if (e.errno === 1021) err1021++;
            }
        }
        await c.end();
    }
    const w2 = [];
    for (let i = 0; i < 8; i++) w2.push(sameReader(i));
    for (let i = 0; i < 8; i++) w2.push(writerLoop(i));
    await new Promise(r => setTimeout(r, 8000));
    stop = true;
    await Promise.allSettled(w2);
    const peak2 = peakRssMb();
    ok(rdErr === 0, `same-table probes exact under concurrent writes (rdErr=${rdErr})`);
    ok(err1021 === 0, `zero errno 1021 on same-table fast readers (err1021=${err1021})`);
    ok(peak2 < 250, `VmHWM bounded in same-table load (${peak2.toFixed(0)} MiB < 250 MiB)`);

    console.log(failures === 0 ? 'w5b concurrency test: all groups passed' : `w5b concurrency test: ${failures} FAILURES`);
} catch (e) {
    console.error('fatal', e);
    failures++;
} finally {
    srv.kill();
}
process.exit(failures === 0 ? 0 : 1);
