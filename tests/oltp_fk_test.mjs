// O(1) indexed FK checks + overlay-aware indexed scans: correctness regression
import mysql from 'mysql2/promise.js';
import { spawn } from 'child_process';
import fs from 'fs';
fs.rmSync('/tmp/fk-data', { recursive: true, force: true });
const BIN = process.env.BLOODDB_BIN;
const srv = spawn(BIN, ['--port', '3399', '--data', '/tmp/fk-data', '--db', 'fkdb', '--wait-timeout', '60'], { env: { ...process.env, BLOODDB_PASSWORD: 'pw' }, stdio: ['ignore', 'ignore', 'pipe'] });
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1200));
const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3399, user: 'root', password: 'pw', database: 'fkdb' });
const conn2 = await mysql.createConnection({ host: '127.0.0.1', port: 3399, user: 'root', password: 'pw', database: 'fkdb' });
let pass = 0, fail = 0;
const chk = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

await conn.query('CREATE TABLE par (id INT PRIMARY KEY, v INT)');
await conn.query('CREATE TABLE chi (id INT PRIMARY KEY, par_id INT, KEY ix_cpi (par_id), CONSTRAINT fk_cpi FOREIGN KEY (par_id) REFERENCES par (id))');
await conn.query('INSERT INTO par VALUES (1, 10), (2, 20)');

// 1. committed parent: child referencing existing key ok, missing key 1452
await conn.query('INSERT INTO chi VALUES (1, 1)');
let e1 = null;
try { await conn.query('INSERT INTO chi VALUES (2, 999)') } catch (e) { e1 = e.errno }
chk('committed parent enforced', e1 === 1452);

// 2. uncommitted own-tx parent is visible to its own child insert
await conn.query('BEGIN');
await conn.query('INSERT INTO par VALUES (3, 30)');
let e2 = null;
try { await conn.query('INSERT INTO chi VALUES (3, 3)') } catch (e) { e2 = e.errno }
chk('own-tx uncommitted parent visible', e2 === null);
await conn.query('COMMIT');

// 3. uncommitted own-tx deleted parent rejects the child
await conn.query('BEGIN');
await conn.query('DELETE FROM par WHERE id = 1');
let e3 = null;
try { await conn.query('INSERT INTO chi VALUES (4, 1)') } catch (e) { e3 = e.errno }
chk('own-tx deleted parent enforced', e3 === 1452);
await conn.query('ROLLBACK');

// 4. concurrent tx uncommitted parent is invisible to other transactions
await conn.query('BEGIN');
await conn.query('INSERT INTO par VALUES (4, 40)');
let e4 = null;
try { await conn2.query('INSERT INTO chi VALUES (5, 4)') } catch (e) { e4 = e.errno }
chk('other-tx uncommitted parent invisible', e4 === 1452);
await conn.query('COMMIT');
let e4b = null;
try { await conn2.query('INSERT INTO chi VALUES (5, 4)') } catch (e) { e4b = e.errno }
chk('post-commit parent visible', e4b === null);

// 5. update moving the referenced key within own tx
await conn.query('INSERT INTO par VALUES (5, 50)');
await conn.query('BEGIN');
await conn.query('UPDATE par SET id = 6 WHERE id = 5');
let e5a = null, e5b = null;
try { await conn.query('INSERT INTO chi VALUES (6, 6)') } catch (e) { e5a = e.errno }
try { await conn.query('INSERT INTO chi VALUES (7, 5)') } catch (e) { e5b = e.errno }
chk('updated-into key accepted', e5a === null);
chk('updated-away key enforced', e5b === 1452);
await conn.query('ROLLBACK');

// 6. overlay-aware indexed scan: own-tx inserts/updates/deletes visible in point selects
await conn.query('CREATE TABLE pt (id INT PRIMARY KEY, g INT, KEY ix_g (g))');
await conn.query('INSERT INTO pt VALUES (1, 100), (2, 200)');
await conn.query('BEGIN');
await conn.query('INSERT INTO pt VALUES (3, 300)');
let [s1] = await conn.query('SELECT id FROM pt WHERE g = 300');
chk('tx insert visible in indexed scan', s1.length === 1 && Number(s1[0].id) === 3);
await conn.query('UPDATE pt SET g = 300 WHERE id = 1');
let [s2] = await conn.query('SELECT id FROM pt WHERE g = 300 ORDER BY id');
chk('update-into-key visible', s2.length === 2 && Number(s2[0].id) === 1);
let [s2b] = await conn.query('SELECT id FROM pt WHERE g = 100');
chk('update-away-key invisible', s2b.length === 0);
await conn.query('UPDATE pt SET g = 301 WHERE id = 3');
let [s3] = await conn.query('SELECT id FROM pt WHERE g = 301');
chk('chained overlay update visible', s3.length === 1 && Number(s3[0].id) === 3);
await conn.query('DELETE FROM pt WHERE id = 2');
let [s4] = await conn.query('SELECT id FROM pt WHERE g = 200');
chk('tx delete invisible in indexed scan', s4.length === 0);
await conn.query('ROLLBACK');
let [s5] = await conn.query('SELECT COUNT(*) c FROM pt');
chk('rollback restores base rows', Number(s5[0].c) === 2);

// autocommit sanity: point select without tx still indexed-correct
let [s6] = await conn.query('SELECT id FROM pt WHERE g = 200');
chk('autocommit indexed scan correct', s6.length === 1 && Number(s6[0].id) === 2);

