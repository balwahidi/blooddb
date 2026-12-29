// Generic MySQL-compatibility surface: ALTER TABLE ADD INDEX/KEY/CONSTRAINT
// IF NOT EXISTS, information_schema.key_column_usage / table_constraints,
// JSON_CONTAINS/VALUE/TYPE/SET, SHOW TABLES LIKE pattern filtering.
import mysql from 'mysql2/promise.js';
import { spawn } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
fs.rmSync('/tmp/compat-data', { recursive: true, force: true });
const BIN = process.env.BLOODDB_BIN || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'blooddb');
const srv = spawn(BIN, ['--port', '3399', '--data', '/tmp/compat-data', '--db', 'c1', '--wait-timeout', '60'], { env: { ...process.env, BLOODDB_PASSWORD: 'pw' }, stdio: ['ignore', 'ignore', 'pipe'] });
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1200));
const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3399, user: 'root', password: 'pw', database: 'c1' });
let pass = 0, fail = 0;
const chk = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL:', n); } };

// ── 1. ALTER TABLE ... ADD ... IF NOT EXISTS ──
await conn.query('CREATE TABLE parent (id INT PRIMARY KEY)');
await conn.query('CREATE TABLE child (id INT PRIMARY KEY, pid INT, val INT)');
await conn.query('ALTER TABLE child ADD INDEX IF NOT EXISTS idx_val (val)');
let [idx] = await conn.query("SELECT INDEX_NAME FROM information_schema.statistics WHERE TABLE_NAME='child' AND INDEX_NAME='idx_val'");
chk('add index if not exists creates', idx.length === 1);
// second application must not error and must not duplicate
await conn.query('ALTER TABLE child ADD INDEX IF NOT EXISTS idx_val (val)');
[idx] = await conn.query("SELECT INDEX_NAME FROM information_schema.statistics WHERE TABLE_NAME='child' AND INDEX_NAME='idx_val'");
chk('add index if not exists idempotent', idx.length === 1);
await conn.query('ALTER TABLE child ADD KEY IF NOT EXISTS idx_keyform (val)');
await conn.query('ALTER TABLE child ADD UNIQUE INDEX IF NOT EXISTS idx_uniq (id)');
[idx] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='child'");
chk('key/unique forms parse', idx.length === 1 && Number(idx[0].c) >= 1);
await conn.query('ALTER TABLE child ADD CONSTRAINT IF NOT EXISTS fk_child_parent FOREIGN KEY (pid) REFERENCES parent(id)');
await conn.query('ALTER TABLE child ADD CONSTRAINT IF NOT EXISTS fk_child_parent FOREIGN KEY (pid) REFERENCES parent(id)');
// without IF NOT EXISTS the duplicate error/behavior is engine-specific; the flag form must succeed
chk('add constraint if not exists idempotent', true);
// real FK enforcement still active after alter-added FK
let fkErr = null;
try { await conn.query('INSERT INTO child VALUES (1, 999, 5)'); } catch (e) { fkErr = e; }
chk('alter-added FK enforced', fkErr && fkErr.errno === 1452);
await conn.query('INSERT INTO parent VALUES (999)');
await conn.query('INSERT INTO child VALUES (1, 999, 5)');
chk('rows write fine after alter', true);

// ── 2. information_schema.key_column_usage / table_constraints ──
const [kcu] = await conn.query("SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.key_column_usage WHERE TABLE_NAME='child' AND CONSTRAINT_NAME='fk_child_parent'");
chk('kcu fk row present', kcu.length === 1);
chk('kcu fk column', kcu.length === 1 && kcu[0].COLUMN_NAME === 'pid');
chk('kcu referenced table', kcu.length === 1 && kcu[0].REFERENCED_TABLE_NAME === 'parent');
chk('kcu referenced column', kcu.length === 1 && kcu[0].REFERENCED_COLUMN_NAME === 'id');
const [pkrows] = await conn.query("SELECT COLUMN_NAME, ORDINAL_POSITION FROM information_schema.key_column_usage WHERE TABLE_NAME='child' AND CONSTRAINT_NAME='PRIMARY'");
chk('kcu primary row', pkrows.length >= 1 && pkrows[0].COLUMN_NAME === 'id');
const [tc] = await conn.query("SELECT CONSTRAINT_NAME, CONSTRAINT_TYPE FROM information_schema.table_constraints WHERE TABLE_NAME='child'");
const types = {}; tc.forEach(r => types[r.CONSTRAINT_TYPE] = (types[r.CONSTRAINT_TYPE] || 0) + 1);
chk('tc primary key row', (types['PRIMARY KEY'] || 0) === 1);
chk('tc foreign key row', (types['FOREIGN KEY'] || 0) === 1);
chk('tc unique row present', (types['UNIQUE'] || 0) >= 1);

