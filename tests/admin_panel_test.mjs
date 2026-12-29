// End-to-end verification suite for the BloodDB phpMyAdmin-style Web Admin Panel.
// Spawns a real ./blooddb binary and the admin HTTP server, exercising auth,
// CSRF, path-traversal protection, DB/table/column/index/row CRUD, SQL console,
// SQL/CSV/JSON export & import, diagnostics, checkpoint, and online backup.
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createAdminServer } from '../admin/server.mjs';
import { buildCreateTableSql, hasExplicitTxControl } from '../admin/lib/sql.mjs';

const BIN = process.env.BLOODDB_BIN || path.resolve(process.cwd(), 'blooddb');
const DB_PORT = 23100 + Math.floor(Math.random() * 400);
const DB_USER = 'root';
const DB_PASS = 'admin-panel-e2e-secret';

const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'blooddb-admin-e2e-'));
const DATA_DIR = path.join(RUN_DIR, 'data');
const BACKUP_ROOT = path.join(RUN_DIR, 'backups');
fs.mkdirSync(DATA_DIR, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    console.error(`[FAIL] ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => {
      s.end();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

async function startBloodDb() {
  const proc = spawn(BIN, ['--port', String(DB_PORT), '--data', DATA_DIR, '--db', 'starter'], {
    env: { ...process.env, BLOODDB_USER: DB_USER, BLOODDB_PASSWORD: DB_PASS },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (c) => (stderr += c.toString()));
  for (let i = 0; i < 2000; i++) {
    if (proc.exitCode !== null) throw new Error(`blooddb exited early (${proc.exitCode}): ${stderr}`);
    if (await portOpen(DB_PORT)) return proc;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`blooddb did not open port ${DB_PORT}: ${stderr}`);
}

let dbProc = null;
let adminServer = null;

try {
  dbProc = await startBloodDb();
  check('BloodDB binary starts', true);

  adminServer = createAdminServer({
    defaultDbHost: '127.0.0.1',
    defaultDbPort: DB_PORT,
    defaultDbUser: DB_USER,
    backupRoot: BACKUP_ROOT,
  });
  await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  const adminPort = adminServer.address().port;
  const baseUrl = `http://127.0.0.1:${adminPort}`;
  check('Admin server starts', adminPort > 0);

  let cookie = '';
  async function req(method, urlPath, body = null, { csrf = true, withCookie = true } = {}) {
    const headers = {};
    if (csrf && method !== 'GET' && method !== 'HEAD') headers['X-BloodDB-Admin'] = '1';
    if (withCookie && cookie) headers['Cookie'] = cookie;
    const opts = { method, headers };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(`${baseUrl}${urlPath}`, opts);
    const setCookie = resp.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/blooddb_admin_sid=([^;]*)/);
      if (m) cookie = m[1] ? `blooddb_admin_sid=${m[1]}` : '';
    }
    const ct = resp.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await resp.json() : await resp.text();
    return { status: resp.status, headers: resp.headers, data };
  }

  // 1. Static assets & path traversal protection
  const html = await req('GET', '/', null, { withCookie: false });
  check('GET / serves index.html with CSP & nosniff',
    html.status === 200 &&
    html.data.includes('BloodDB Admin') &&
    html.headers.get('x-content-type-options') === 'nosniff' &&
    Boolean(html.headers.get('content-security-policy')),
  );
  const trav1 = await req('GET', '/../server.mjs', null, { withCookie: false });
  const trav2 = await req('GET', '/%2e%2e/server.mjs', null, { withCookie: false });
  check('Static path traversal blocked (403/404, no leak)',
    (trav1.status === 403 || trav1.status === 404) &&
    (trav2.status === 403 || trav2.status === 404) &&
    !String(JSON.stringify(trav1.data)).includes('createAdminServer') &&
    !String(JSON.stringify(trav2.data)).includes('createAdminServer'),
    `statuses=${trav1.status},${trav2.status}`,
  );

  // 2. Fail-closed auth & CSRF enforcement
  const unauth = await req('GET', '/api/databases', null, { withCookie: false });
  check('Unauthenticated /api/databases returns 401', unauth.status === 401);

  const noCsrf = await req('POST', '/api/login', { user: DB_USER, password: DB_PASS }, { csrf: false, withCookie: false });
  check('Missing X-BloodDB-Admin header returns 403', noCsrf.status === 403);

  const badLogin = await req('POST', '/api/login', { user: DB_USER, password: 'wrong-password' }, { withCookie: false });
  check('Wrong DB password rejected with generic 401',
    badLogin.status === 401 && badLogin.data.error === 'Authentication failed',
    JSON.stringify(badLogin.data),
  );

  // SSRF guard: custom host/port rejected by default
  const ssrfAttempt = await req('POST', '/api/login', {
    host: '169.254.169.254',
    port: 80,
    user: DB_USER,
    password: DB_PASS,
  }, { withCookie: false });
  check('SSRF custom host/port rejected with 403 by default', ssrfAttempt.status === 403);

  // Malformed percent-encoded Cookie must not crash with 500
  const badCookieResp = await fetch(`${baseUrl}/api/me`, {
    headers: { Cookie: 'x=%E0%A4%A; blooddb_admin_sid=%E0%A4%A' },
  });
  check('Malformed Cookie header returns 401 (no URIError 500)', badCookieResp.status === 401, `status=${badCookieResp.status}`);

  // SQL export DEFAULT clause preservation unit check
  const ddlWithDefaults = buildCreateTableSql(
    'sample_defaults',
    [
      { name: 'id', type: 'INT', nullable: false, extra: 'auto_increment', defaultValue: null },
      { name: 'status', type: 'VARCHAR(20)', nullable: false, extra: '', defaultValue: 'active' },
      { name: 'balance', type: 'DECIMAL(18,2)', nullable: false, extra: '', defaultValue: '0.00' },
    ],
    [{ name: 'PRIMARY', unique: true, columns: ['id'] }],
  );
  check('buildCreateTableSql emits DEFAULT clauses',
    ddlWithDefaults.includes("DEFAULT 'active'") && ddlWithDefaults.includes('DEFAULT 0.00'),
    ddlWithDefaults,
  );

  const goodLogin = await req('POST', '/api/login', {
    host: '127.0.0.1',
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASS,
  }, { withCookie: false });
  const scHeader = goodLogin.headers.get('set-cookie') || '';
  check('Valid login succeeds & sets HttpOnly SameSite=Strict cookie',
    goodLogin.status === 200 &&
    goodLogin.data.ok === true &&
    scHeader.includes('HttpOnly') &&
    scHeader.includes('SameSite=Strict') &&
    Boolean(cookie),
  );

  // 3. Server status & variables
  const st = await req('GET', '/api/status');
  check('/api/status returns SHOW STATUS & GLOBAL/SESSION variables',
    st.status === 200 &&
    st.data.status.Uptime !== undefined &&
    st.data.status.Memory_rss_bytes !== undefined &&
    st.data.globalVariables.version !== undefined &&
    st.data.sessionVariables.autocommit !== undefined,
  );

  // 4. Database CRUD
  const cdb = await req('POST', '/api/databases', { name: 'admin_test_db' });
  check('CREATE DATABASE via API', cdb.status === 201 && cdb.data.ok);

  const dbs = await req('GET', '/api/databases');
  check('SHOW DATABASES lists admin_test_db',
    dbs.status === 200 && dbs.data.databases.some((d) => d.name === 'admin_test_db'),
  );

  // 5. Table DDL: CREATE TABLE, structure, ADD/MODIFY/DROP COLUMN, CREATE/DROP INDEX
  const ctbl = await req('POST', '/api/databases/admin_test_db/tables', {
    name: 'accounts',
    columns: [
      { name: 'id', type: 'INT', nullable: false, primaryKey: true, autoIncrement: true },
      { name: 'code', type: 'VARCHAR(32)', nullable: false, unique: true },
      { name: 'balance', type: 'DECIMAL(18,2)', nullable: false, defaultValue: '0.00' },
      { name: 'note', type: 'TEXT', nullable: true },
    ],
  });
  check('CREATE TABLE via visual builder API', ctbl.status === 201 && ctbl.data.ok, JSON.stringify(ctbl.data));

  const addCol = await req('POST', '/api/databases/admin_test_db/tables/accounts/columns', {
    name: 'status',
    type: 'VARCHAR(20)',
    nullable: false,
    defaultValue: 'active',
  });
  check('ALTER TABLE ADD COLUMN', addCol.status === 201 && addCol.data.ok);

  const modCol = await req('PUT', '/api/databases/admin_test_db/tables/accounts/columns/status', {
    type: 'VARCHAR(40)',
    nullable: true,
  });
  check('ALTER TABLE MODIFY COLUMN', modCol.status === 200 && modCol.data.ok);

  const addIdx = await req('POST', '/api/databases/admin_test_db/tables/accounts/indexes', {
    name: 'idx_status',
    unique: false,
    columns: ['status'],
  });
  check('CREATE INDEX via API', addIdx.status === 201 && addIdx.data.ok);

  const struct = await req('GET', '/api/databases/admin_test_db/tables/accounts/structure');
  check('Structure endpoint returns exact types, PK, and index',
    struct.status === 200 &&
    struct.data.columns.length === 5 &&
    struct.data.primaryKey.includes('id') &&
    struct.data.columns.find((c) => c.name === 'balance')?.type.toUpperCase().includes('DECIMAL') &&
    struct.data.indexes.some((i) => i.name === 'idx_status'),
    JSON.stringify(struct.data),
  );

  const dropIdx = await req('DELETE', '/api/databases/admin_test_db/tables/accounts/indexes/idx_status');
  check('DROP INDEX via API', dropIdx.status === 200 && dropIdx.data.ok);

  const dropCol = await req('DELETE', '/api/databases/admin_test_db/tables/accounts/columns/status');
  check('ALTER TABLE DROP COLUMN', dropCol.status === 200 && dropCol.data.ok);

  // 6. Row CRUD: Insert, Browse (filter + sort + pagination + exact DECIMAL), Update, Delete
  const ins1 = await req('POST', '/api/databases/admin_test_db/tables/accounts/rows', {
    values: { code: 'ACC-100', balance: '123456.78', note: 'Primary treasury' },
  });
  const ins2 = await req('POST', '/api/databases/admin_test_db/tables/accounts/rows', {
    values: { code: 'ACC-200', balance: '9999999.95', note: null },
  });
  const ins3 = await req('POST', '/api/databases/admin_test_db/tables/accounts/rows', {
    values: { code: 'ACC-300', balance: '50.25', note: 'Petty cash' },
  });
  check('INSERT rows with AUTO_INCREMENT, DECIMAL, and NULL',
    ins1.status === 201 && ins2.status === 201 && ins3.status === 201,
  );

  const browse = await req('GET', '/api/databases/admin_test_db/tables/accounts/rows?sortBy=code&sortDir=desc&page=1&pageSize=2');
  check('Browse rows with sorting & pagination preserves exact DECIMAL',
    browse.status === 200 &&
    browse.data.totalRows === 3 &&
    browse.data.rows.length === 2 &&
    browse.data.rows[0].code === 'ACC-300' &&
    String(browse.data.rows[1].balance) === '9999999.95' &&
    browse.data.rows[1].note === null,
    JSON.stringify(browse.data.rows),
  );

  const nullFilter = await req('GET', '/api/databases/admin_test_db/tables/accounts/rows?searchCol=note&searchOp=IS+NULL');
  check('Browse filter IS NULL works', nullFilter.status === 200 && nullFilter.data.totalRows === 1 && nullFilter.data.rows[0].code === 'ACC-200');

  const likeFilter = await req('GET', '/api/databases/admin_test_db/tables/accounts/rows?searchCol=note&searchOp=LIKE&searchVal=treasury');
  check('Browse filter LIKE works', likeFilter.status === 200 && likeFilter.data.totalRows === 1 && likeFilter.data.rows[0].code === 'ACC-100');

  const row1Id = likeFilter.data.rows[0].id;
  const upd = await req('PUT', '/api/databases/admin_test_db/tables/accounts/rows', {
    key: { id: row1Id },
    values: { balance: '250000.50', note: null },
  });
  check('UPDATE row by PK', upd.status === 200 && upd.data.affectedRows === 1);

  const afterUpd = await req('GET', `/api/databases/admin_test_db/tables/accounts/rows?searchCol=id&searchOp=%3D&searchVal=${row1Id}`);
  check('Updated DECIMAL and NULL persisted',
    afterUpd.data.rows[0].balance === '250000.50' && afterUpd.data.rows[0].note === null,
  );

  // 7. SQL Console (multi-statement + transactional rollback on error)
  const sqlOk = await req('POST', '/api/sql', {
    database: 'admin_test_db',
    sql: "INSERT INTO accounts (code, balance, note) VALUES ('ACC-400', 10.00, 'sql'); SELECT COUNT(*) AS c, SUM(balance) AS s FROM accounts;",
  });
  check('SQL console multi-statement returns per-statement results',
    sqlOk.status === 200 &&
    sqlOk.data.ok === true &&
    sqlOk.data.results.length === 2 &&
    Number(sqlOk.data.results[1].rows[0].c) === 4 &&
    String(sqlOk.data.results[1].rows[0].s) === '10250060.70',
    JSON.stringify(sqlOk.data),
  );

  const sqlRollback = await req('POST', '/api/sql', {
    database: 'admin_test_db',
    inTransaction: true,
    sql: "INSERT INTO accounts (code, balance, note) VALUES ('ACC-500', 1.00, 'rolled'); INSERT INTO accounts (code, balance, note) VALUES ('ACC-100', 1.00, 'dup-err');",
  });
  const countAfterRb = await req('POST', '/api/sql', {
    database: 'admin_test_db',
    sql: 'SELECT COUNT(*) AS c FROM accounts',
  });
  check('SQL console inTransaction rolls back on error',
    sqlRollback.status === 200 &&
    sqlRollback.data.ok === false &&
    sqlRollback.data.rolledBack === true &&
    Number(countAfterRb.data.results[0].rows[0].c) === 4,
  );

  // 8. Export (SQL, CSV, JSON) + Full DB SQL Export + Import Round-Trip
  const expSql = await req('GET', '/api/databases/admin_test_db/tables/accounts/export?format=sql');
  const expCsv = await req('GET', '/api/databases/admin_test_db/tables/accounts/export?format=csv');
  const expJson = await req('GET', '/api/databases/admin_test_db/tables/accounts/export?format=json');
  check('Table export SQL / CSV / JSON',
    expSql.status === 200 && expSql.data.includes('CREATE TABLE') && expSql.data.includes('ACC-100') &&
    expCsv.status === 200 && expCsv.data.includes('id,code,balance,note') &&
    expJson.status === 200 && Array.isArray(expJson.data) && expJson.data.length === 4,
  );

  await req('POST', '/api/databases', { name: 'admin_import_db' });
  const imp = await req('POST', '/api/databases/admin_import_db/import', { sql: expSql.data });
  const impCheck = await req('GET', '/api/databases/admin_import_db/tables/accounts/rows');
  check('SQL export -> import round-trip reproduces exact rows',
    imp.status === 200 && imp.data.ok && impCheck.data.totalRows === 4,
  );

  // 8b. Regression tests for Devin Review threads (#1, #2, #4, #6, #7, #8, #11)
  // (#1) Transactional SQL console rejects DDL / explicit tx control before executing
  const txDdl = await req('POST', '/api/sql', {
    database: 'admin_test_db',
    inTransaction: true,
    sql: 'DROP TABLE accounts; SELECT 1 FROM missing_table;',
  });
  const accStillThere = await req('GET', '/api/databases/admin_test_db/tables/accounts/rows');
  check('SQL console inTransaction rejects DDL before running (#1)',
    txDdl.status === 400 && accStillThere.status === 200 && accStillThere.data.totalRows === 4,
    `status=${txDdl.status}`,
  );

  // (#2) Keyless table rejects row PUT/DELETE and reports editableKeyColumns=null
  await req('POST', '/api/sql', {
    database: 'admin_test_db',
    sql: "CREATE TABLE keyless_t (label VARCHAR(32)); INSERT INTO keyless_t VALUES ('ABC'), ('abc');",
  });
  const klBrowse = await req('GET', '/api/databases/admin_test_db/tables/keyless_t/rows');
  const klDel = await req('DELETE', '/api/databases/admin_test_db/tables/keyless_t/rows', { key: { label: 'abc' } });
  const klUpd = await req('PUT', '/api/databases/admin_test_db/tables/keyless_t/rows', {
    key: { label: 'abc' },
    values: { label: 'xyz' },
  });
  check('Keyless table disables row edit/delete and returns 400 (#2)',
    klBrowse.status === 200 && klBrowse.data.editableKeyColumns === null && klDel.status === 400 && klUpd.status === 400,
    `browse=${klBrowse.status} del=${klDel.status} upd=${klUpd.status}`,
  );

  // (#4) Binary BLOB preserved as hex without UTF-8 corruption in SQL/CSV export & browse JSON
  const { formatTableSqlExport, formatCsv } = await import('../admin/lib/sql.mjs');
  const rawBinBuf = Buffer.from([0xff, 0x00, 0xfe]);
  const binUnitSql = formatTableSqlExport(
    'bin_t',
    [{ name: 'id', type: 'INT', nullable: false }, { name: 'payload', type: 'BLOB', nullable: true }],
    [{ name: 'PRIMARY', unique: true, columns: ['id'] }],
    [{ id: 1, payload: rawBinBuf }],
  );
  const binUnitCsv = formatCsv(['id', 'payload'], [{ id: 1, payload: rawBinBuf }]);
  await req('POST', '/api/sql', {
    database: 'admin_test_db',
    sql: 'CREATE TABLE bin_t (id INT PRIMARY KEY, payload BLOB);',
  });
  const binIns = await req('POST', '/api/databases/admin_test_db/tables/bin_t/rows', {
    values: { id: 1, payload: { __blooddb_binary: true, hex: 'deadbeef' } },
  });
  const binBrowse = await req('GET', '/api/databases/admin_test_db/tables/bin_t/rows');
  const binSql = await req('GET', '/api/databases/admin_test_db/tables/bin_t/export?format=sql');
  check('Binary BLOB preserved as hex in browse JSON & SQL/CSV export (#4)',
    binUnitSql.includes("X'ff00fe'") &&
    !binUnitSql.includes('\ufffd') &&
    binUnitCsv.includes('0xff00fe') &&
    binIns.status === 201 &&
    binBrowse.data.rows[0].payload?.__blooddb_binary === true &&
    typeof binBrowse.data.rows[0].payload?.hex === 'string' &&
    binSql.status === 200 &&
    binSql.data.includes(`X'${binBrowse.data.rows[0].payload.hex}'`),
    JSON.stringify(binBrowse.data.rows[0]),
  );

  // (#6) MODIFY COLUMN preserves AUTO_INCREMENT when omitted
  const modId = await req('PUT', '/api/databases/admin_test_db/tables/accounts/columns/id', {
    type: 'BIGINT',
    nullable: false,
  });
  const afterModStruct = await req('GET', '/api/databases/admin_test_db/tables/accounts/structure');
  const idCol = afterModStruct.data.columns.find((c) => c.name === 'id');
  check('MODIFY COLUMN preserves AUTO_INCREMENT when not overridden (#6)',
    modId.status === 200 && idCol && idCol.extra.toLowerCase().includes('auto_increment'),
    JSON.stringify(idCol),
  );

  // (#7) Unscoped server SQL console does not inherit prior USE db
  const unscopedSql = await req('POST', '/api/sql', {
    database: null,
    sql: 'SELECT * FROM accounts;',
  });
  check('Unscoped server SQL console does not inherit prior USE db (#7)',
    unscopedSql.status === 200 && unscopedSql.data.ok === false,
    JSON.stringify(unscopedSql.data),
  );

  // (#8) Portable full DB export imports into a different DB & rejects USE redirects
  const fullDump = await req('GET', '/api/databases/admin_test_db/export');
  await req('POST', '/api/databases', { name: 'admin_clone_db' });
  const cloneImp = await req('POST', '/api/databases/admin_clone_db/import', { sql: fullDump.data });
  const cloneRows = await req('GET', '/api/databases/admin_clone_db/tables/accounts/rows');
  const badUseImp = await req('POST', '/api/databases/admin_clone_db/import', {
    sql: 'USE admin_test_db; DROP TABLE accounts;',
  });
  check('Portable DB dump imports into target DB & scoped import rejects USE (#8)',
    fullDump.status === 200 &&
    !fullDump.data.includes('USE `admin_test_db`') &&
    cloneImp.status === 200 &&
    cloneImp.data.ok &&
    cloneRows.data.totalRows === 4 &&
    badUseImp.status === 400,
    `clone=${cloneImp.status}/${cloneImp.data.ok} rows=${cloneRows.data?.totalRows} badUse=${badUseImp.status}`,
  );
  await req('DELETE', '/api/databases/admin_clone_db');

  // (#12) Global autocommit=0 & explicit tx control across SQL console and import
  await req('POST', '/api/databases/admin_test_db/tables', {
    name: 'ac_test',
    columns: [
      { name: 'id', type: 'INT', primaryKey: true, nullable: false },
      { name: 'label', type: 'VARCHAR(32)', nullable: false },
    ],
  });
  let acConsoleOk = false;
  let acConsoleWriteOk = false;
  let acImportRollbackOk = false;
  let acImportUnfinishedBeginOk = false;
  let acImportCommitOk = false;
  let acImportContinueOnErrOk = false;
  let acExtraOk = false;
  try {
    await req('POST', '/api/sql', { sql: 'SET GLOBAL autocommit = 0' });
    // Explicit ROLLBACK in console discards writes when global autocommit=0
    const conRb = await req('POST', '/api/sql', {
      database: 'admin_test_db',
      sql: "INSERT INTO ac_test (id, label) VALUES (42, 'console_rb'); ROLLBACK;",
      inTransaction: false,
    });
    const afterConRb = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    acConsoleOk = conRb.status === 200 && conRb.data.ok && afterConRb.data.totalRows === 0;

    // Plain unwrapped console write without tx control persists even when global autocommit=0
    const conWrite = await req('POST', '/api/sql', {
      database: 'admin_test_db',
      sql: "INSERT INTO ac_test (id, label) VALUES (50, 'console_ok');",
      inTransaction: false,
    });
    const afterConWrite = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    acConsoleWriteOk = conWrite.status === 200 && conWrite.data.ok &&
      afterConWrite.data.totalRows === 1 && String(afterConWrite.data.rows[0].id) === '50';

    // Explicit ROLLBACK in import discards writes
    const impRb = await req('POST', '/api/databases/admin_test_db/import', {
      sql: "INSERT INTO ac_test (id, label) VALUES (43, 'import_rb'); ROLLBACK;",
    });
    const afterImpRb = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    acImportRollbackOk = impRb.status === 200 && impRb.data.ok && afterImpRb.data.totalRows === 1;

    // Unfinished BEGIN without COMMIT in import is rolled back (not auto-committed)
    const impUnfinished = await req('POST', '/api/databases/admin_test_db/import', {
      sql: "START TRANSACTION; INSERT INTO ac_test (id, label) VALUES (44, 'unfinished_tx');",
    });
    const afterUnfinished = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    acImportUnfinishedBeginOk = impUnfinished.status === 200 && impUnfinished.data.ok && afterUnfinished.data.totalRows === 1;

    // Panel-style dump without explicit COMMIT persists under global autocommit=0
    const impCommit = await req('POST', '/api/databases/admin_test_db/import', {
      sql: "INSERT INTO ac_test (id, label) VALUES (100, 'import_ok');",
    });
    const afterImpCommit = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    acImportCommitOk = impCommit.status === 200 && impCommit.data.ok && afterImpCommit.data.totalRows === 2;

    // Continue-on-error import under global autocommit=0 persists successful writes despite a failing middle statement
    const impCont = await req('POST', '/api/databases/admin_test_db/import', {
      sql: [
        "INSERT INTO ac_test (id, label) VALUES (201, 'ok_1');",
        "INSERT INTO ac_test (id, label) VALUES (100, 'dup_pk_fail');",
        "INSERT INTO ac_test (id, label) VALUES (202, 'ok_3');",
      ].join('\n'),
      stopOnError: false,
    });
    const afterCont = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    const ids = new Set((afterCont.data.rows || []).map((r) => String(r.id)));
    acImportContinueOnErrOk = impCont.status === 200 && impCont.data.succeeded === 2 && impCont.data.failed === 1 &&
      ids.has('201') && ids.has('202') && !ids.has('44');

    // User variable SET @label = 'autocommit' must NOT trigger tx-control mode (row persists)
    const impUserVar = await req('POST', '/api/databases/admin_test_db/import', {
      sql: "SET @label = 'autocommit'; INSERT INTO ac_test (id, label) VALUES (205, @label);",
    });
    // Indirect rollback via SET STATEMENT ... FOR ROLLBACK must discard row 45
    const conSetStmtRb = await req('POST', '/api/sql', {
      database: 'admin_test_db',
      sql: "INSERT INTO ac_test (id, label) VALUES (45, 'indirect_rb'); SET STATEMENT max_statement_time = 5 FOR ROLLBACK;",
      inTransaction: false,
    });
    const afterExtra = await req('GET', '/api/databases/admin_test_db/tables/ac_test/rows');
    const extraIds = new Set((afterExtra.data.rows || []).map((r) => String(r.id)));
    acExtraOk = impUserVar.status === 200 && impUserVar.data.ok && extraIds.has('205') &&
      conSetStmtRb.status === 200 && conSetStmtRb.data.ok && !extraIds.has('45') &&
      hasExplicitTxControl(['EXECUTE p']) === true &&
      hasExplicitTxControl(['SET STATEMENT max_statement_time = 5 FOR ROLLBACK']) === true &&
      hasExplicitTxControl(['SET STATEMENT max_statement_time = 5 FOR INSERT INTO t VALUES (1)']) === false &&
      hasExplicitTxControl(['SET STATEMENT max_statement_time=(5)FOR INSERT INTO t VALUES (1)']) === false &&
      hasExplicitTxControl(['SET STATEMENT max_statement_time=(5)FOR(SELECT 1)']) === false &&
      hasExplicitTxControl(['SET STATEMENT max_statement_time=(5)FOR ROLLBACK']) === true &&
      hasExplicitTxControl(["SET @label = 'autocommit'"]) === false &&
      hasExplicitTxControl(['SET x = 1, @@SESSION.autocommit = 0']) === true;
  } finally {
    await req('POST', '/api/sql', { sql: 'SET GLOBAL autocommit = 1' });
    await req('DELETE', '/api/databases/admin_test_db/tables/ac_test');
  }
  check('Global autocommit=0 & tx control: console/import write, ROLLBACK, SET STATEMENT, EXECUTE, user vars & continue-on-error',
    acConsoleOk && acConsoleWriteOk && acImportRollbackOk && acImportUnfinishedBeginOk && acImportCommitOk && acImportContinueOnErrOk && acExtraOk,
    `conRb=${acConsoleOk} conW=${acConsoleWriteOk} impRb=${acImportRollbackOk} unfin=${acImportUnfinishedBeginOk} impC=${acImportCommitOk} cont=${acImportContinueOnErrOk} extra=${acExtraOk}`,
  );

  // (#11) Malformed Host header does not crash the admin server
  const badHostStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(adminPort, '127.0.0.1', () => {
      sock.write('GET /api/config HTTP/1.1\r\nHost: bad host:99999\r\nConnection: close\r\n\r\n');
    });
    let raw = '';
    sock.on('data', (d) => { raw += d.toString('utf8'); });
    sock.on('end', () => {
      const m = raw.match(/^HTTP\/1\.[01] (\d{3})/);
      resolve(m ? Number(m[1]) : 0);
    });
    sock.on('error', reject);
  });
  const aliveCheck = await req('GET', '/api/config');
  check('Malformed Host header does not crash panel (#11)',
    (badHostStatus === 200 || badHostStatus === 400) && aliveCheck.status === 200,
    `badHostStatus=${badHostStatus} alive=${aliveCheck.status}`,
  );

  // 9. Operations: Checkpoint & Online Backup (+ path traversal rejection)
  const ck = await req('POST', '/api/ops/checkpoint', {});
  check('POST /api/ops/checkpoint succeeds', ck.status === 200 && ck.data.ok && Number(ck.data.status.Checkpoints_total) >= 1);

  const badBk = await req('POST', '/api/ops/backup', { name: '../escape' });
  check('Backup rejects path traversal name (400)', badBk.status === 400);

  const bk = await req('POST', '/api/ops/backup', { name: 'e2e-snap-1' });
  const bkList = await req('GET', '/api/ops/backups');
  check('POST /api/ops/backup creates manifest & appears in list',
    bk.status === 201 &&
    bk.data.ok &&
    bk.data.manifest &&
    bk.data.manifest.checkpoint_id !== undefined &&
    bkList.data.backups.some((b) => b.name === 'e2e-snap-1'),
    JSON.stringify(bk.data),
  );

  // 10. Row delete, Rename, Truncate, Drop table, Drop DB, Logout
  const delRow = await req('DELETE', '/api/databases/admin_test_db/tables/accounts/rows', { key: { id: row1Id } });
  check('DELETE row by PK', delRow.status === 200 && delRow.data.affectedRows === 1);

  const ren = await req('POST', '/api/databases/admin_test_db/tables/accounts/rename', { newName: 'accounts_v2' });
  const activeTable = ren.status === 200 ? 'accounts_v2' : 'accounts';
  check('Rename table returns 200 or honest 501 when engine lacks RENAME TO',
    ren.status === 200 || ren.status === 501,
    `status=${ren.status}`,
  );

  const trunc = await req('POST', `/api/databases/admin_test_db/tables/${activeTable}/truncate`, {});
  const afterTrunc = await req('GET', `/api/databases/admin_test_db/tables/${activeTable}/rows`);
  check('Truncate table empties rows', trunc.status === 200 && afterTrunc.data.totalRows === 0);

  const dtbl = await req('DELETE', `/api/databases/admin_test_db/tables/${activeTable}`);
  check('Drop table via API', dtbl.status === 200 && dtbl.data.ok);

  const ddb1 = await req('DELETE', '/api/databases/admin_test_db');
  const ddb2 = await req('DELETE', '/api/databases/admin_import_db');
  check('Drop databases via API', ddb1.status === 200 && ddb2.status === 200);

  const savedCookie = cookie;
  const lo = await req('POST', '/api/logout', {});
  cookie = savedCookie; // try reusing invalidated token
  const afterLo = await req('GET', '/api/me');
  check('Logout invalidates session token', lo.status === 200 && afterLo.status === 401);

  // Login brute-force throttling (429 after threshold + trusted-proxy per-IP isolation + concurrent in-flight cap)
  const throttleServer = createAdminServer({
    defaultDbHost: '127.0.0.1',
    defaultDbPort: DB_PORT,
    defaultDbUser: DB_USER,
    trustProxy: true,
    loginMaxFailures: 3,
    loginWindowMs: 30_000,
  });
  await new Promise((resolve) => throttleServer.listen(0, '127.0.0.1', resolve));
  const tPort = throttleServer.address().port;
  try {
    let statuses = [];
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`http://127.0.0.1:${tPort}/api/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BloodDB-Admin': '1',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ user: DB_USER, password: 'bad' }),
      });
      statuses.push(r.status);
    }
    // Spoofing a leftmost XFF entry must NOT bypass the rightmost proxy-appended IP bucket
    const spoofed = await fetch(`http://127.0.0.1:${tPort}/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BloodDB-Admin': '1',
        'X-Forwarded-For': '198.51.100.99, 203.0.113.10',
      },
      body: JSON.stringify({ user: DB_USER, password: 'bad' }),
    });
    const otherClient = await fetch(`http://127.0.0.1:${tPort}/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BloodDB-Admin': '1',
        'X-Forwarded-For': '203.0.113.20',
      },
      body: JSON.stringify({ user: DB_USER, password: DB_PASS }),
    });
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`http://127.0.0.1:${tPort}/api/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-BloodDB-Admin': '1',
            'X-Forwarded-For': '203.0.113.30',
          },
          body: JSON.stringify({ user: DB_USER, password: 'bad' }),
        }).then((r) => r.status),
      ),
    );
    const burst429 = burst.filter((s) => s === 429).length;
    check('Login throttling: 429 after limit, rightmost XFF anti-spoof, separate IPs, and in-flight cap',
      statuses[0] === 401 && statuses[1] === 401 && statuses[2] === 401 && statuses[3] === 429 &&
      spoofed.status === 429 && otherClient.status === 200 && burst429 >= 2,
      `seq=${JSON.stringify(statuses)} spoof=${spoofed.status} other=${otherClient.status} burst=${JSON.stringify(burst)}`,
    );
  } finally {
    await throttleServer.closeAll();
  }

  console.log(`\nAdmin Panel E2E Summary: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
} finally {
  if (adminServer) await adminServer.closeAll().catch(() => {});
  if (dbProc && dbProc.exitCode === null) {
    dbProc.kill('SIGTERM');
    await new Promise((r) => dbProc.once('exit', r)).catch(() => {});
  }
  fs.rmSync(RUN_DIR, { recursive: true, force: true });
}
