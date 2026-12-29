// SQL formatting, identifier quoting, statement splitting, and export helpers.

const VALID_IDENT_RE = /^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,63}$/;
const SAFE_BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_COL_TYPE_RE = /^[A-Za-z]+(\s*\(\s*[0-9]+(\s*,\s*[0-9]+)?\s*\))?(\s+UNSIGNED)?$/i;

export function assertValidIdent(name, label = 'identifier') {
  if (typeof name !== 'string' || !VALID_IDENT_RE.test(name)) {
    throw Object.assign(new Error(`Invalid ${label}: "${String(name)}"`), { statusCode: 400 });
  }
  return name;
}

export function quoteIdent(name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) {
    throw Object.assign(new Error('Invalid SQL identifier'), { statusCode: 400 });
  }
  return '`' + name.replace(/`/g, '``') + '`';
}

export function assertValidBackupName(name) {
  if (typeof name !== 'string' || !SAFE_BACKUP_NAME_RE.test(name) || name.includes('..')) {
    throw Object.assign(
      new Error('Backup name must be 1-64 chars of [A-Za-z0-9._-], starting with alphanumeric, without ".."'),
      { statusCode: 400 },
    );
  }
  return name;
}

export function assertValidColType(rawType) {
  if (typeof rawType !== 'string') {
    throw Object.assign(new Error('Column type is required'), { statusCode: 400 });
  }
  const trimmed = rawType.trim();
  if (!SAFE_COL_TYPE_RE.test(trimmed)) {
    throw Object.assign(new Error(`Invalid column type: "${trimmed}"`), { statusCode: 400 });
  }
  return trimmed;
}

export function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  if (Buffer.isBuffer(val)) {
    return `X'${val.toString('hex')}'`;
  }
  const s = String(val);
  const escaped = s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0');
  return `'${escaped}'`;
}

function formatDefaultClause(defaultValue) {
  if (defaultValue === undefined || defaultValue === null || defaultValue === '') return '';
  const def = String(defaultValue).trim();
  if (!def) return '';
  if (/^(CURRENT_TIMESTAMP|NOW\(\)|NULL)$/i.test(def)) {
    return `DEFAULT ${def.toUpperCase()}`;
  }
  if (/^-?[0-9]+(\.[0-9]+)?$/.test(def)) {
    return `DEFAULT ${def}`;
  }
  return `DEFAULT ${sqlLiteral(def)}`;
}

export function buildColDefSql(col) {
  const name = assertValidIdent(col.name, 'column name');
  const ty = assertValidColType(col.type);
  const parts = [quoteIdent(name), ty];
  parts.push(col.nullable ? 'NULL' : 'NOT NULL');
  if (col.autoIncrement) parts.push('AUTO_INCREMENT');
  if (col.primaryKey) parts.push('PRIMARY KEY');
  else if (col.unique) parts.push('UNIQUE');
  const defClause = formatDefaultClause(col.defaultValue);
  if (defClause) parts.push(defClause);
  return parts.join(' ');
}

/**
 * Split a SQL script into individual statements, respecting single/double quotes,
 * backticks, `--` line comments, `#` line comments, and block comments.
 */
