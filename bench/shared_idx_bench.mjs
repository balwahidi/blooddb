// Concurrent pin-pressure benchmark: 8 heavy-scan readers + 4 writers on a
// 10k-row indexed table. Measures completed reads/s and server VmHWM.
//   node bench/shared_idx_bench.mjs [port] [duration_sec]
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = parseInt(process.argv[2] || '3421', 10);
const DUR = parseInt(process.argv[3] || '12', 10);
const dataDir = `/tmp/bdb_shidx_${process.pid}`;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });

const srv = spawn('./blooddb', ['--port', String(PORT), '--data', dataDir, '--db', 'bench'], {
    env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' },
    stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1500));

function cfg() {
    return { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'bench' };
}
function vmhwm() {
    try {
        const s = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8');
        const m = s.match(/VmHWM:\s*(\d+)\s*kB/);
        return m ? parseInt(m[1], 10) / 1024 : 0;
    } catch { return 0; }
}

const setup = await mysql.createConnection(cfg());
await setup.query('CREATE TABLE fact (id INT PRIMARY KEY, grp INT, amount INT, pad VARCHAR(64), KEY k_grp (grp), KEY k_amount (amount))');
const N = parseInt(process.argv[4] || '10000', 10);
const batch = [];
for (let i = 1; i <= N; i++) batch.push([i, i % 37, (i * 7) % 991, 'pad' + (i % 997)]);
await setup.query('INSERT INTO fact VALUES ?', [batch]);
console.log(`loaded ${N} rows, baseline VmHWM ${vmhwm().toFixed(0)} MiB`);

let stop = false;
let reads = 0;
let writes = 0;
let readErrs = 0;
let writeErrs = 0;

// readers: heavy scan+group query that pins outside the mutex, with a
// correlated scalar subquery that exercises snapshot index lookups
async function reader() {
    const c = await mysql.createConnection(cfg());
    while (!stop) {
        try {
            await c.query('SELECT grp, COUNT(*) AS c, SUM(amount) AS s FROM fact GROUP BY grp ORDER BY grp');
            reads += 1;
        } catch (e) {
            readErrs += 1;
            await new Promise(r => setTimeout(r, 20));
        }
    }
    await c.end();
}
async function writer(id) {
    const c = await mysql.createConnection(cfg());
    let n = 0;
    while (!stop) {
        try {
            const k = (id * 2500 + (n % 2500)) + 1;
            await c.query('UPDATE fact SET amount = amount + 1 WHERE id = ?', [k]);
            writes += 1;
            n += 1;
        } catch (e) {
            writeErrs += 1;
            await new Promise(r => setTimeout(r, 5));
        }
    }
    await c.end();
}

const workers = [];
for (let i = 0; i < 8; i++) workers.push(reader());
const NW = parseInt(process.env.WRITERS || '4', 10);
for (let i = 0; i < NW; i++) workers.push(writer(i));
const t0 = Date.now();
let peak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, vmhwm()); }, 250);
await new Promise(r => setTimeout(r, DUR * 1000));
stop = true;
await Promise.all(workers);
clearInterval(sampler);
const dt = (Date.now() - t0) / 1000;
peak = Math.max(peak, vmhwm());
console.log(`RESULT reads=${reads} (${(reads / dt).toFixed(1)} rd/s) writes=${writes} (${(writes / dt).toFixed(1)} wr/s) readErrs=${readErrs} writeErrs=${writeErrs} peakVmHWM=${peak.toFixed(0)} MiB`);
await setup.end();
srv.kill();
process.exit(0);
