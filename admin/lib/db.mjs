// Per-session BloodDB (MySQL v10 wire) connection manager.
import crypto from 'crypto';
import mysql from 'mysql2/promise';
import { quoteIdent } from './sql.mjs';

const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours idle timeout
const MAX_SESSIONS = 64;

export class SessionManager {
  constructor() {
    this.sessions = new Map();
    this._sweepTimer = setInterval(() => this.sweepExpired(), 60_000);
    this._sweepTimer.unref();
  }

  async createSession({ host, port, user, password }) {
    const h = String(host || '127.0.0.1').trim();
    const p = Number(port || 3307);
    const u = String(user || '').trim();
    const pw = String(password ?? '');

    if (!h || !Number.isInteger(p) || p < 1 || p > 65535) {
      throw Object.assign(new Error('Invalid BloodDB host or port'), { statusCode: 400 });
    }
    if (!u || !pw) {
      throw Object.assign(new Error('Username and password are required'), { statusCode: 400 });
    }

    const pool = mysql.createPool({
      host: h,
      port: p,
      user: u,
      password: pw,
      waitForConnections: true,
      connectionLimit: 6,
      queueLimit: 20,
      connectTimeout: 5000,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      multipleStatements: false,
    });

    let serverVersion = '0.2-blooddb';
    try {
      const conn = await pool.getConnection();
      try {
        await conn.query('SELECT 1');
        try {
          const [vrows] = await conn.query("SHOW GLOBAL VARIABLES LIKE 'version'");
          if (vrows && vrows[0] && vrows[0].Value) {
            serverVersion = String(vrows[0].Value);
          }
        } catch {
          // ignore if older server
        }
      } finally {
        conn.release();
      }
    } catch {
      await pool.end().catch(() => {});
      throw Object.assign(new Error('Authentication failed'), { statusCode: 401 });
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      this.sweepExpired();
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey) await this.destroySession(oldestKey);
      }
    }

    const token = crypto.randomBytes(32).toString('hex');
    const session = {
      token,
      host: h,
      port: p,
      user: u,
      password: pw,
      serverVersion,
      pool,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.sessions.set(token, session);
    return session;
  }

  getSession(token) {
    if (!token || typeof token !== 'string') return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    if (Date.now() - s.lastUsedAt > SESSION_TTL_MS) {
      this.destroySession(token).catch(() => {});
      return null;
    }
    s.lastUsedAt = Date.now();
    return s;
  }

  async destroySession(token) {
    const s = this.sessions.get(token);
    if (!s) return;
    this.sessions.delete(token);
    s.password = '';
    await s.pool.end().catch(() => {});
  }

  async sweepExpired() {
    const now = Date.now();
    for (const [token, s] of this.sessions.entries()) {
      if (now - s.lastUsedAt > SESSION_TTL_MS) {
        await this.destroySession(token);
      }
    }
  }

  async closeAll() {
    clearInterval(this._sweepTimer);
    const tokens = [...this.sessions.keys()];
    await Promise.all(tokens.map((t) => this.destroySession(t)));
  }

  async withConnection(session, dbName, fn) {
    const conn = await session.pool.getConnection();
    try {
      if (dbName) {
        await conn.query(`USE ${quoteIdent(dbName)}`);
      }
      return await fn(conn);
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Run arbitrary user SQL (SQL console, SQL import) on a fresh dedicated
   * connection that is always rolled back (best-effort) and closed afterward,
   * preventing leaked USE database or open transaction state across requests.
   */
  async withIsolatedConnection(session, dbName, fn) {
    const conn = await mysql.createConnection({
      host: session.host,
      port: session.port,
      user: session.user,
      password: session.password,
      connectTimeout: 5000,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      multipleStatements: false,
    });
    try {
      await conn.query('SET autocommit = 1').catch(() => {});
      if (dbName) {
        await conn.query(`USE ${quoteIdent(dbName)}`);
      }
      return await fn(conn);
    } finally {
      await conn.query('ROLLBACK').catch(() => {});
      await conn.end().catch(() => {});
    }
  }
}
