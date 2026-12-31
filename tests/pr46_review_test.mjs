import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const PORT = 3560;
const dataDir = `/tmp/bdb_t46_${process.pid}`;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const srv = spawn('/home/ubuntu/repos/blooddb-exec/blooddb', ['--port', String(PORT), '--data', dataDir, '--db', 't46'], {
    env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' }, stdio: ['ignore','pipe','pipe'],
});
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1500));
let failures = 0;
function ok(c, l) { if (c) console.log(`ok - ${l}`); else { failures++; console.log(`FAIL - ${l}`); } }
const conn = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 't46' });
await conn.query('CREATE TABLE t (id INT PRIMARY KEY AUTO_INCREMENT, grp INT, cat INT, amount DECIMAL(18,6), KEY k_grp (grp), KEY k_cat (cat))');
const rows = [];
for (let i = 1; i <= 3000; i++) rows.push([i % 10, i % 3, (i * 1.5).toFixed(6)]);
await conn.query('INSERT INTO t (grp, cat, amount) VALUES ?', [rows]);

// 1. HAVING COUNT(*) BETWEEN — groups with count in range must survive.
// With a secondary-int WHERE on a >256-row table the planner defers to the
// generic aggregation path, where eval_agg_expr must evaluate COUNT(*) per
// group inside the BETWEEN — not as NULL against the first row.
const [h1x] = await conn.query('SELECT grp, COUNT(*) AS c FROM t WHERE cat = 1 GROUP BY grp HAVING COUNT(*) BETWEEN 1 AND 1000 ORDER BY grp');
ok(h1x.length === 10 && h1x.every(r => Number(r.c) === 100), `deferred HAVING COUNT(*) BETWEEN keeps all 10 groups (got ${h1x.length}, counts ${h1x.slice(0,3).map(r=>Number(r.c))})`);
const [h1y] = await conn.query('SELECT grp, COUNT(*) AS c FROM t WHERE cat = 1 GROUP BY grp HAVING COUNT(*) BETWEEN 101 AND 1000 ORDER BY grp');
ok(h1y.length === 0, `deferred HAVING COUNT(*) BETWEEN 7-1000 drops all (got ${h1y.length})`);
const [h1] = await conn.query('SELECT grp, COUNT(*) AS c FROM t GROUP BY grp HAVING COUNT(*) BETWEEN 200 AND 400 ORDER BY grp');
ok(h1.length === 10 && h1.every(r => Number(r.c) === 300), `HAVING COUNT(*) BETWEEN keeps all 10 groups (got ${h1.length})`);
const [h1b] = await conn.query('SELECT grp, COUNT(*) AS c FROM t GROUP BY grp HAVING COUNT(*) BETWEEN 301 AND 400 ORDER BY grp');
ok(h1b.length === 0, `HAVING COUNT(*) BETWEEN 301-400 drops all (got ${h1b.length})`);
const [h1c] = await conn.query('SELECT grp, COUNT(*) AS c FROM t GROUP BY grp HAVING COUNT(*) IN (300) ORDER BY grp');
ok(h1c.length === 10, `HAVING COUNT(*) IN (300) keeps all 10 groups (got ${h1c.length})`);
const [h1d] = await conn.query("SELECT grp, COUNT(*) AS c FROM t GROUP BY grp HAVING grp LIKE '4'");
ok(h1d.length === 1 && Number(h1d[0].grp) === 4, `HAVING grp LIKE works (got ${h1d.length})`);

// 2. wide range grouping still correct (streaming path preserved)
const [h2] = await conn.query('SELECT grp, COUNT(*) AS c FROM t WHERE id BETWEEN 1 AND 999999 GROUP BY grp ORDER BY grp');
ok(h2.length === 10 && h2.every(r => Number(r.c) === 300), `wide-range GROUP BY correct (got ${h2.length} groups)`);
// narrow range still uses index path and is correct
const [h2b] = await conn.query('SELECT grp, COUNT(*) AS c FROM t WHERE id BETWEEN 1 AND 300 GROUP BY grp ORDER BY grp');
ok(h2b.length === 10 && h2b.every(r => Number(r.c) === 30), `narrow-range GROUP BY correct (got ${h2b.length})`);

// 3. const arithmetic overflow in range bounds → 1690
async function expect1690(sql, label) {
    try {
        await conn.query(sql);
        ok(false, `${label} — no error raised`);
    } catch (e) {
        ok(e.errno === 1690, `${label} (errno=${e.errno})`);
    }
}
await expect1690('SELECT * FROM t WHERE id BETWEEN 1 AND 9223372036854775807 + 1', 'BETWEEN arithmetic overflow errors 1690');
await expect1690('SELECT * FROM t WHERE id >= 0 AND id <= 9223372036854775807 + 1', 'ge/le arithmetic overflow errors 1690');
await expect1690('SELECT * FROM t WHERE id = 5 AND 9223372036854775807 + 1 > 0', 'equality probe cannot mask sibling arithmetic overflow');
await expect1690('SELECT grp, COUNT(*) FROM t WHERE id <= 9223372036854775807 + 1 AND cat = 99999 GROUP BY grp', 'empty equality probe cannot hide arithmetic overflow (grouped)');
await expect1690('SELECT * FROM t WHERE (9223372036854775807 + 1) > 0 AND cat = 99999 ORDER BY cat LIMIT 5', 'empty ordered-limit probe cannot hide arithmetic overflow');
await expect1690('SELECT * FROM t WHERE cat BETWEEN 1 AND 4 AND (9223372036854775807 + 1) > 0 ORDER BY cat LIMIT 5', 'nonempty range probe cannot hide arithmetic overflow');
await expect1690('SELECT * FROM t WHERE id = 5 AND (amount * 1) BETWEEN 0 AND 9223372036854775807 + 1', 'equality probe cannot mask overflow in BETWEEN arm');
// control: same shapes without overflow return rows
const [c1] = await conn.query('SELECT * FROM t WHERE id = 5 AND 9223372036854775807 - 1 > 0');
ok(c1.length === 1, 'non-overflow sibling equality returns the row');
const [c2] = await conn.query('SELECT * FROM t WHERE id BETWEEN 1 AND 9223372036854775807 - 1 LIMIT 1');
ok(c2.length === 1, 'non-overflow arithmetic bound returns rows');
await conn.end();
console.log(failures === 0 ? 'pr46 round: all passed' : `pr46 round: ${failures} FAILURES`);
srv.kill();
process.exit(failures ? 1 : 0);
