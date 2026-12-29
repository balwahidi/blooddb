// Operational diagnostics: SHOW STATUS/VARIABLES runtime stats, counters, structured lifecycle logs.
import mysql from 'mysql2/promise.js';
import { spawn } from 'child_process';
import fs from 'fs';
fs.rmSync('/tmp/diag-data', { recursive: true, force: true });
// binary path: env override or the repo build output resolved from this file
import { fileURLToPath } from 'url';
import path from 'path';
const BIN = process.env.BLOODDB_BIN || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'blooddb');
const srv = spawn(BIN, ['--port', '3399', '--data', '/tmp/diag-data', '--db', 'd1', '--wait-timeout', '60'], { env: { ...process.env, BLOODDB_PASSWORD: 'pw' }, stdio: ['ignore', 'ignore', 'pipe'] });
let logs = '';
srv.stderr.on('data', d => logs += d);
await new Promise(r => setTimeout(r, 1200));
const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3399, user: 'root', password: 'pw', database: 'd1' });
let pass = 0, fail = 0;
const chk = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };
await conn.query('CREATE TABLE t (id INT PRIMARY KEY, v INT)');
await conn.query('INSERT INTO t VALUES (1,1),(2,2)');
const [st] = await conn.query('SHOW STATUS');
const m = {}; st.forEach(r => m[r.Variable_name] = r.Value);
chk('status has uptime', 'Uptime' in m);
chk('threads_connected >= 1', Number(m.Threads_connected) >= 1);
chk('connections total >= 1', Number(m.Connections) >= 1);
chk('questions > 0', Number(m.Questions) > 0);
chk('rss positive', Number(m.Memory_rss_bytes) > 1000000);
chk('wal keys present', 'Wal_bytes' in m && 'Checkpoints_total' in m && 'Last_snapshot_bytes' in m);
console.log('  STATUS sample:', JSON.stringify({uptime: m.Uptime, conn: m.Threads_connected, q: m.Questions, rss_mb: Math.round(m.Memory_rss_bytes/1048576), wal: m.Wal_bytes}));
const [vars] = await conn.query('SHOW VARIABLES');
const v = {}; vars.forEach(r => v[r.Variable_name] = r.Value);
chk('variables has version', 'version' in v);
chk('wait_timeout = 60', v.wait_timeout === '60');
chk('max_allowed_packet default', v.max_allowed_packet === '16777216');
chk('autocommit ON', v.autocommit === 'ON');
// questions increments
const q1 = Number(m.Questions);
await conn.query('SELECT 1'); await conn.query('SELECT 2');
const [st2] = await conn.query('SHOW STATUS');
const q2 = Number(st2.find(r => r.Variable_name === 'Questions').Value);
chk('questions counter increments', q2 >= q1 + 2);
// structured logs present
await new Promise(r => setTimeout(r, 300));
chk('connect event logged', /event=connect conn_id=\d+ user=root/.test(logs));
chk('log lines have ts', /ts=\d+ level=info event=connect/.test(logs));
await conn.end();
await new Promise(r => setTimeout(r, 400));
chk('disconnect event logged', /event=disconnect/.test(logs));
console.log(`diag: ${pass} pass ${fail} fail`);
srv.kill('SIGKILL');
