// Wave 5B stress harness: hot-write table A + read-heavy table B isolation.
//   node bench/w5b_stress.mjs [port] [duration_sec] [rows]
// Measures: write ops/s on A, read ops/s on B, 1021 errors, peak VmHWM.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = parseInt(process.argv[2] || '3470', 10);
const DURATION = parseInt(process.argv[3] || '12', 10);
const N = parseInt(process.argv[4] || '10000', 10);
const READERS = parseInt(process.env.READERS || '8', 10);
const WRITERS = parseInt(process.env.WRITERS || '8', 10);

const dataDir = `/tmp/bdb_w5b_${process.pid}`;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });

const srv = spawn('./blooddb', ['--port', String(PORT), '--data', dataDir, '--db', 'stress'], {
    env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' },
    stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1500));

function cfg() {
    return { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'stress' };
}

const setup = await mysql.createConnection(cfg());
await setup.query('CREATE TABLE hot_a (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, amount DECIMAL(18,6), KEY k_grp (grp))');
await setup.query('CREATE TABLE read_b (id INT PRIMARY KEY, grp INT, amount DECIMAL(18,6), KEY k_grp (grp))');
const rows = [];
for (let i = 1; i <= N; i++) rows.push([i, i % 100, (i * 1.5).toFixed(6)]);
await setup.query('INSERT INTO read_b VALUES ?', [rows]);
await setup.query('INSERT INTO hot_a (grp, amount) SELECT grp, amount FROM read_b');
await setup.end();

let peakRss = 0;
const rssTimer = setInterval(() => {
    try {
        const st = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8');
        const m = st.match(/VmHWM:\s*(\d+) kB/);
        if (m) peakRss = Math.max(peakRss, parseInt(m[1], 10));
    } catch {}
}, 200);

let stop = false;
let rdOps = 0, wrOps = 0, rdErr = 0, wrErr = 0, err1021 = 0;
const errMsgs = {};

async function readerLoop(id) {
    const conn = await mysql.createConnection(cfg());
    while (!stop) {
        try {
            // pinning shape: aggregate scan + correlated indexed probes on read_b only
            await conn.query('SELECT grp, COUNT(*) AS c, SUM(amount) AS s FROM read_b GROUP BY grp ORDER BY grp');
            rdOps++;
        } catch (e) {
            rdErr++;
            if (e.errno === 1021) err1021++;
            const m = (e.sqlMessage || e.message || '').slice(0, 70);
            errMsgs[m] = (errMsgs[m] || 0) + 1;
        }
    }
    await conn.end();
}

async function writerLoop(id) {
    const conn = await mysql.createConnection(cfg());
    let n = 0;
    while (!stop) {
        try {
            await conn.query('UPDATE hot_a SET amount = amount + 1.000001 WHERE id = ?', [(n * WRITERS + id) % N + 1]);
            wrOps++;
            n++;
        } catch (e) {
            wrErr++;
            if (e.errno === 1021) err1021++;
        }
    }
    await conn.end();
}

const workers = [];
for (let i = 0; i < READERS; i++) workers.push(readerLoop(i));
for (let i = 0; i < WRITERS; i++) workers.push(writerLoop(i));
await new Promise(r => setTimeout(r, DURATION * 1000));
stop = true;
await Promise.allSettled(workers);
clearInterval(rssTimer);

console.log(`duration=${DURATION}s rows=${N} readers=${READERS} writers=${WRITERS}`);
console.log(`reads=${(rdOps / DURATION).toFixed(0)} rd/s writes=${(wrOps / DURATION).toFixed(0)} wr/s`);
console.log(`rdErr=${rdErr} wrErr=${wrErr} err1021=${err1021} peakVmHWM=${(peakRss / 1024).toFixed(0)} MiB`);
console.log('error messages:', JSON.stringify(errMsgs));
srv.kill();
process.exit(0);