export function splitSqlStatements(script) {
  const out = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const next = i + 1 < script.length ? script[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        cur += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === '\\' && next) {
        cur += next;
        i++;
      } else if (ch === "'" && next === "'") {
        cur += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && next) {
        cur += next;
        i++;
      } else if (ch === '"' && next === '"') {
        cur += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`' && next === '`') {
        cur += next;
        i++;
      } else if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }

    if (ch === '-' && next === '-' && (i + 2 >= script.length || /\s/.test(script[i + 2]))) {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '#') {
      inLineComment = true;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      cur += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = cur.trim();
      if (trimmed.length > 0) out.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

export function buildCreateTableSql(tableName, cols, indexes) {
  const defs = [];
  const pkCols = [];
  const pkIdx = indexes.find((idx) => idx.name === 'PRIMARY');
  if (pkIdx) {
    pkCols.push(...pkIdx.columns);
  }
  for (const c of cols) {
    const parts = [quoteIdent(c.name), c.type || 'VARCHAR(255)'];
    parts.push(c.nullable ? 'NULL' : 'NOT NULL');
    if (c.extra && c.extra.toLowerCase().includes('auto_increment')) {
      parts.push('AUTO_INCREMENT');
    }
    const defClause = formatDefaultClause(c.defaultValue);
    if (defClause) parts.push(defClause);
    if (pkCols.length === 1 && pkCols[0] === c.name) {
      parts.push('PRIMARY KEY');
    }
    defs.push('  ' + parts.join(' '));
  }
  if (pkCols.length > 1) {
    defs.push(`  PRIMARY KEY (${pkCols.map(quoteIdent).join(', ')})`);
  }
  for (const idx of indexes) {
    if (idx.name === 'PRIMARY') continue;
    const kw = idx.unique ? 'UNIQUE KEY' : 'KEY';
    defs.push(`  ${kw} ${quoteIdent(idx.name)} (${idx.columns.map(quoteIdent).join(', ')})`);
  }
  return `CREATE TABLE ${quoteIdent(tableName)} (\n${defs.join(',\n')}\n);`;
}

export function formatCsv(columns, rows) {
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
    if (typeof v === 'object' && v.__blooddb_binary) return `0x${v.hex}`;
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };
  const lines = [columns.map(escape).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => escape(row[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function stripLeadingSqlComments(stmt) {
  let s = String(stmt || '');
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('#')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end === -1 ? '' : s.slice(end + 2);
    } else {
      break;
    }
  }
  return s;
}

function leadingKeywords(stmt) {
  const clean = stripLeadingSqlComments(stmt);
  const m = clean.match(/^([A-Za-z_]+)(?:\s+([A-Za-z_]+))?/);
  if (!m) return { first: '', second: '' };
  return { first: m[1].toUpperCase(), second: (m[2] || '').toUpperCase() };
}

const NON_TX_KEYWORDS = new Set([
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'RENAME',
  'BACKUP',
  'CHECKPOINT',
  'USE',
  'FLUSH',
  'LOCK',
  'UNLOCK',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'XA',
]);

/**
 * Preflight check for transactional SQL console batches.
 * BloodDB applies DDL outside transactions, and explicit transaction control
 * statements can end or replace the wrapper transaction.
 */
export function assertTransactionalBatchSafe(stmts) {
  for (let i = 0; i < stmts.length; i++) {
    const { first, second } = leadingKeywords(stmts[i]);
    if (
      NON_TX_KEYWORDS.has(first) ||
      (first === 'START' && second === 'TRANSACTION') ||
      (first === 'SET' && second === 'GLOBAL')
    ) {
      throw Object.assign(
        new Error(
          `Statement #${i + 1} (${first}${second ? ' ' + second : ''}) cannot be wrapped in a rollback transaction; uncheck "Wrap in transaction" to run DDL or explicit transaction control.`,
        ),
        { statusCode: 400 },
      );
    }
  }
}

const EXPLICIT_TX_KEYWORDS = new Set([
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'XA',
  'EXECUTE',
]);

const AUTOCOMMIT_LHS_RE = /^(?:(?:SESSION|GLOBAL|LOCAL)\s+|@@(?:(?:SESSION|GLOBAL|LOCAL)\.)?)?`?autocommit`?$/i;

/**
 * Split a comma-separated SET assignment list at top-level commas (outside
 * quotes, comments, and parentheses) and return true if any LHS targets the
 * `autocommit` system variable (never `@user_var` or RHS literals).
 */
function assignmentsTouchAutocommit(assignText) {
  const s = String(assignText || '');
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\' && next) { i++; continue; }
      if (ch === "'" && next === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && next) { i++; continue; }
      if (ch === '"' && next === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`' && next === '`') { cur += next; i++; continue; }
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === '-' && next === '-' && (i + 2 >= s.length || /\s/.test(s[i + 2]))) {
      inLineComment = true; i++; continue;
    }
    if (ch === '#') { inLineComment = true; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inBacktick = true; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const lhs = part.slice(0, eqIdx).replace(/:$/, '').trim();
    if (AUTOCOMMIT_LHS_RE.test(lhs)) return true;
  }
  return false;
}

/**
 * Locate the top-level `FOR` keyword in `SET STATEMENT <assignments> FOR <stmt>`,
 * returning `{ assignments, inner }` or null if not found.
 */
function splitSetStatementFor(cleanStmt) {
  const afterHeader = cleanStmt.replace(/^SET\s+STATEMENT\b/i, '');
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < afterHeader.length; i++) {
    const ch = afterHeader[i];
    const next = afterHeader[i + 1] || '';
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inSingle) {
      if (ch === '\\' && next) { i++; continue; }
      if (ch === "'" && next === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && next) { i++; continue; }
      if (ch === '"' && next === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '`' && next === '`') { i++; continue; }
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === '-' && next === '-' && (i + 2 >= afterHeader.length || /\s/.test(afterHeader[i + 2]))) {
      inLineComment = true; i++; continue;
    }
    if (ch === '#') { inLineComment = true; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inBacktick = true; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && /\bFOR\b/i.test(afterHeader.slice(i, i + 4))) {
      const prev = i === 0 ? ' ' : afterHeader[i - 1];
      const after = afterHeader[i + 3] || ' ';
      if (/\s/.test(prev) && /\s/.test(after) && /^FOR$/i.test(afterHeader.slice(i, i + 3))) {
        return {
          assignments: afterHeader.slice(0, i),
          inner: afterHeader.slice(i + 3).trim(),
        };
      }
    }
  }
  return null;
}