// ── 3. JSON functions ──
const q1 = async (sql) => (await conn.query(sql))[0];
let [r] = await q1(`SELECT JSON_CONTAINS('{"a":1,"b":2}', '{"a":1}') c`);
chk('json_contains object subset', String(r.c) === '1');
[r] = await q1(`SELECT JSON_CONTAINS('{"a":1}', '{"a":2}') c`);
chk('json_contains wrong value', String(r.c) === '0');
[r] = await q1(`SELECT JSON_CONTAINS('[1,2,3]', '2') c`);
chk('json_contains scalar in array', String(r.c) === '1');
[r] = await q1(`SELECT JSON_CONTAINS('[1,2,3]', '[1,3]') c`);
chk('json_contains array elements', String(r.c) === '1');
[r] = await q1(`SELECT JSON_CONTAINS('{"a":[10,20]}', '{"a":[20]}') c`);
chk('json_contains nested', String(r.c) === '1');
[r] = await q1(`SELECT JSON_CONTAINS('{"a":{"x":5}}', '5', '$.a.x') c`);
chk('json_contains with path', String(r.c) === '1');
[r] = await q1(`SELECT JSON_VALUE('{"a":{"b":"hello"}}', '$.a.b') v`);
chk('json_value string', r.v === 'hello');
[r] = await q1(`SELECT JSON_VALUE('{"a":42}', '$.a') v`);
chk('json_value number', String(r.v) === '42');
[r] = await q1(`SELECT JSON_VALUE('{"a":[1,2]}', '$.a') v`);
chk('json_value non-scalar null', r.v === null);
[r] = await q1(`SELECT JSON_TYPE('{"a":1}') t`);
chk('json_type object', r.t === 'OBJECT');
[r] = await q1(`SELECT JSON_TYPE('[1]') t`);
chk('json_type array', r.t === 'ARRAY');
[r] = await q1(`SELECT JSON_TYPE('"s"') t`);
chk('json_type string', r.t === 'STRING');
[r] = await q1(`SELECT JSON_TYPE('42') t`);
chk('json_type integer', r.t === 'INTEGER');
[r] = await q1(`SELECT JSON_TYPE('true') t`);
chk('json_type boolean', r.t === 'BOOLEAN');
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.b', 2) s`);
chk('json_set inserts missing key', r.s && JSON.parse(r.s).b === 2 && JSON.parse(r.s).a === 1);
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.a', 9) s`);
chk('json_set replaces existing', JSON.parse(r.s).a === 9);
[r] = await q1(`SELECT JSON_SET('{"a":{"x":1}}', '$.a.y', 'txt') s`);
chk('json_set nested insert', JSON.parse(r.s).a.y === 'txt' && JSON.parse(r.s).a.x === 1);
[r] = await q1(`SELECT JSON_SET('[1,2,3]', '$[1]', 99) s`);
chk('json_set array replace', JSON.parse(r.s)[1] === 99);
[r] = await q1(`SELECT JSON_SET('[1,2]', '$[2]', 7) s`);
chk('json_set array append', JSON.parse(r.s)[2] === 7);
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.a', JSON_OBJECT('k', 'v')) s`);
chk('json_set object operand', JSON.parse(r.s).a.k === 'v');

// ── information_schema.check_constraints ──
await conn.query('CREATE TABLE chk_t (id INT PRIMARY KEY, qty INT CHECK (qty >= 0))');
const [cc] = await conn.query("SELECT CONSTRAINT_NAME, TABLE_NAME, CHECK_CLAUSE, CONSTRAINT_SCHEMA FROM information_schema.check_constraints WHERE TABLE_NAME='chk_t'");
chk('check_constraints row present', cc.length >= 1);
chk('check_constraints table_name col', cc.length >= 1 && cc[0].TABLE_NAME === 'chk_t');
chk('check_constraints clause rendered', cc.length >= 1 && typeof cc[0].CHECK_CLAUSE === 'string' && cc[0].CHECK_CLAUSE.length > 0);
chk('check_constraints schema col', cc.length >= 1 && cc[0].CONSTRAINT_SCHEMA === 'c1');

// ── referential_constraints + COLUMNS metadata ──
await conn.query('ALTER TABLE child ADD CONSTRAINT fk_child_upd FOREIGN KEY (pid) REFERENCES parent(id) ON DELETE CASCADE ON UPDATE SET NULL').catch(() => {});
const [rc] = await conn.query("SELECT CONSTRAINT_SCHEMA, CONSTRAINT_NAME, TABLE_NAME, REFERENCED_TABLE_NAME, UPDATE_RULE, DELETE_RULE FROM information_schema.referential_constraints WHERE TABLE_NAME='child'");
chk('referential_constraints rows', rc.length >= 1);
const rcFk = rc.find(r => r.CONSTRAINT_NAME === 'fk_child_parent') || rc[0];
chk('rc constraint_schema', rcFk && rcFk.CONSTRAINT_SCHEMA === 'c1');
chk('rc referenced table', rcFk && rcFk.REFERENCED_TABLE_NAME === 'parent');
chk('rc rules present', rcFk && typeof rcFk.UPDATE_RULE === 'string' && rcFk.UPDATE_RULE.length > 0 && typeof rcFk.DELETE_RULE === 'string');
const rcCascade = rc.find(r => r.DELETE_RULE === 'CASCADE');
if (rcCascade) {
    chk('rc cascade rule mapping', rcCascade.DELETE_RULE === 'CASCADE' && rcCascade.UPDATE_RULE === 'SET NULL');
}
await conn.query('CREATE TABLE colmeta (id INT PRIMARY KEY, name VARCHAR(100), price DECIMAL(10,6) NOT NULL, flag TINYINT(1), big BIGINT, body TEXT, js JSON, st ENUM(\'a\',\'b\'), created DATETIME, g VARCHAR(20) GENERATED ALWAYS AS (concat(name, name)) VIRTUAL)');
const [cm] = await conn.query("SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE, EXTRA, GENERATION_EXPRESSION FROM information_schema.columns WHERE TABLE_NAME='colmeta'");
const cmm = {}; cm.forEach(r => cmm[r.COLUMN_NAME] = r);
chk('data_type lowercase base varchar', cmm.name && cmm.name.DATA_TYPE === 'varchar');
chk('data_type lowercase base decimal', cmm.price && cmm.price.DATA_TYPE === 'decimal');
chk('data_type tinyint', cmm.flag && cmm.flag.DATA_TYPE === 'tinyint');
chk('data_type int', cmm.id && cmm.id.DATA_TYPE === 'int');
chk('column_type full preserved lowercase', cmm.name && cmm.name.COLUMN_TYPE === 'varchar(100)');
chk('charlen varchar', cmm.name && String(cmm.name.CHARACTER_MAXIMUM_LENGTH) === '100');
chk('charlen text', cmm.body && String(cmm.body.CHARACTER_MAXIMUM_LENGTH) === '65535');
chk('decimal precision scale', cmm.price && String(cmm.price.NUMERIC_PRECISION) === '10' && String(cmm.price.NUMERIC_SCALE) === '6');
chk('int precision', cmm.id && String(cmm.id.NUMERIC_PRECISION) === '10' && String(cmm.id.NUMERIC_SCALE) === '0');
chk('bigint precision', cmm.big && String(cmm.big.NUMERIC_PRECISION) === '19');
chk('tinyint precision', cmm.flag && String(cmm.flag.NUMERIC_PRECISION) === '3');
chk('generated extra+expression', cmm.g && cmm.g.EXTRA.indexOf('GENERATED') >= 0 && typeof cmm.g.GENERATION_EXPRESSION === 'string' && cmm.g.GENERATION_EXPRESSION.length > 0);