// bulk seed sanity: 500 parents + 1500 children complete quickly with FK checks on
await conn.query('CREATE TABLE p2 (id INT PRIMARY KEY)');
await conn.query('CREATE TABLE c2 (id INT PRIMARY KEY, pid INT, KEY ix_p2 (pid), CONSTRAINT fk_p2 FOREIGN KEY (pid) REFERENCES p2 (id))');
const t0 = Date.now();
let rows = [];
for (let i = 1; i <= 500; i++) rows.push(`(${i})`);
await conn.query(`INSERT INTO p2 VALUES ${rows.join(',')}`);
rows = [];
for (let i = 1; i <= 1500; i++) rows.push(`(${i},${(i % 500) + 1})`);
await conn.query(`INSERT INTO c2 VALUES ${rows.join(',')}`);
const dt = Date.now() - t0;
chk('bulk fk seed fast', dt < 2000);
console.log('bulk fk seed ms:', dt);


// decimal ref columns: distinct values past scale 6 must not false-positive
// through the rounded index-key encoding
await conn.query('CREATE TABLE dp2 (id INT PRIMARY KEY, dc DECIMAL(20,8), KEY ix_dc2 (dc))');
await conn.query('CREATE TABLE dc2 (id INT PRIMARY KEY, ref DECIMAL(20,8), KEY ix_ref2 (ref), CONSTRAINT fk_ref2 FOREIGN KEY (ref) REFERENCES dp2 (dc))');
await conn.query("INSERT INTO dp2 VALUES (1, 1.00000002)");
let ed1 = null;
try { await conn.query("INSERT INTO dc2 VALUES (1, 1.00000001)") } catch (e) { ed1 = e.errno }
chk('decimal near-value correctly rejected', ed1 === 1452);
let ed2 = null;
try { await conn.query("INSERT INTO dc2 VALUES (2, 1.00000002)") } catch (e) { ed2 = e.errno }
chk('decimal exact value accepted', ed2 === null);

// datetime ref columns fall back cleanly and enforce correctly
await conn.query('CREATE TABLE dt1 (id INT PRIMARY KEY, ts DATETIME, KEY ix_ts (ts))');
await conn.query('CREATE TABLE dt2 (id INT PRIMARY KEY, ref DATETIME, KEY ix_refdt (ref), CONSTRAINT fk_refdt FOREIGN KEY (ref) REFERENCES dt1 (ts))');
await conn.query("INSERT INTO dt1 VALUES (1, '2026-12-29 10:00:00')");
let ed3 = null;
try { await conn.query("INSERT INTO dt2 VALUES (1, '2026-12-29 10:00:00')") } catch (e) { ed3 = e.errno }
chk('datetime exact match accepted', ed3 === null);
let ed4 = null;
try { await conn.query("INSERT INTO dt2 VALUES (2, '2026-12-29 11:00:00')") } catch (e) { ed4 = e.errno }
chk('datetime mismatch enforced', ed4 === 1452);

// float probe against decimal ref column: scan fallback keeps exact semantics
await conn.query('CREATE TABLE fl1 (id INT PRIMARY KEY, dc DECIMAL(10,2), KEY ix_fl1 (dc))');
await conn.query("INSERT INTO fl1 VALUES (1, 1.50)");
const [fr1] = await conn.query('SELECT id FROM fl1 WHERE dc = CAST(1.5 AS DOUBLE)');
chk('float probe on decimal column correct', fr1.length === 1);


// range scans inside a tx that touched the table must still see overlay rows
await conn.query('CREATE TABLE rg1 (id INT PRIMARY KEY, g INT, KEY ix_g1 (g))');
await conn.query('INSERT INTO rg1 VALUES (1, 5), (2, 10)');
await conn.query('BEGIN');
await conn.query('INSERT INTO rg1 VALUES (3, 7)');
const [rr1] = await conn.query('SELECT id FROM rg1 WHERE g >= 5 AND g <= 8 ORDER BY id');
chk('range scan sees tx-inserted row', rr1.length === 2 && Number(rr1[0].id) === 1 && Number(rr1[1].id) === 3);
// and a range update must not overwrite uncommitted changes with stale rows
await conn.query('UPDATE rg1 SET g = g + 100 WHERE id = 3');
await conn.query('UPDATE rg1 SET g = g + 1 WHERE g >= 5 AND g <= 200');
const [rr2] = await conn.query('SELECT g FROM rg1 WHERE id = 3');
chk('range update preserves overlay state', Number(rr2[0].g) === 108);
await conn.query('ROLLBACK');

// huge decimals whose scale-6 normalization overflows: stored/probe keys consistent
await conn.query('CREATE TABLE hd1 (id INT PRIMARY KEY, dc DECIMAL(20,2), KEY ix_hd1 (dc))');
await conn.query('CREATE TABLE hd2 (id INT PRIMARY KEY, ref DECIMAL(20,2), KEY ix_hd2 (ref), CONSTRAINT fk_hd2 FOREIGN KEY (ref) REFERENCES hd1 (dc))');
await conn.query("INSERT INTO hd1 VALUES (1, 999999999999999.99)");
let eh1 = null;
try { await conn.query("INSERT INTO hd2 VALUES (1, 999999999999999.99)") } catch (e) { eh1 = e.errno }
chk('huge decimal exact fk accepted', eh1 === null);
let eh2 = null;
try { await conn.query("INSERT INTO hd2 VALUES (2, 999999999999999.98)") } catch (e) { eh2 = e.errno }
chk('huge decimal mismatch enforced', eh2 === 1452);
const [hr1] = await conn.query("SELECT id FROM hd1 WHERE dc = 999999999999999.99");
chk('huge decimal point lookup hit', hr1.length === 1);

console.log(`oltp-fk: ${pass} pass ${fail} fail`);
await conn.end();
await conn2.end();
srv.kill('SIGKILL');
process.exit(fail ? 1 : 0);