function stmtHasExplicitTxControl(stmt) {
  const clean = stripLeadingSqlComments(stmt);
  const { first, second } = leadingKeywords(clean);
  if (EXPLICIT_TX_KEYWORDS.has(first)) return true;
  if (first === 'START' && second === 'TRANSACTION') return true;
  if (first === 'SET') {
    if (second === 'STATEMENT') {
      const split = splitSetStatementFor(clean);
      if (!split) return true;
      if (assignmentsTouchAutocommit(split.assignments)) return true;
      return stmtHasExplicitTxControl(split.inner);
    }
    return assignmentsTouchAutocommit(clean.replace(/^SET\b/i, ''));
  }
  return false;
}

/**
 * Return true when any statement in the batch explicitly manages transactions
 * or autocommit so the panel preserves the connection's inherited autocommit
 * mode and never auto-commits unfinished explicit transactions.
 */
export function hasExplicitTxControl(stmts) {
  for (let i = 0; i < stmts.length; i++) {
    if (stmtHasExplicitTxControl(stmts[i])) return true;
  }
  return false;
}

/**
 * Preflight check for database-scoped SQL imports so a dump cannot silently
 * switch to another database (e.g., its original source database).
 */
export function assertScopedImportSafe(stmts) {
  for (let i = 0; i < stmts.length; i++) {
    const { first, second } = leadingKeywords(stmts[i]);
    if (
      first === 'USE' ||
      ((first === 'CREATE' || first === 'DROP' || first === 'ALTER') &&
        (second === 'DATABASE' || second === 'SCHEMA'))
    ) {
      throw Object.assign(
        new Error(
          `Statement #${i + 1} (${first}${second ? ' ' + second : ''}) changes or targets a database outside the selected destination. Remove database-level statements or re-export as a portable dump.`,
        ),
        { statusCode: 400 },
      );
    }
  }
}

export function formatTableSqlExport(tableName, cols, indexes, rows, opts = {}) {
  const ddl = opts.createTableSql || buildCreateTableSql(tableName, cols, indexes);
  const lines = [
    `-- BloodDB SQL Dump for table ${tableName}`,
    `-- Generated ${new Date().toISOString()}`,
  ];
  if (!opts.createTableSql) {
    lines.push(
      '-- Note: Schema reconstructed from information_schema (defaults, generated expressions, foreign keys, and FULLTEXT index kinds may not be represented if the server omits them).',
    );
  }
  lines.push('', ddl, '');
  const colNames = cols.map((c) => c.name);
  const colList = colNames.map(quoteIdent).join(', ');
  for (const row of rows) {
    const vals = colNames.map((cn) => sqlLiteral(row[cn])).join(', ');
    lines.push(`INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES (${vals});`);
  }
  lines.push('');
  return lines.join('\n');
}