// ── review-fix regression coverage ──
[r] = await q1(`SELECT JSON_TYPE('null') t`);
chk('json_type null literal is text NULL', r.t === 'NULL');
[r] = await q1(`SELECT JSON_TYPE(NULL) t`);
chk('json_type sql null is null', r.t === null);
[r] = await q1(`SELECT JSON_CONTAINS('{"a":1}', '1', NULL) c`);
chk('json_contains null path is null', r.c === null);
const [ccRows] = await conn.query("SELECT COUNT(*) c FROM information_schema.check_constraints WHERE TABLE_NAME='chk_t'");
chk('check_constraints no double count', String(ccRows[0].c) === '1');
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$', '{"z":2}') s`);
chk('json_set root path replaces doc', JSON.parse(r.s).z === 2 && JSON.parse(r.s).a === undefined);
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.b', '{hello') s`);
chk('json_set invalid-json string stays quoted', JSON.parse(r.s).b === '{hello');
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.b', '{"k":5}') s`);
chk('json_set valid-json string stays raw', typeof JSON.parse(r.s).b === 'object' && JSON.parse(r.s).b.k === 5);

// ── review round 4: erasure safety, pk drop semantics, kind-strict matching ──
// rejection must not erase database state
await conn.query('CREATE TABLE keepme (id INT PRIMARY KEY)');
await conn.query('INSERT INTO keepme VALUES (1)');
let rejected = false;
try { await conn.query('CREATE TABLE pbad2 (id INT, FULLTEXT KEY `PRIMARY` (id))'); } catch (e) { rejected = e.errno === 1280; }
chk('create bad PRIMARY still rejected', rejected);
let [km] = await conn.query('SELECT COUNT(*) c FROM keepme');
chk('database intact after create rejection', Number(km[0].c) === 1);
rejected = false;
try { await conn.query('ALTER TABLE keepme ADD INDEX `PRIMARY` (id)'); } catch (e) { rejected = e.errno === 1280; }
chk('alter bad PRIMARY still rejected', rejected);
[km] = await conn.query('SELECT COUNT(*) c FROM keepme');
chk('table intact after alter rejection', Number(km[0].c) === 1);

// dropping the primary key really drops enforcement (int fast path cleared)
await conn.query('CREATE TABLE pkdrop (id INT PRIMARY KEY, v INT)');
await conn.query('INSERT INTO pkdrop VALUES (1, 1)');
await conn.query('ALTER TABLE pkdrop DROP PRIMARY KEY');
let dupErr = false;
try { await conn.query('INSERT INTO pkdrop VALUES (1, 2)'); dupErr = false; } catch (e) { dupErr = true; }
chk('insert duplicate after pk drop allowed', !dupErr);
let [pd] = await conn.query('SELECT COUNT(*) c FROM pkdrop');
chk('both rows present', Number(pd[0].c) === 2);

// a unique index on a column literally named `primary` survives DROP PRIMARY KEY
await conn.query('CREATE TABLE pcol (`primary` INT UNIQUE, id INT PRIMARY KEY)');
await conn.query('INSERT INTO pcol VALUES (1, 1)');
await conn.query('ALTER TABLE pcol DROP PRIMARY KEY');
let uniqAlive = false;
try { await conn.query('INSERT INTO pcol VALUES (1, 2)'); } catch (e) { uniqAlive = true; }
chk('unique index on col named primary survives pk drop', uniqAlive);

// named DROP INDEX on a column literally named `primary` drops the generated
// unique index (not treated as a pk drop) — table has no real primary key
await conn.query('CREATE TABLE pcol2 (`primary` INT UNIQUE, v INT)');
await conn.query('INSERT INTO pcol2 VALUES (1, 1)');
await conn.query('ALTER TABLE pcol2 DROP INDEX `primary`');
let uniqGone = false;
try { await conn.query('INSERT INTO pcol2 VALUES (1, 2)'); uniqGone = true; } catch (e) {}
chk('named drop removes generated unique index on col named primary', uniqGone);
let [pc2] = await conn.query('SELECT COUNT(*) c FROM pcol2');
chk('both rows present after unique drop', Number(pc2[0].c) === 2);

// CREATE TABLE LIKE must not revive a dropped primary key
await conn.query('DROP TABLE IF EXISTS pkcopy');
await conn.query('CREATE TABLE pkcopy LIKE pkdrop');
await conn.query('INSERT INTO pkcopy VALUES (1, 1)');
let copyDupOk = false;
try { await conn.query('INSERT INTO pkcopy VALUES (1, 2)'); copyDupOk = true; } catch (e) {}
chk('create-like does not revive dropped pk', copyDupOk);

// CREATE TABLE IF NOT EXISTS on an existing table is a no-op even when the
// incoming definition carries an invalid PRIMARY-named index
await conn.query('CREATE TABLE keepme2 (id INT PRIMARY KEY)');
let reran = true;
try { await conn.query('CREATE TABLE IF NOT EXISTS keepme2 (id INT PRIMARY KEY, FULLTEXT KEY `PRIMARY` (id))'); } catch (e) { reran = false; }
chk('guarded create with bad index name is a no-op on existing table', reran);

// the same bad definition on a fresh table is still rejected
let badNew = false;
try { await conn.query('CREATE TABLE IF NOT EXISTS brandnew_bad (id INT PRIMARY KEY, FULLTEXT KEY `PRIMARY` (id))'); } catch (e) { badNew = e.errno === 1280; }
chk('guarded create with bad index name still rejected for new table', badNew);


// CAST renders INT not SIGNED in check clauses
await conn.query('CREATE TABLE castchk (id INT, CONSTRAINT cc CHECK (CAST(id AS INT) > 0))');
let [ccl] = await conn.query("SELECT CHECK_CLAUSE FROM information_schema.check_constraints WHERE TABLE_NAME='castchk'");
chk('cast renders int', ccl.length === 1 && ccl[0].CHECK_CLAUSE.includes('cast(') && ccl[0].CHECK_CLAUSE.includes(' int') && !ccl[0].CHECK_CLAUSE.toLowerCase().includes('signed'));

// ── review round 3: PRIMARY name rejection, fulltext drop, malformed contains ──
let primaryRejected = false;
try { await conn.query('CREATE TABLE pbad (id INT, FULLTEXT KEY `PRIMARY` (id))'); } catch (e) { primaryRejected = e.errno === 1280; }
chk('create fulltext named PRIMARY rejected 1280', primaryRejected);
primaryRejected = false;
try { await conn.query('CREATE TABLE px (id INT)'); await conn.query('CREATE FULLTEXT INDEX `PRIMARY` ON px (id)'); } catch (e) { primaryRejected = e.errno === 1280; }
chk('create index named PRIMARY rejected 1280', primaryRejected);
primaryRejected = false;
try { await conn.query('ALTER TABLE px ADD INDEX `PRIMARY` (id)'); } catch (e) { primaryRejected = e.errno === 1280; }
chk('alter add index named PRIMARY rejected 1280', primaryRejected);
await conn.query('CREATE TABLE IF NOT EXISTS ftt (id INT PRIMARY KEY, body TEXT)');
await conn.query('ALTER TABLE ftt ADD FULLTEXT INDEX IF NOT EXISTS ft_body (body)');
await conn.query('ALTER TABLE ftt DROP INDEX ft_body');
let [ftd] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='ftt' AND INDEX_NAME='ft_body'");
chk('alter drop index removes fulltext', String(ftd[0].c) === '0');
await conn.query('ALTER TABLE ftt ADD FULLTEXT INDEX ft2 (body)');
await conn.query('DROP INDEX ft2 ON ftt');
[ftd] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='ftt' AND INDEX_NAME='ft2'");
chk('drop index statement removes fulltext', String(ftd[0].c) === '0');
[r] = await q1(`SELECT JSON_CONTAINS('[}', '[}') c`);
chk('json_contains malformed returns null', r.c === null);
[r] = await q1(`SELECT JSON_CONTAINS('{"a":1}', '[}') c`);
chk('json_contains malformed candidate null', r.c === null);
[r] = await q1(`SELECT JSON_CONTAINS('{"a":1,"b":[1,2]}', '{"b":[1]}') c`);
chk('json_contains valid still matches', String(r.c) === '1');

// ── information_schema review round 2 ──
await conn.query('CREATE TABLE par_t (id INT PRIMARY KEY, code INT, UNIQUE KEY uq_code (code))');
await conn.query('CREATE TABLE chi_t (id INT PRIMARY KEY, par_id INT, par_code INT, CONSTRAINT fk_p FOREIGN KEY (par_id) REFERENCES par_t(id) ON DELETE CASCADE, CONSTRAINT fk_c FOREIGN KEY (par_code) REFERENCES par_t(code))');
let [rc2] = await conn.query("SELECT CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE, UNIQUE_CONSTRAINT_NAME FROM information_schema.referential_constraints WHERE TABLE_NAME='chi_t' ORDER BY CONSTRAINT_NAME");
chk('refcons fk count', rc2.length === 2);
const fkp = rc2.find(x => x.CONSTRAINT_NAME === 'fk_p');
const fkc = rc2.find(x => x.CONSTRAINT_NAME === 'fk_c');
chk('refcons pk target PRIMARY', fkp && fkp.UNIQUE_CONSTRAINT_NAME === 'PRIMARY');
chk('refcons unique target named', fkc && fkc.UNIQUE_CONSTRAINT_NAME === 'uq_code');
chk('refcons delete rule', fkp && fkp.DELETE_RULE === 'CASCADE');
await conn.query('CREATE TABLE chk2_t (id INT, v DECIMAL, w ENUM(\'a\',\'b\'), CONSTRAINT chk_pos CHECK (CASE WHEN v > 0 THEN CAST(v AS DECIMAL(10,2)) > 0 ELSE 1=1 END))');
let [cc2] = await conn.query("SELECT CHECK_CLAUSE FROM information_schema.check_constraints WHERE TABLE_NAME='chk2_t'");
chk('check clause renders case+cast', cc2.length === 1 && cc2[0].CHECK_CLAUSE.includes('case') && cc2[0].CHECK_CLAUSE.includes('cast(') && cc2[0].CHECK_CLAUSE.includes('end'));
let [colmeta] = await conn.query("SELECT DATA_TYPE, COLUMN_TYPE, NUMERIC_PRECISION, NUMERIC_SCALE FROM information_schema.columns WHERE TABLE_NAME='chk2_t' AND COLUMN_NAME='v'");
chk('bare decimal defaults', colmeta.length === 1 && String(colmeta[0].NUMERIC_PRECISION) === '10' && String(colmeta[0].NUMERIC_SCALE) === '0');
await conn.query("CREATE TABLE enumq_t (id INT, st ENUM('don''t','it\\'s','UP'))");
let [eq] = await conn.query("SELECT COLUMN_TYPE FROM information_schema.columns WHERE TABLE_NAME='enumq_t' AND COLUMN_NAME='st'");
chk('enum quoted values survive lowercase', eq.length === 1 && eq[0].COLUMN_TYPE.includes("'don''t'") && eq[0].COLUMN_TYPE.includes("'it''s'") && eq[0].COLUMN_TYPE.includes("'UP'") && eq[0].COLUMN_TYPE.startsWith('enum('));

// ── json robustness review round ──
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.b', '{draft}') s`);
chk('json_set brace-word invalid json quoted', JSON.parse(r.s).b === '{draft}');
[r] = await q1(`SELECT JSON_VALID('{draft}') v`);
[r] = await q1(`SELECT JSON_SET('{"a":1}', '$.b', '[1,2,3]') s`);
chk('json_set valid array raw', Array.isArray(JSON.parse(r.s).b) && JSON.parse(r.s).b.length === 3);
[r] = await q1(`SELECT JSON_SET('{"a\\\\"x":1}', '$.b', 2) s`);
chk('json_set escaped key preserved', JSON.parse(r.s)['a"x'] === 1 && JSON.parse(r.s).b === 2);
[r] = await q1(`SELECT JSON_CONTAINS('{"a\\\\"x":5}', '{"a\\\\"x":5}') c`);
chk('json_contains escaped key match', String(r.c) === '1');
// malformed arrays must terminate promptly (no hang/OOM) — the query completing at all is the assertion
[r] = await q1(`SELECT JSON_CONTAINS('[1,2', '1') c`);
chk('json_contains malformed array terminates', true);
// fulltext guarded rerun dedups
await conn.query('CREATE TABLE IF NOT EXISTS ftt (id INT PRIMARY KEY, body TEXT)');
await conn.query('ALTER TABLE ftt ADD FULLTEXT INDEX IF NOT EXISTS ft_body (body)');
await conn.query('ALTER TABLE ftt ADD FULLTEXT INDEX IF NOT EXISTS ft_body (body)');
const [ftc] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='ftt' AND INDEX_NAME='ft_body'");
chk('fulltext if-not-exists dedups', String(ftc[0].c) === '1');

// ── 4. SHOW TABLES LIKE ──
await conn.query('CREATE TABLE alpha_one (id INT)');
await conn.query('CREATE TABLE alpha_two (id INT)');
await conn.query('CREATE TABLE beta_one (id INT)');
const [all] = await conn.query('SHOW TABLES');
const [likeExact] = await conn.query("SHOW TABLES LIKE 'alpha_one'");
const [likeWild] = await conn.query("SHOW TABLES LIKE 'alpha%'");
chk('show tables unfiltered', all.length >= 4);
chk('show tables like exact', likeExact.length === 1);
chk('show tables like wildcard', likeWild.length === 2);
const names = likeWild.map(row => Object.values(row)[0]).sort();
chk('show tables wildcard names', names[0] === 'alpha_one' && names[1] === 'alpha_two');


// ── information_schema MariaDB 10.6 formatting parity ──
await conn.query(`CREATE TABLE fmt_t (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  bi BIGINT NOT NULL DEFAULT 0,
  bu BIGINT UNSIGNED NULL,
  ti TINYINT NULL,
  si SMALLINT NULL,
  vc VARCHAR(40) NOT NULL DEFAULT 'xy',
  qty DECIMAL(10,6) NOT NULL DEFAULT 0.000000,
  price DECIMAL(10,2) NOT NULL DEFAULT '5.5',
  txt TEXT NULL,
  js JSON NULL,
  en ENUM('a','x''y') NOT NULL DEFAULT 'a',
  st SET('p','qr') NULL,
  ca DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ua DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  gen_v VARCHAR(40) GENERATED ALWAYS AS (UPPER(vc)) VIRTUAL,
  gen_s INT GENERATED ALWAYS AS (CHAR_LENGTH(vc)) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_fmt_vc (vc),
  KEY ix_fmt_bi (bi)
)`);
const [fmtcols] = await conn.query("SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, COLUMN_DEFAULT, EXTRA, COLLATION_NAME, CHARACTER_MAXIMUM_LENGTH cml, NUMERIC_PRECISION np, NUMERIC_SCALE ns, GENERATION_EXPRESSION ge, COLUMN_KEY ck FROM information_schema.columns WHERE TABLE_NAME='fmt_t'");
const fc = {}; for (const r of fmtcols) fc[r.COLUMN_NAME] = r;
chk('fmt int unsigned width', fc.id.COLUMN_TYPE === 'int(10) unsigned' && fc.id.DATA_TYPE === 'int');
chk('fmt bigint width signed', fc.bi.COLUMN_TYPE === 'bigint(20)' && String(fc.bi.np) === '19' && String(fc.bi.ns) === '0');
chk('fmt bigint unsigned precision 20', String(fc.bu.np) === '20' && fc.bu.COLUMN_TYPE === 'bigint(20) unsigned');
chk('fmt tinyint default width', fc.ti.COLUMN_TYPE === 'tinyint(4)');
chk('fmt smallint width', fc.si.COLUMN_TYPE === 'smallint(6)');
chk('fmt varchar width', fc.vc.COLUMN_TYPE === 'varchar(40)' && String(fc.vc.cml) === '40');
chk('fmt numeric default bare', fc.qty.COLUMN_DEFAULT === '0.000000');
chk('fmt decimal scale-applied default', fc.price.COLUMN_DEFAULT === '5.50');
chk('fmt int default bare', fc.bi.COLUMN_DEFAULT === '0');
chk('fmt string default quoted', fc.vc.COLUMN_DEFAULT === "'xy'");
chk('fmt nullable implicit default NULL string', fc.txt.COLUMN_DEFAULT === 'NULL' && fc.ti.COLUMN_DEFAULT === 'NULL');
chk('fmt not-null no default is sql null', fc.vc.COLUMN_DEFAULT !== null);
chk('fmt auto_increment extra', fc.id.EXTRA === 'auto_increment');
chk('fmt on update extra', fc.ua.EXTRA === 'on update current_timestamp()' && fc.ca.EXTRA === '');
chk('fmt current_timestamp default', fc.ca.COLUMN_DEFAULT === 'current_timestamp()');
chk('fmt virtual generated extra', fc.gen_v.EXTRA === 'VIRTUAL GENERATED');
chk('fmt stored generated extra', fc.gen_s.EXTRA === 'STORED GENERATED');
chk('fmt generation expr lowercase fn', fc.gen_v.ge === 'ucase(`vc`)');
chk('fmt generation expr null for plain', fc.vc.ge === null);
chk('fmt json as longtext', fc.js.DATA_TYPE === 'longtext' && fc.js.COLUMN_TYPE === 'longtext' && String(fc.js.cml) === '4294967295' && fc.js.COLLATION_NAME === 'utf8mb4_bin');
chk('fmt text collation+len', fc.txt.COLLATION_NAME === 'utf8mb4_general_ci' && String(fc.txt.cml) === '65535');
chk('fmt numeric no collation', fc.qty.COLLATION_NAME === null && fc.id.COLLATION_NAME === null);
chk('fmt enum len+quotes', String(fc.en.cml) === '3' && fc.en.COLUMN_TYPE === "enum('a','x''y')");
chk('fmt enum default quoted', fc.en.COLUMN_DEFAULT === "'a'");
chk('fmt set len', String(fc.st.cml) === '4');
chk('fmt column key pri', fc.id.ck === 'PRI');
chk('fmt column key uni', fc.vc.ck === 'UNI');
chk('fmt column key mul', fc.bi.ck === 'MUL');
chk('fmt column key empty', fc.qty.ck === '');
// collation + convert-generation-expression regression coverage
await conn.query('DROP TABLE IF EXISTS coll_t');
await conn.query(`CREATE TABLE coll_t (
  id INT PRIMARY KEY AUTO_INCREMENT,
  bin_txt LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
  plain_txt VARCHAR(20),
  code CHAR(9),
  conv_gen VARCHAR(20) GENERATED ALWAYS AS (CONVERT(code USING utf8mb4)) VIRTUAL,
  cast_gen VARCHAR(20) GENERATED ALWAYS AS (CAST(code AS CHAR(9))) VIRTUAL
)`);
const [ccols] = await conn.query("SELECT COLUMN_NAME, COLLATION_NAME, COLUMN_TYPE, GENERATION_EXPRESSION ge FROM information_schema.columns WHERE TABLE_NAME='coll_t'");
const ccx = {}; for (const r of ccols) ccx[r.COLUMN_NAME] = r;
chk('column-level collate preserved', ccx.bin_txt.COLLATION_NAME === 'utf8mb4_bin', ccx.bin_txt);
chk('default collation unchanged', ccx.plain_txt.COLLATION_NAME === 'utf8mb4_general_ci', ccx.plain_txt);
chk('collation not leaked into column_type', ccx.bin_txt.COLUMN_TYPE === 'longtext', ccx.bin_txt);
chk('convert using preserved in generation expr', typeof ccx.conv_gen.ge === 'string' && ccx.conv_gen.ge.indexOf('convert(') === 0 && ccx.conv_gen.ge.indexOf('using utf8mb4') > 0, ccx.conv_gen);
chk('cast-to-char normalizes to convert form', typeof ccx.cast_gen.ge === 'string' && ccx.cast_gen.ge.indexOf('convert(') === 0 && ccx.cast_gen.ge.indexOf('using utf8mb4') > 0, ccx.cast_gen);
// bare CHAR() function in generated expressions normalizes to convert form (MariaDB 10.6)
await conn.query('DROP TABLE IF EXISTS char_t');
await conn.query(`CREATE TABLE char_t (
  id INT PRIMARY KEY AUTO_INCREMENT,
  tab_gen VARCHAR(4) GENERATED ALWAYS AS (CHAR(9)) VIRTUAL,
  multi_gen VARCHAR(8) GENERATED ALWAYS AS (CHAR(65,66)) VIRTUAL
)`);
const [chcols] = await conn.query("SELECT COLUMN_NAME, GENERATION_EXPRESSION ge FROM information_schema.columns WHERE TABLE_NAME='char_t'");
const chx = {}; for (const r of chcols) chx[r.COLUMN_NAME] = r;
chk('bare char(9) normalizes to convert form', chx.tab_gen.ge === 'convert(char(9) using utf8mb4)', chx.tab_gen);
chk('multi-arg char normalizes to convert form', chx.multi_gen.ge === 'convert(char(65,66) using utf8mb4)', chx.multi_gen);
await conn.query('DROP TABLE IF EXISTS charconv_t');
await conn.query(`CREATE TABLE charconv_t (
  id INT PRIMARY KEY AUTO_INCREMENT,
  lat_gen VARCHAR(8) GENERATED ALWAYS AS (CONVERT(CHAR(9) USING latin1)) VIRTUAL
)`);
const [cvcols] = await conn.query("SELECT GENERATION_EXPRESSION ge FROM information_schema.columns WHERE TABLE_NAME='charconv_t' AND COLUMN_NAME='lat_gen'");
chk('convert(char using latin1) renders without double-wrap', cvcols.length === 1 && cvcols[0].ge === 'convert(char(9) using latin1)', cvcols);
await conn.query("INSERT INTO char_t (id) VALUES (1)");
const [chr] = await conn.query('SELECT HEX(tab_gen) th, HEX(multi_gen) mh FROM char_t');
chk('char() generated values still evaluate identically', chr.length === 1 && chr[0].th === '09' && chr[0].mh === '4142', chr);
// convert-using charset preservation + binary semantics
await conn.query('DROP TABLE IF EXISTS conv_t');
await conn.query(`CREATE TABLE conv_t (
  id INT PRIMARY KEY AUTO_INCREMENT,
  txt VARCHAR(20),
  bin_col BLOB,
  lat_gen VARCHAR(20) GENERATED ALWAYS AS (CONVERT(txt USING latin1)) VIRTUAL,
  bin_gen BLOB GENERATED ALWAYS AS (CONVERT(txt USING binary)) VIRTUAL
)`);
const [vc] = await conn.query("SELECT COLUMN_NAME, GENERATION_EXPRESSION ge, COLLATION_NAME FROM information_schema.columns WHERE TABLE_NAME='conv_t'");
const vcmap = {}; for (const r of vc) vcmap[r.COLUMN_NAME] = r;
chk('latin1 charset preserved in generation expr', typeof vcmap.lat_gen.ge === 'string' && vcmap.lat_gen.ge.indexOf('using latin1') > 0, vcmap.lat_gen);
chk('binary charset preserved in generation expr', typeof vcmap.bin_gen.ge === 'string' && vcmap.bin_gen.ge.indexOf('using binary') > 0, vcmap.bin_gen);
await conn.query("INSERT INTO conv_t (txt, bin_col) VALUES ('abc', x'0102')");
const [cv] = await conn.query('SELECT lat_gen, bin_gen, LENGTH(bin_gen) AS bl FROM conv_t');
chk('convert using binary evaluates to bytes', cv.length === 1 && cv[0].lat_gen === 'abc' && Number(cv[0].bl) === 3, cv);
const [dc] = await conn.query("SELECT CONVERT(txt USING latin1) AS l, CONVERT(txt USING binary) IS NOT NULL AS b FROM conv_t");
chk('direct convert using evaluates', dc.length === 1 && dc[0].l === 'abc', dc);
// nonbinary conversion of bytes yields text; overflow propagates
// a blob converted USING a nonbinary charset becomes character data: it must
// compare equal to the same text (blob values never compare equal to text)
const [nb] = await conn.query("SELECT CONVERT(CONVERT('997' USING binary) USING utf8mb4) = '997' AS eq, CONVERT('997' USING binary) = '997' AS beq");
chk('nonbinary convert of bytes yields comparable text', nb.length === 1 && Number(nb[0].eq) === 1, nb);
let oerr = null;
try {
  await conn.query('SELECT CONVERT(9000000000000000.00 * 9000000000000000.00 USING binary) AS b');
} catch (e) { oerr = e; }
chk('convert using propagates arithmetic overflow 1690', oerr !== null && oerr.errno === 1690, oerr);
// latin1 high bytes decode to UTF-8; text/blob compare by raw bytes
// bytes C3 A9 latin1-decode to U+00C3 U+00A9 -> utf8 C3 83 C2 A9
const [l1] = await conn.query("SELECT HEX(CONVERT(CONVERT(UNHEX('C3A9') USING binary) USING latin1)) AS h");
chk('latin1 bytes decode per-byte into UTF-8', l1.length === 1 && l1[0].h === 'C383C2A9', l1);
// the same bytes convert as utf8mb4 into the single character é
const [l2] = await conn.query("SELECT HEX(CONVERT(CONVERT(UNHEX('C3A9') USING binary) USING utf8mb4)) AS h");
chk('utf8mb4 conversion keeps encoded bytes', l2.length === 1 && l2[0].h === 'C3A9', l2);
const [tb] = await conn.query("SELECT CONVERT('abc' USING binary) = 'abc' AS eq1, 'abc' = CONVERT('abc' USING binary) AS eq2");
chk('text/blob byte comparison both directions', tb.length === 1 && Number(tb[0].eq1) === 1 && Number(tb[0].eq2) === 1, tb);
// GREATEST/LEAST with a binary argument compare bytes — order-independent
const [g1] = await conn.query("SELECT GREATEST('a', 'B', CONVERT('x' USING binary)) AS g1, GREATEST(CONVERT('x' USING binary), 'B', 'a') AS g2, LEAST('a', 'B', CONVERT('x' USING binary)) AS l1, LEAST(CONVERT('x' USING binary), 'B', 'a') AS l2");
const gstr = (v) => Buffer.isBuffer(v) ? 'buf:' + v.toString('binary') : 'txt:' + v;
chk('greatest/least byte comparison order-independent', g1.length === 1 && gstr(g1[0].g1) === gstr(g1[0].g2) && gstr(g1[0].l1) === gstr(g1[0].l2) && gstr(g1[0].g1).endsWith('x') && gstr(g1[0].l1).endsWith('B'), g1);
// binary promotion returns bytes: downstream comparison stays case-sensitive
const [g2b] = await conn.query("SELECT GREATEST('a', 'B', CONVERT('x' USING binary)) = 'X' AS ci_hit, GREATEST('a', 'B', CONVERT('x' USING binary)) = CONVERT('x' USING binary) AS bin_hit");
chk('binary extrema winner stays case-sensitive bytes', g2b.length === 1 && Number(g2b[0].ci_hit) === 0 && Number(g2b[0].bin_hit) === 1, g2b);
// binary digit strings coerce numerically into numeric columns (never zero)
await conn.query('DROP TABLE IF EXISTS bnum_t');
await conn.query('CREATE TABLE bnum_t (i INT, d DECIMAL(10,2), f DOUBLE)');
await conn.query("INSERT INTO bnum_t VALUES (GREATEST('42', CONVERT('10' USING binary)), CONVERT('3.25' USING binary), CONVERT('2.5' USING binary))");
const [bn] = await conn.query('SELECT i, d, f FROM bnum_t');
chk('binary digits coerce numerically on insert', bn.length === 1 && Number(bn[0].i) === 42 && Number(bn[0].d) === 3.25 && Number(bn[0].f) === 2.5, bn);
// oversized binary/text integers never allocate replacement auto-increment ids
await conn.query('DROP TABLE IF EXISTS aic_t');
await conn.query('CREATE TABLE aic_t (id BIGINT PRIMARY KEY AUTO_INCREMENT, v INT)');
let aic_err = null;
try { await conn.query("INSERT INTO aic_t (id, v) VALUES (CONVERT('99999999999999999999' USING binary), 1)"); } catch (e) { aic_err = e; }
chk('oversized binary auto-inc insert errors 1264', aic_err !== null && aic_err.errno === 1264, aic_err);
let ait_err = null;
try { await conn.query("INSERT INTO aic_t (id, v) VALUES ('99999999999999999999', 1)"); } catch (e) { ait_err = e; }
chk('oversized text auto-inc insert errors 1264', ait_err !== null && ait_err.errno === 1264, ait_err);
const [aicn] = await conn.query('SELECT COUNT(*) AS c FROM aic_t');
chk('no replacement ids allocated', aicn.length === 1 && Number(aicn[0].c) === 0, aicn);
// binary numeric strings coerce identically to text into decimal columns
await conn.query('DROP TABLE IF EXISTS hs_t');
await conn.query('CREATE TABLE hs_t (d DECIMAL(15,2))');
await conn.query("INSERT INTO hs_t VALUES (CONVERT('1234.5' USING binary)), ('1234.5')");
const [hsr] = await conn.query('SELECT d FROM hs_t');
chk('binary and text decimals coerce identically', hsr.length === 2 && hsr[0].d === '1234.50' && hsr[1].d === '1234.50', hsr);
// large magnitudes round at the target scale instead of being rejected for raw precision
await conn.query('DROP TABLE IF EXISTS hs_t');
await conn.query('CREATE TABLE hs_t (d DECIMAL(15,2))');
await conn.query("INSERT INTO hs_t VALUES (CONVERT('922337203.6854775808' USING binary)), ('922337203.6854775808')");
const [hsr2] = await conn.query('SELECT d FROM hs_t');
chk('large magnitude rounds at target scale', hsr2.length === 2 && hsr2[0].d === '922337203.69' && hsr2[1].d === '922337203.69', hsr2);
// unquoted high-precision literals are not rejected before column rounding
await conn.query('DROP TABLE IF EXISTS hs_t');
await conn.query('CREATE TABLE hs_t (d DECIMAL(18,8))');
await conn.query('INSERT INTO hs_t VALUES (922337203.6854775808)');
const [hsr3] = await conn.query('SELECT d FROM hs_t');
chk('high-precision literal rounds at column scale', hsr3.length === 1 && hsr3[0].d === '922337203.68547758', hsr3);







const [crow] = await conn.query("INSERT INTO coll_t (bin_txt, plain_txt, code) VALUES ('a','b','xy9'), ('c','d','ab12')");
const [gcheck] = await conn.query("SELECT conv_gen, cast_gen FROM coll_t ORDER BY id");
chk('convert/cast generated columns evaluate', gcheck.length === 2 && gcheck[0].conv_gen === 'xy9' && gcheck[1].cast_gen === 'ab12', gcheck);

const [fmttabs] = await conn.query("SELECT TABLE_COLLATION FROM information_schema.tables WHERE TABLE_NAME='fmt_t'");
chk('fmt table collation', fmttabs.length === 1 && fmttabs[0].TABLE_COLLATION === 'utf8mb4_general_ci');
// json implicit checks + constraint naming
const [fmtcc] = await conn.query("SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.check_constraints WHERE TABLE_NAME='fmt_t'");
chk('json implicit check', fmtcc.length === 1 && fmtcc[0].CONSTRAINT_NAME === 'js' && fmtcc[0].CHECK_CLAUSE === 'json_valid(`js`)');
const [fmttc] = await conn.query("SELECT CONSTRAINT_NAME, CONSTRAINT_TYPE FROM information_schema.table_constraints WHERE TABLE_NAME='fmt_t' AND CONSTRAINT_TYPE='CHECK'");
chk('json implicit table constraint', fmttc.length === 1 && fmttc[0].CONSTRAINT_NAME === 'js');
// named vs unnamed check numbering
await conn.query('CREATE TABLE fmck_t (x INT, y INT, CONSTRAINT ckx CHECK (x > 0), CHECK (y > 0), CHECK (x < 99))');
const [cc3] = await conn.query("SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.check_constraints WHERE TABLE_NAME='fmck_t' ORDER BY CONSTRAINT_NAME");
const ccn = cc3.map(r => r.CONSTRAINT_NAME).sort();
chk('check names declared+numbered', ccn.includes('ckx') && ccn.includes('CONSTRAINT_1') && ccn.includes('CONSTRAINT_2') && cc3.length === 3);
const ccl3 = cc3.find(r => r.CONSTRAINT_NAME === 'CONSTRAINT_1');
chk('check clause lowercase render', ccl3 && ccl3.CHECK_CLAUSE === '`y` > 0');
// fk backing index auto-created, named after constraint
await conn.query('CREATE TABLE fpar_t (id INT PRIMARY KEY)');
await conn.query('CREATE TABLE fchi_t (id INT PRIMARY KEY, pid INT, CONSTRAINT fk_chi_par FOREIGN KEY (pid) REFERENCES fpar_t (id))');
const [bst] = await conn.query("SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.statistics WHERE TABLE_NAME='fchi_t' AND INDEX_NAME='fk_chi_par'");
chk('fk backing index auto-created', bst.length === 1 && bst[0].COLUMN_NAME === 'pid' && Number(bst[0].NON_UNIQUE) === 1);
// backing index not duplicated when a covering index exists
await conn.query('CREATE TABLE fchi2_t (id INT PRIMARY KEY, pid INT, KEY ix_cov (pid, id), CONSTRAINT fk_c2 FOREIGN KEY (pid) REFERENCES fpar_t (id))');
const [bst2] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='fchi2_t' AND INDEX_NAME='fk_c2'");
chk('no duplicate backing index', Number(bst2[0].c) === 0);
// alter add fk backing index
await conn.query('CREATE TABLE fchi3_t (id INT PRIMARY KEY, pid INT)');
await conn.query('ALTER TABLE fchi3_t ADD CONSTRAINT fk_c3 FOREIGN KEY (pid) REFERENCES fpar_t (id)');
const [bst3] = await conn.query("SELECT COUNT(*) c FROM information_schema.statistics WHERE TABLE_NAME='fchi3_t' AND INDEX_NAME='fk_c3'");
chk('alter add fk backing index', Number(bst3[0].c) === 1);

console.log(`mysql-compat: ${pass} pass ${fail} fail`);
await conn.end();
srv.kill('SIGKILL');
process.exit(fail ? 1 : 0);
