// BloodDB Web Admin Panel — phpMyAdmin-style management server.
// Connects to BloodDB over its native MySQL v10 wire protocol.
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { SessionManager } from './lib/db.mjs';
import {
  assertScopedImportSafe,
  assertTransactionalBatchSafe,
  assertValidBackupName,
  assertValidColType,
  assertValidIdent,
  buildColDefSql,
  formatCsv,
  formatTableSqlExport,
  hasExplicitTxControl,
  quoteIdent,
  splitSqlStatements,
} from './lib/sql.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const COOKIE_NAME = 'blooddb_admin_sid';
const MAX_JSON_BYTES = 8 * 1024 * 1024; // 8 MiB (supports SQL import scripts)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function isSecureRequest(req, trustProxy = false) {
  if (req.socket?.encrypted) return true;
  if (trustProxy && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') return true;
  return false;
}

function buildSessionCookie(req, value, maxAge = null, trustProxy = false) {
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(value)}`, 'HttpOnly', 'SameSite=Strict', 'Path=/'];
  if (isSecureRequest(req, trustProxy)) parts.push('Secure');
  if (maxAge !== null) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'",
  );
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  setSecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendTextDownload(res, filename, contentType, body) {
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  setSecurityHeaders(res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function decodeSeg(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw Object.assign(new Error('Malformed URL path segment'), { statusCode: 400 });
  }
}

async function fetchTableStructure(conn, dbName, tableName) {
  const [colRows] = await conn.query(
    `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
     FROM information_schema.columns
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [dbName, tableName],
  );
  const [statRows] = await conn.query(
    `SELECT INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE
     FROM information_schema.statistics
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [dbName, tableName],
  );

  // Build grouped index list
  const idxMap = new Map();
  for (const s of statRows) {
    const name = String(s.INDEX_NAME);
    if (!idxMap.has(name)) {
      idxMap.set(name, {
        name,
        unique: Number(s.NON_UNIQUE) === 0,
        type: String(s.INDEX_TYPE || 'BTREE'),
        columns: [],
      });
    }
    idxMap.get(name).columns.push(String(s.COLUMN_NAME));
  }
  const indexes = [...idxMap.values()];

  const pkSet = new Set();
  const uniSet = new Set();
  const mulSet = new Set();
  for (const idx of indexes) {
    if (idx.name === 'PRIMARY') {
      for (const c of idx.columns) pkSet.add(c);
    } else if (idx.unique) {
      for (const c of idx.columns) uniSet.add(c);
    } else {
      for (const c of idx.columns) mulSet.add(c);
    }
  }

  const columns = colRows.map((r) => {
    const name = String(r.COLUMN_NAME);
    let key = '';
    if (pkSet.has(name)) key = 'PRI';
    else if (uniSet.has(name)) key = 'UNI';
    else if (mulSet.has(name)) key = 'MUL';
    return {
      name,
      type: String(r.COLUMN_TYPE || r.DATA_TYPE || 'VARCHAR'),
      nullable: String(r.IS_NULLABLE || '').toUpperCase() === 'YES',
      key,
      defaultValue: r.COLUMN_DEFAULT === undefined ? null : r.COLUMN_DEFAULT,
      extra: String(r.EXTRA || ''),
    };
  });

  // Also grab key info from SHOW COLUMNS as a fallback for single-col PK/UNI
  if (columns.length > 0 && pkSet.size === 0) {
    try {
      const [scRows] = await conn.query(`SHOW COLUMNS FROM ${quoteIdent(tableName)}`);
      const scMap = new Map(scRows.map((r) => [String(r.Field), r]));
      for (const c of columns) {
        const sc = scMap.get(c.name);
        if (sc && sc.Key && !c.key) c.key = String(sc.Key);
      }
    } catch {
      // ignore
    }
  }

  const primaryKey = indexes.find((i) => i.name === 'PRIMARY')?.columns ||
    columns.filter((c) => c.key === 'PRI').map((c) => c.name);

  return { columns, indexes, primaryKey };
}

async function tryFetchShowCreateTable(conn, tableName) {
  try {
    const [rows] = await conn.query(`SHOW CREATE TABLE ${quoteIdent(tableName)}`);
    if (Array.isArray(rows) && rows[0]) {
      const ddl = rows[0]['Create Table'] || rows[0]['CREATE TABLE'];
      if (typeof ddl === 'string' && ddl.trim().length > 0) {
        return ddl.trim().endsWith(';') ? ddl.trim() : `${ddl.trim()};`;
      }
    }
  } catch {
    // Older BloodDB builds without SHOW CREATE TABLE fall back to information_schema
  }
  return null;
}

function normalizeRowValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) {
    return { __blooddb_binary: true, hex: v.toString('hex'), length: v.length };
  }
  return v;
}

function decodeApiValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object' && v.__blooddb_binary === true) {
    const hex = String(v.hex ?? '').trim();
    if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
      throw Object.assign(new Error('Invalid binary hex value'), { statusCode: 400 });
    }
    return Buffer.from(hex, 'hex');
  }
  return v;
}

function serializeRows(rows) {
  return rows.map((r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      out[k] = normalizeRowValue(v);
    }
    return out;
  });
}

function parseManifest(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) {
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return out;
}

function getStableKeyColumns(struct) {
  if (struct.primaryKey && struct.primaryKey.length > 0) {
    return struct.primaryKey;
  }
  const colMap = new Map(struct.columns.map((c) => [c.name, c]));
  for (const idx of struct.indexes || []) {
    if (idx.unique && idx.columns.length > 0 && idx.columns.every((cn) => colMap.get(cn) && !colMap.get(cn).nullable)) {
      return idx.columns;
    }
  }
  return null;
}

function buildWhereFromKey(keyObj, struct) {
  const stableCols = getStableKeyColumns(struct);
  if (!stableCols) {
    throw Object.assign(
      new Error(
        'Row editing and deletion require a PRIMARY KEY or non-null UNIQUE key on this table; use the SQL Console for keyless tables.',
      ),
      { statusCode: 400 },
    );
  }
  if (!keyObj || typeof keyObj !== 'object') {
    throw Object.assign(new Error('Row key is required'), { statusCode: 400 });
  }
  const keyNames = Object.keys(keyObj);
  if (keyNames.length !== stableCols.length || !stableCols.every((c) => Object.prototype.hasOwnProperty.call(keyObj, c))) {
    throw Object.assign(
      new Error(`Row key must specify exact key columns: ${stableCols.join(', ')}`),
      { statusCode: 400 },
    );
  }
  const clauses = [];
  const params = [];
  for (const col of stableCols) {
    const val = decodeApiValue(keyObj[col]);
    if (val === null || val === undefined) {
      throw Object.assign(new Error(`Key column "${col}" cannot be NULL`), { statusCode: 400 });
    }
    clauses.push(`${quoteIdent(col)} = ?`);
    params.push(val);
  }
  return { sql: clauses.join(' AND '), params };
}

export function createAdminServer(options = {}) {
  const defaultDbHost = options.defaultDbHost || process.env.BLOODDB_HOST || '127.0.0.1';
  const defaultDbPort = Number(options.defaultDbPort || process.env.BLOODDB_PORT || 3307);
  const defaultDbUser = options.defaultDbUser || process.env.BLOODDB_USER || 'root';
  const allowCustomHost =
    options.allowCustomHost !== undefined
      ? Boolean(options.allowCustomHost)
      : process.env.ADMIN_ALLOW_CUSTOM_HOST === '1';
  const trustProxy =
    options.trustProxy !== undefined
      ? Boolean(options.trustProxy)
      : process.env.ADMIN_TRUST_PROXY === '1';
  const loginMaxFailures = Number(options.loginMaxFailures ?? 15);
  const loginWindowMs = Number(options.loginWindowMs ?? 60_000);
  const backupRoot = path.resolve(
    options.backupRoot || process.env.BLOODDB_BACKUP_ROOT || path.join(os.tmpdir(), 'blooddb-backups'),
  );

  const sessions = new SessionManager();
  const loginFailures = new Map(); // ip -> { count, inFlight, resetAt }

  function getClientIp(req) {
    const peer = req.socket?.remoteAddress || 'unknown';
    if (trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
      }
    }
    return peer;
  }

  function acquireLoginSlot(ip) {
    const now = Date.now();
    let entry = loginFailures.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, inFlight: 0, resetAt: now + loginWindowMs };
      loginFailures.set(ip, entry);
    }
    if (entry.count + entry.inFlight >= loginMaxFailures) {
      return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    }
    entry.inFlight++;
    return null;
  }

  function releaseLoginSlot(ip, outcome) {
    const entry = loginFailures.get(ip);
    if (!entry) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (outcome === 'failed') {
      entry.count++;
    } else if (outcome === 'success') {
      if (entry.inFlight === 0) loginFailures.delete(ip);
      else entry.count = 0;
    } else if (entry.count === 0 && entry.inFlight === 0) {
      loginFailures.delete(ip);
    }
  }

  async function handleApi(req, res, url) {
    const method = req.method.toUpperCase();
    const pathname = url.pathname;

    // CSRF protection on all mutating API requests
    if (method !== 'GET' && method !== 'HEAD') {
      if (req.headers['x-blooddb-admin'] !== '1') {
        return sendJson(res, 403, { error: 'Missing required X-BloodDB-Admin header' });
      }
    }

    // ── Public endpoints ──
    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        defaultHost: defaultDbHost,
        defaultPort: defaultDbPort,
        defaultUser: defaultDbUser,
        allowCustomHost,
        panelVersion: '0.1.0',
      });
    }

    if (method === 'POST' && pathname === '/api/login') {
      const clientIp = getClientIp(req);
      const retryAfter = acquireLoginSlot(clientIp);
      if (retryAfter !== null) {
        return sendJson(
          res,
          429,
          { error: 'Too many failed login attempts; please try again later' },
          { 'Retry-After': String(retryAfter) },
        );
      }
      let slotOutcome = 'other';
      let session;
      try {
        const body = await readJsonBody(req, 64 * 1024);
        let targetHost = defaultDbHost;
        let targetPort = defaultDbPort;
        if (allowCustomHost) {
          targetHost = body.host ? String(body.host).trim() : defaultDbHost;
          targetPort = body.port !== undefined && body.port !== '' ? Number(body.port) : defaultDbPort;
        } else {
          const reqHost = body.host !== undefined && body.host !== '' ? String(body.host).trim() : defaultDbHost;
          const reqPort = body.port !== undefined && body.port !== '' ? Number(body.port) : defaultDbPort;
          if (reqHost !== defaultDbHost || reqPort !== defaultDbPort) {
            return sendJson(res, 403, { error: 'Custom database host/port is disabled by server policy' });
          }
        }
        session = await sessions.createSession({
          host: targetHost,
          port: targetPort,
          user: body.user || defaultDbUser,
          password: body.password,
        });
        slotOutcome = 'success';
      } catch (err) {
        if (err.statusCode === 401) slotOutcome = 'failed';
        throw err;
      } finally {
        releaseLoginSlot(clientIp, slotOutcome);
      }
      const cookie = buildSessionCookie(req, session.token, null, trustProxy);
      return sendJson(
        res,
        200,
        {
          ok: true,
          user: session.user,
          host: session.host,
          port: session.port,
          serverVersion: session.serverVersion,
        },
        { 'Set-Cookie': cookie },
      );
    }

    if (method === 'POST' && pathname === '/api/logout') {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[COOKIE_NAME]) {
        await sessions.destroySession(cookies[COOKIE_NAME]);
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildSessionCookie(req, '', 0, trustProxy) },
      );
    }

    // ── Authenticated endpoints ──
    const cookies = parseCookies(req.headers.cookie);
    const session = sessions.getSession(cookies[COOKIE_NAME]);
    if (!session) {
      return sendJson(res, 401, { error: 'Not authenticated' });
    }

    if (method === 'GET' && pathname === '/api/me') {
      return sendJson(res, 200, {
        user: session.user,
        host: session.host,
        port: session.port,
        serverVersion: session.serverVersion,
      });
    }

    // ── Server Status & Variables ──
    if (method === 'GET' && pathname === '/api/status') {
      return await sessions.withConnection(session, null, async (conn) => {
        const [statusRows] = await conn.query('SHOW STATUS');
        const [globalVarRows] = await conn.query('SHOW GLOBAL VARIABLES');
        const [sessionVarRows] = await conn.query('SHOW SESSION VARIABLES');
        const [dbRows] = await conn.query('SHOW DATABASES');
        const [tblRows] = await conn.query('SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.tables');

        const status = {};
        for (const r of statusRows) status[r.Variable_name] = r.Value;
        const globalVariables = {};
        for (const r of globalVarRows) globalVariables[r.Variable_name] = r.Value;
        const sessionVariables = {};
        for (const r of sessionVarRows) sessionVariables[r.Variable_name] = r.Value;

        return sendJson(res, 200, {
          status,
          globalVariables,
          sessionVariables,
          databaseCount: dbRows.length,
          tableCount: tblRows.length,
          backupRoot,
        });
      });
    }

    // ── Operations: Checkpoint & Online Backup ──
    if (method === 'POST' && pathname === '/api/ops/checkpoint') {
      return await sessions.withConnection(session, null, async (conn) => {
        const t0 = performance.now();
        const [resInfo] = await conn.query('CHECKPOINT');
        const durationMs = Number((performance.now() - t0).toFixed(2));
        const [statusRows] = await conn.query('SHOW STATUS');
        const status = {};
        for (const r of statusRows) status[r.Variable_name] = r.Value;
        return sendJson(res, 200, {
          ok: true,
          durationMs,
          info: resInfo?.info || 'Checkpoint complete',
          status,
        });
      });
    }

    if (method === 'GET' && pathname === '/api/ops/backups') {
      if (session.host !== defaultDbHost || session.port !== defaultDbPort) {
        return sendJson(res, 403, { error: 'Local backup directory is only accessible for the configured BloodDB target' });
      }
      const backups = [];
      if (fs.existsSync(backupRoot)) {
        const entries = fs.readdirSync(backupRoot, { withFileTypes: true });
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          const dirPath = path.join(backupRoot, e.name);
          const manPath = path.join(dirPath, 'backup_manifest.txt');
          const stat = fs.statSync(dirPath);
          let manifest = null;
          if (fs.existsSync(manPath)) {
            manifest = parseManifest(fs.readFileSync(manPath, 'utf8'));
          }
          backups.push({
            name: e.name,
            path: dirPath,
            createdAt: stat.mtime.toISOString(),
            manifest,
          });
        }
      }
      backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return sendJson(res, 200, { backupRoot, backups });
    }

    if (method === 'POST' && pathname === '/api/ops/backup') {
      if (session.host !== defaultDbHost || session.port !== defaultDbPort) {
        return sendJson(res, 403, { error: 'Local backup creation is only accessible for the configured BloodDB target' });
      }
      const body = await readJsonBody(req, 64 * 1024);
      const rawName = body.name || `backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const name = assertValidBackupName(rawName);
      fs.mkdirSync(backupRoot, { recursive: true });
      const targetDir = path.resolve(backupRoot, name);
      if (!targetDir.startsWith(backupRoot + path.sep)) {
        return sendJson(res, 400, { error: 'Backup path escapes backup root' });
      }
      if (fs.existsSync(targetDir)) {
        return sendJson(res, 409, { error: `Backup "${name}" already exists` });
      }

      return await sessions.withConnection(session, null, async (conn) => {
        const t0 = performance.now();
        const escapedPath = targetDir.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const [r] = await conn.query(`BACKUP TO '${escapedPath}'`);
        const durationMs = Number((performance.now() - t0).toFixed(2));
        const manPath = path.join(targetDir, 'backup_manifest.txt');
        const manifest = fs.existsSync(manPath) ? parseManifest(fs.readFileSync(manPath, 'utf8')) : null;
        return sendJson(res, 201, {
          ok: true,
          name,
          path: targetDir,
          durationMs,
          info: r?.info || '',
          manifest,
        });
      });
    }

    // ── Databases ──
    if (method === 'GET' && pathname === '/api/databases') {
      return await sessions.withConnection(session, null, async (conn) => {
        const [dbRows] = await conn.query('SHOW DATABASES');
        const [tblRows] = await conn.query('SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.tables');
        const counts = new Map();
        for (const t of tblRows) {
          const s = String(t.TABLE_SCHEMA);
          counts.set(s, (counts.get(s) || 0) + 1);
        }
        const databases = dbRows
          .map((r) => {
            const name = String(r.Database);
            return { name, tableCount: counts.get(name) || 0 };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(res, 200, { databases });
      });
    }

    if (method === 'POST' && pathname === '/api/databases') {
      const body = await readJsonBody(req, 64 * 1024);
      const name = assertValidIdent(body.name, 'database name');
      return await sessions.withConnection(session, null, async (conn) => {
        await conn.query(`CREATE DATABASE ${quoteIdent(name)}`);
        return sendJson(res, 201, { ok: true, name });
      });
    }

    const dbOnlyMatch = pathname.match(/^\/api\/databases\/([^/]+)$/);
    if (dbOnlyMatch && method === 'DELETE') {
      const dbName = assertValidIdent(decodeSeg(dbOnlyMatch[1]), 'database name');
      return await sessions.withConnection(session, null, async (conn) => {
        await conn.query(`DROP DATABASE ${quoteIdent(dbName)}`);
        return sendJson(res, 200, { ok: true, dropped: dbName });
      });
    }

    // ── Database Export ──
    const dbExportMatch = pathname.match(/^\/api\/databases\/([^/]+)\/export$/);
    if (dbExportMatch && method === 'GET') {
      const dbName = assertValidIdent(decodeSeg(dbExportMatch[1]), 'database name');
      const includeUse = url.searchParams.get('includeUse') === '1';
      return await sessions.withConnection(session, dbName, async (conn) => {
        const [trows] = await conn.query('SHOW TABLES');
        const tblKey = trows.length > 0 ? Object.keys(trows[0])[0] : null;
        const chunks = [
          `-- BloodDB Portable Database Dump: ${dbName}`,
          `-- Generated ${new Date().toISOString()}`,
        ];
        if (includeUse) {
          chunks.push(`CREATE DATABASE IF NOT EXISTS ${quoteIdent(dbName)};`, `USE ${quoteIdent(dbName)};`);
        }
        chunks.push('');
        if (tblKey) {
          for (const tr of trows) {
            const tname = String(tr[tblKey]);
            const struct = await fetchTableStructure(conn, dbName, tname);
            const createTableSql = await tryFetchShowCreateTable(conn, tname);
            const [rawRows] = await conn.query(`SELECT * FROM ${quoteIdent(tname)}`);
            chunks.push(formatTableSqlExport(tname, struct.columns, struct.indexes, rawRows, { createTableSql }));
          }
        }
        return sendTextDownload(res, `${dbName}.sql`, 'application/sql; charset=utf-8', chunks.join('\n'));
      });
    }

    // ── Database SQL Import ──
    const dbImportMatch = pathname.match(/^\/api\/databases\/([^/]+)\/import$/);
    if (dbImportMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(dbImportMatch[1]), 'database name');
      const body = await readJsonBody(req);
      const sql = String(body.sql || '');
      const stmts = splitSqlStatements(sql);
      if (stmts.length === 0) {
        return sendJson(res, 400, { error: 'No SQL statements found in import script' });
      }
      if (!body.allowDbSwitch) {
        assertScopedImportSafe(stmts);
      }
      return await sessions.withIsolatedConnection(session, dbName, async (conn) => {
        if (!hasExplicitTxControl(stmts)) {
          await conn.query('SET autocommit = 1').catch(() => {});
        }
        const results = [];
        let succeeded = 0;
        let failed = 0;
        const tStart = performance.now();
        for (let i = 0; i < stmts.length; i++) {
          const stmt = stmts[i];
          const t0 = performance.now();
          try {
            const [r] = await conn.query(stmt);
            succeeded++;
            results.push({
              index: i + 1,
              sql: stmt.slice(0, 160),
              ok: true,
              affectedRows: Array.isArray(r) ? r.length : (r?.affectedRows ?? 0),
              durationMs: Number((performance.now() - t0).toFixed(2)),
            });
          } catch (err) {
            failed++;
            results.push({
              index: i + 1,
              sql: stmt.slice(0, 160),
              ok: false,
              error: err.message,
              errno: err.errno,
              sqlState: err.sqlState,
              durationMs: Number((performance.now() - t0).toFixed(2)),
            });
            if (body.stopOnError !== false) break;
          }
        }
        return sendJson(res, 200, {
          ok: failed === 0,
          total: stmts.length,
          succeeded,
          failed,
          durationMs: Number((performance.now() - tStart).toFixed(2)),
          results,
        });
      });
    }

    // ── Tables in a Database ──
    const dbTablesMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables$/);
    if (dbTablesMatch && method === 'GET') {
      const dbName = assertValidIdent(decodeSeg(dbTablesMatch[1]), 'database name');
      return await sessions.withConnection(session, dbName, async (conn) => {
        const [metaRows] = await conn.query(
          `SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_COLLATION, AUTO_INCREMENT
           FROM information_schema.tables
           WHERE TABLE_SCHEMA = ?`,
          [dbName],
        );
        const [colCounts] = await conn.query(
          `SELECT TABLE_NAME, COUNT(*) AS cnt
           FROM information_schema.columns
           WHERE TABLE_SCHEMA = ?
           GROUP BY TABLE_NAME`,
          [dbName],
        );
        const ccMap = new Map(colCounts.map((r) => [String(r.TABLE_NAME), Number(r.cnt)]));

        const tables = [];
        for (const m of metaRows) {
          const name = String(m.TABLE_NAME);
          let rowCount = 0;
          try {
            const [[cntRow]] = await conn.query(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(name)}`);
            rowCount = Number(cntRow.cnt);
          } catch {
            rowCount = 0;
          }
          tables.push({
            name,
            type: String(m.TABLE_TYPE || 'BASE TABLE'),
            engine: String(m.ENGINE || 'BloodDB'),
            collation: String(m.TABLE_COLLATION || 'utf8mb4_unicode_ci'),
            autoIncrement: m.AUTO_INCREMENT !== null ? Number(m.AUTO_INCREMENT) : null,
            columnCount: ccMap.get(name) || 0,
            rowCount,
          });
        }
        tables.sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(res, 200, { database: dbName, tables });
      });
    }

    if (dbTablesMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(dbTablesMatch[1]), 'database name');
      const body = await readJsonBody(req, 256 * 1024);
      const tableName = assertValidIdent(body.name, 'table name');
      const cols = Array.isArray(body.columns) ? body.columns : [];
      if (cols.length === 0) {
        return sendJson(res, 400, { error: 'At least one column is required' });
      }
      const pkCols = cols.filter((c) => c.primaryKey).map((c) => assertValidIdent(c.name, 'column name'));
      const multiPk = pkCols.length > 1;
      const defs = cols.map((c) => buildColDefSql(multiPk ? { ...c, primaryKey: false } : c));
      if (multiPk) {
        defs.push(`PRIMARY KEY (${pkCols.map(quoteIdent).join(', ')})`);
      }
      const sql = `CREATE TABLE ${quoteIdent(tableName)} (\n  ${defs.join(',\n  ')}\n)`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        return sendJson(res, 201, { ok: true, name: tableName, sql });
      });
    }

    // ── Table Structure ──
    const tblStructMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/structure$/);
    if (tblStructMatch && method === 'GET') {
      const dbName = assertValidIdent(decodeSeg(tblStructMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblStructMatch[2]), 'table name');
      return await sessions.withConnection(session, dbName, async (conn) => {
        const struct = await fetchTableStructure(conn, dbName, tableName);
        const [[cntRow]] = await conn.query(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}`);
        return sendJson(res, 200, {
          database: dbName,
          table: tableName,
          rowCount: Number(cntRow.cnt),
          ...struct,
        });
      });
    }

    // ── Table Columns DDL ──
    const tblColsMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/columns$/);
    if (tblColsMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(tblColsMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblColsMatch[2]), 'table name');
      const body = await readJsonBody(req, 64 * 1024);
      const colDef = buildColDefSql(body);
      const sql = `ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${colDef}`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        return sendJson(res, 201, { ok: true, sql });
      });
    }

    const tblColItemMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/columns\/([^/]+)$/);
    if (tblColItemMatch && method === 'PUT') {
      const dbName = assertValidIdent(decodeSeg(tblColItemMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblColItemMatch[2]), 'table name');
      const colName = assertValidIdent(decodeSeg(tblColItemMatch[3]), 'column name');
      const body = await readJsonBody(req, 64 * 1024);
      return await sessions.withConnection(session, dbName, async (conn) => {
        const struct = await fetchTableStructure(conn, dbName, tableName);
        const existing = struct.columns.find((c) => c.name === colName);
        if (!existing) {
          return sendJson(res, 404, { error: `Column "${colName}" not found on "${tableName}"` });
        }
        const merged = {
          name: colName,
          type: body.type !== undefined ? body.type : existing.type,
          nullable: body.nullable !== undefined ? Boolean(body.nullable) : existing.nullable,
          autoIncrement:
            body.autoIncrement !== undefined
              ? Boolean(body.autoIncrement)
              : existing.extra.toLowerCase().includes('auto_increment'),
          defaultValue: body.defaultValue !== undefined ? body.defaultValue : existing.defaultValue,
        };
        const colDef = buildColDefSql(merged);
        const sql = `ALTER TABLE ${quoteIdent(tableName)} MODIFY COLUMN ${colDef}`;
        await conn.query(sql);
        return sendJson(res, 200, { ok: true, sql });
      });
    }

    if (tblColItemMatch && method === 'DELETE') {
      const dbName = assertValidIdent(decodeSeg(tblColItemMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblColItemMatch[2]), 'table name');
      const colName = assertValidIdent(decodeSeg(tblColItemMatch[3]), 'column name');
      const sql = `ALTER TABLE ${quoteIdent(tableName)} DROP COLUMN ${quoteIdent(colName)}`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        return sendJson(res, 200, { ok: true, sql });
      });
    }

    // ── Table Indexes DDL ──
    const tblIdxMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/indexes$/);
    if (tblIdxMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(tblIdxMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblIdxMatch[2]), 'table name');
      const body = await readJsonBody(req, 64 * 1024);
      const idxName = assertValidIdent(body.name, 'index name');
      const cols = Array.isArray(body.columns) ? body.columns.map((c) => assertValidIdent(c, 'column name')) : [];
      if (cols.length === 0) {
        return sendJson(res, 400, { error: 'At least one index column is required' });
      }
      const uniqueKw = body.unique ? 'UNIQUE ' : '';
      const sql = `CREATE ${uniqueKw}INDEX ${quoteIdent(idxName)} ON ${quoteIdent(tableName)} (${cols.map(quoteIdent).join(', ')})`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        return sendJson(res, 201, { ok: true, sql });
      });
    }

    const tblIdxItemMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/indexes\/([^/]+)$/);
    if (tblIdxItemMatch && method === 'DELETE') {
      const dbName = assertValidIdent(decodeSeg(tblIdxItemMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblIdxItemMatch[2]), 'table name');
      const idxName = assertValidIdent(decodeSeg(tblIdxItemMatch[3]), 'index name');
      const sql = `DROP INDEX ${quoteIdent(idxName)} ON ${quoteIdent(tableName)}`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        return sendJson(res, 200, { ok: true, sql });
      });
    }

    // ── Table Operations: Rename, Truncate, Drop ──
    const tblRenameMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/rename$/);
    if (tblRenameMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(tblRenameMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblRenameMatch[2]), 'table name');
      const body = await readJsonBody(req, 64 * 1024);
      const newName = assertValidIdent(body.newName, 'new table name');
      const sql = `ALTER TABLE ${quoteIdent(tableName)} RENAME TO ${quoteIdent(newName)}`;
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(sql);
        const [checkRows] = await conn.query(
          'SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
          [dbName, newName],
        );
        if (checkRows.length === 0) {
          return sendJson(res, 501, {
            error: 'ALTER TABLE RENAME TO is not yet implemented by this BloodDB engine version',
          });
        }
        return sendJson(res, 200, { ok: true, newName, sql });
      });
    }

    const tblTruncMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/truncate$/);
    if (tblTruncMatch && method === 'POST') {
      const dbName = assertValidIdent(decodeSeg(tblTruncMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblTruncMatch[2]), 'table name');
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(`TRUNCATE TABLE ${quoteIdent(tableName)}`);
        return sendJson(res, 200, { ok: true });
      });
    }

    const tblOnlyMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)$/);
    if (tblOnlyMatch && method === 'DELETE') {
      const dbName = assertValidIdent(decodeSeg(tblOnlyMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblOnlyMatch[2]), 'table name');
      return await sessions.withConnection(session, dbName, async (conn) => {
        await conn.query(`DROP TABLE ${quoteIdent(tableName)}`);
        return sendJson(res, 200, { ok: true, dropped: tableName });
      });
    }

    // ── Table Export (SQL / CSV / JSON) ──
    const tblExportMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/export$/);
    if (tblExportMatch && method === 'GET') {
      const dbName = assertValidIdent(decodeSeg(tblExportMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblExportMatch[2]), 'table name');
      const fmt = (url.searchParams.get('format') || 'sql').toLowerCase();
      return await sessions.withConnection(session, dbName, async (conn) => {
        const struct = await fetchTableStructure(conn, dbName, tableName);
        const [rawRows] = await conn.query(`SELECT * FROM ${quoteIdent(tableName)}`);
        const colNames = struct.columns.map((c) => c.name);
        if (fmt === 'csv') {
          return sendTextDownload(res, `${tableName}.csv`, 'text/csv; charset=utf-8', formatCsv(colNames, rawRows));
        }
        if (fmt === 'json') {
          return sendTextDownload(
            res,
            `${tableName}.json`,
            'application/json; charset=utf-8',
            JSON.stringify(serializeRows(rawRows), null, 2) + '\n',
          );
        }
        if (fmt === 'sql') {
          const createTableSql = await tryFetchShowCreateTable(conn, tableName);
          return sendTextDownload(
            res,
            `${tableName}.sql`,
            'application/sql; charset=utf-8',
            formatTableSqlExport(tableName, struct.columns, struct.indexes, rawRows, { createTableSql }),
          );
        }
        return sendJson(res, 400, { error: `Unsupported export format: "${fmt}"` });
      });
    }

    // ── Table Rows CRUD (Browse, Insert, Update, Delete) ──
    const tblRowsMatch = pathname.match(/^\/api\/databases\/([^/]+)\/tables\/([^/]+)\/rows$/);
    if (tblRowsMatch) {
      const dbName = assertValidIdent(decodeSeg(tblRowsMatch[1]), 'database name');
      const tableName = assertValidIdent(decodeSeg(tblRowsMatch[2]), 'table name');

      if (method === 'GET') {
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(url.searchParams.get('pageSize') || '50', 10) || 50));
        const sortBy = url.searchParams.get('sortBy') || '';
        const sortDir = (url.searchParams.get('sortDir') || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        const searchCol = url.searchParams.get('searchCol') || '';
        const searchOp = (url.searchParams.get('searchOp') || '=').toUpperCase();
        const searchVal = url.searchParams.get('searchVal') ?? '';

        return await sessions.withConnection(session, dbName, async (conn) => {
          const struct = await fetchTableStructure(conn, dbName, tableName);
          const validCols = new Set(struct.columns.map((c) => c.name));

          let whereSql = '';
          const params = [];
          if (searchCol) {
            if (!validCols.has(searchCol)) {
              return sendJson(res, 400, { error: `Unknown filter column: "${searchCol}"` });
            }
            const qCol = quoteIdent(searchCol);
            if (searchOp === 'IS NULL') {
              whereSql = ` WHERE ${qCol} IS NULL`;
            } else if (searchOp === 'IS NOT NULL') {
              whereSql = ` WHERE ${qCol} IS NOT NULL`;
            } else if (['=', '!=', '<', '<=', '>', '>=', 'LIKE'].includes(searchOp)) {
              whereSql = ` WHERE ${qCol} ${searchOp} ?`;
              params.push(searchOp === 'LIKE' && !searchVal.includes('%') ? `%${searchVal}%` : searchVal);
            } else {
              return sendJson(res, 400, { error: `Unsupported filter operator: "${searchOp}"` });
            }
          }

          let orderSql = '';
          if (sortBy) {
            if (!validCols.has(sortBy)) {
              return sendJson(res, 400, { error: `Unknown sort column: "${sortBy}"` });
            }
            orderSql = ` ORDER BY ${quoteIdent(sortBy)} ${sortDir}`;
          }

          const offset = (page - 1) * pageSize;
          const t0 = performance.now();
          const [[cntRow]] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}${whereSql}`,
            params,
          );
          const [rawRows] = await conn.query(
            `SELECT * FROM ${quoteIdent(tableName)}${whereSql}${orderSql} LIMIT ? OFFSET ?`,
            [...params, pageSize, offset],
          );
          const durationMs = Number((performance.now() - t0).toFixed(2));

          return sendJson(res, 200, {
            database: dbName,
            table: tableName,
            page,
            pageSize,
            totalRows: Number(cntRow.cnt),
            durationMs,
            columns: struct.columns,
            primaryKey: struct.primaryKey,
            editableKeyColumns: getStableKeyColumns(struct),
            rows: serializeRows(rawRows),
          });
        });
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, 256 * 1024);
        const values = body.values;
        if (!values || typeof values !== 'object') {
          return sendJson(res, 400, { error: 'values object is required' });
        }
        return await sessions.withConnection(session, dbName, async (conn) => {
          const struct = await fetchTableStructure(conn, dbName, tableName);
          const validCols = new Set(struct.columns.map((c) => c.name));
          const cols = [];
          const placeholders = [];
          const params = [];
          for (const [k, v] of Object.entries(values)) {
            if (!validCols.has(k)) {
              return sendJson(res, 400, { error: `Unknown column: "${k}"` });
            }
            cols.push(quoteIdent(k));
            placeholders.push('?');
            params.push(decodeApiValue(v));
          }
          if (cols.length === 0) {
            return sendJson(res, 400, { error: 'At least one column value is required' });
          }
          const [resInfo] = await conn.query(
            `INSERT INTO ${quoteIdent(tableName)} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
            params,
          );
          return sendJson(res, 201, {
            ok: true,
            affectedRows: resInfo.affectedRows ?? 1,
            insertId: resInfo.insertId ?? null,
          });
        });
      }

      if (method === 'PUT') {
        const body = await readJsonBody(req, 256 * 1024);
        const { key, values } = body;
        if (!values || typeof values !== 'object' || Object.keys(values).length === 0) {
          return sendJson(res, 400, { error: 'values object is required' });
        }
        return await sessions.withConnection(session, dbName, async (conn) => {
          const struct = await fetchTableStructure(conn, dbName, tableName);
          const validCols = new Set(struct.columns.map((c) => c.name));
          const where = buildWhereFromKey(key, struct);
          const setClauses = [];
          const setParams = [];
          for (const [k, v] of Object.entries(values)) {
            if (!validCols.has(k)) {
              return sendJson(res, 400, { error: `Unknown column: "${k}"` });
            }
            setClauses.push(`${quoteIdent(k)} = ?`);
            setParams.push(decodeApiValue(v));
          }
          const [resInfo] = await conn.query(
            `UPDATE ${quoteIdent(tableName)} SET ${setClauses.join(', ')} WHERE ${where.sql}`,
            [...setParams, ...where.params],
          );
          return sendJson(res, 200, { ok: true, affectedRows: resInfo.affectedRows ?? 0 });
        });
      }

      if (method === 'DELETE') {
        const body = await readJsonBody(req, 256 * 1024);
        const keys = Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : [];
        if (keys.length === 0) {
          return sendJson(res, 400, { error: 'At least one row key is required' });
        }
        return await sessions.withConnection(session, dbName, async (conn) => {
          const struct = await fetchTableStructure(conn, dbName, tableName);
          let totalDeleted = 0;
          await conn.query('BEGIN');
          try {
            for (const k of keys) {
              const where = buildWhereFromKey(k, struct);
              const [resInfo] = await conn.query(
                `DELETE FROM ${quoteIdent(tableName)} WHERE ${where.sql}`,
                where.params,
              );
              totalDeleted += resInfo.affectedRows ?? 0;
            }
            await conn.query('COMMIT');
          } catch (err) {
            await conn.query('ROLLBACK').catch(() => {});
            throw err;
          }
          return sendJson(res, 200, { ok: true, affectedRows: totalDeleted });
        });
      }
    }

    // ── SQL Console (Multi-statement) ──
    if (method === 'POST' && pathname === '/api/sql') {
      const body = await readJsonBody(req);
      const dbName = body.database ? assertValidIdent(body.database, 'database name') : null;
      const sqlText = String(body.sql || '');
      const wrapTx = Boolean(body.inTransaction);
      const stmts = splitSqlStatements(sqlText);
      if (stmts.length === 0) {
        return sendJson(res, 400, { error: 'SQL query is empty' });
      }
      if (wrapTx) {
        assertTransactionalBatchSafe(stmts);
      }
      return await sessions.withIsolatedConnection(session, dbName, async (conn) => {
        const results = [];
        const tTotal = performance.now();
        if (wrapTx) {
          await conn.query('BEGIN');
        } else if (!hasExplicitTxControl(stmts)) {
          await conn.query('SET autocommit = 1').catch(() => {});
        }
        let hadError = false;
        try {
          for (let i = 0; i < stmts.length; i++) {
            const stmt = stmts[i];
            const t0 = performance.now();
            try {
              const [rows, fields] = await conn.query(stmt);
              const durationMs = Number((performance.now() - t0).toFixed(2));
              if (Array.isArray(rows)) {
                const colNames = Array.isArray(fields)
                  ? fields.map((f) => f.name)
                  : rows.length > 0
                    ? Object.keys(rows[0])
                    : [];
                results.push({
                  index: i + 1,
                  sql: stmt,
                  kind: 'rows',
                  columns: colNames,
                  rows: serializeRows(rows),
                  rowCount: rows.length,
                  durationMs,
                });
              } else {
                results.push({
                  index: i + 1,
                  sql: stmt,
                  kind: 'ok',
                  affectedRows: rows?.affectedRows ?? 0,
                  insertId: rows?.insertId ?? null,
                  info: rows?.info || '',
                  durationMs,
                });
              }
            } catch (err) {
              hadError = true;
              results.push({
                index: i + 1,
                sql: stmt,
                kind: 'error',
                error: err.message,
                errno: err.errno ?? null,
                sqlState: err.sqlState ?? null,
                durationMs: Number((performance.now() - t0).toFixed(2)),
              });
              break;
            }
          }
          if (wrapTx) {
            if (hadError) await conn.query('ROLLBACK').catch(() => {});
            else await conn.query('COMMIT');
          }
        } catch (err) {
          if (wrapTx) await conn.query('ROLLBACK').catch(() => {});
          throw err;
        }
        return sendJson(res, 200, {
          ok: !hadError,
          rolledBack: wrapTx && hadError,
          totalDurationMs: Number((performance.now() - tTotal).toFixed(2)),
          results,
        });
      });
    }

    return sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  function handleStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    let reqPath;
    try {
      reqPath = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'Bad path' });
    }
    if (reqPath.includes('\0') || reqPath.includes('..')) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    if (reqPath === '/') reqPath = '/index.html';
    const filePath = path.resolve(PUBLIC_DIR, '.' + reqPath);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const buf = fs.readFileSync(filePath);
    setSecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buf);
  }

  const server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'Invalid request URL' });
      }
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        handleStatic(req, res, url);
      }
    } catch (err) {
      const code = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : (err.errno ? 400 : 500);
      if (!res.headersSent) {
        sendJson(res, code, {
          error: err.message || 'Internal server error',
          errno: err.errno ?? undefined,
          sqlState: err.sqlState ?? undefined,
        });
      }
    }
  });

  server.sessions = sessions;
  const origClose = server.close.bind(server);
  server.closeAll = async () => {
    await sessions.closeAll();
    await new Promise((resolve) => origClose(() => resolve()));
  };
  return server;
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const host = process.env.ADMIN_HOST || '127.0.0.1';
  const port = Number(process.env.ADMIN_PORT || 8088);
  const allowInsecureHttp = process.env.ADMIN_ALLOW_INSECURE_HTTP === '1';
  const trustProxy = process.env.ADMIN_TRUST_PROXY === '1';
  if (!isLoopbackHost(host) && !allowInsecureHttp) {
    console.error(
      `Refusing to bind plaintext HTTP admin panel on non-loopback host "${host}". ` +
        'Bind on 127.0.0.1 behind a local HTTPS reverse proxy or SSH tunnel, ' +
        'or explicitly opt in to plaintext network transport with ADMIN_ALLOW_INSECURE_HTTP=1.',
    );
    process.exit(1);
  }
  const server = createAdminServer({ trustProxy });
  server.listen(port, host, () => {
    console.log(`BloodDB Admin Panel listening on http://${host}:${port}`);
  });
  const shutdown = async () => {
    await server.closeAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
