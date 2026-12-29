// BloodDB Web Admin Panel — Frontend SPA (zero external dependencies)

const state = {
  me: null,
  databases: [],
  expandedDbs: new Set(),
  tablesByDb: new Map(),
  treeFilter: '',
  scope: 'server', // 'server' | 'database' | 'table'
  db: null,
  table: null,
  tab: 'status',
  sqlHistory: [],
  browse: {
    page: 1,
    pageSize: 50,
    sortBy: '',
    sortDir: 'asc',
    searchCol: '',
    searchOp: '=',
    searchVal: '',
    selected: new Set(),
    lastData: null,
  },
  autoRefreshTimer: null,
};

const $ = (id) => document.getElementById(id);

function escHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0 B';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
  if (v < 1024 ** 3) return `${(v / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(v / (1024 ** 3)).toFixed(2)} GiB`;
}

function fmtUptime(secs) {
  const s = Number(secs) || 0;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${r}s`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function toast(message, kind = 'ok') {
  const host = $('toast-host');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(method, url, body = null) {
  const headers = { 'X-BloodDB-Admin': '1' };
  const opts = { method, headers, credentials: 'same-origin' };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(url, opts);
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401 && url !== '/api/login' && url !== '/api/me') {
    showLogin();
    throw new Error('Session expired — please sign in again');
  }
  if (!resp.ok) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.errno = data.errno;
    err.sqlState = data.sqlState;
    throw err;
  }
  return data;
}

// ── Modal helpers ──
function openModal(title, bodyHtml, buttons = []) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const foot = $('modal-foot');
  foot.innerHTML = '';
  for (const b of buttons) {
    const btn = document.createElement('button');
    btn.className = b.className || 'btn';
    btn.textContent = b.label;
    btn.type = b.type || 'button';
    btn.addEventListener('click', () => b.onClick && b.onClick(btn));
    foot.appendChild(btn);
  }
  $('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  $('modal-backdrop').classList.add('hidden');
  $('modal-body').innerHTML = '';
  $('modal-foot').innerHTML = '';
}

function confirmAction(title, message, confirmLabel, onConfirm) {
  openModal(
    title,
    `<p>${escHtml(message)}</p>`,
    [
      { label: 'Cancel', className: 'btn', onClick: closeModal },
      {
        label: confirmLabel,
        className: 'btn btn-danger',
        onClick: async (btn) => {
          btn.disabled = true;
          try {
            await onConfirm();
            closeModal();
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'err');
          }
        },
      },
    ],
  );
}

// ── Auth & Boot ──
function showLogin() {
  stopAutoRefresh();
  state.me = null;
  state.db = null;
  state.table = null;
  state.databases = [];
  state.tablesByDb.clear();
  state.expandedDbs.clear();
  state.sqlHistory = [];
  state.browse.lastData = null;
  state.browse.selected.clear();
  $('workspace').innerHTML = '';
  $('db-tree').innerHTML = '';
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

async function showApp(me) {
  state.me = me;
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('conn-badge').textContent = `${me.user}@${me.host}:${me.port} (${me.serverVersion})`;
  await refreshDatabases();
  navigate('server', null, null, 'status');
}

function stopAutoRefresh() {
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
}

async function refreshDatabases() {
  const { databases } = await api('GET', '/api/databases');
  state.databases = databases;
  for (const dbName of [...state.expandedDbs]) {
    if (!databases.some((d) => d.name === dbName)) {
      state.expandedDbs.delete(dbName);
      state.tablesByDb.delete(dbName);
    } else {
      await loadTablesForDb(dbName);
    }
  }
  renderTree();
}

async function loadTablesForDb(dbName) {
  const data = await api('GET', `/api/databases/${encodeURIComponent(dbName)}/tables`);
  state.tablesByDb.set(dbName, data.tables);
  return data.tables;
}

// ── Navigation ──
function navigate(scope, db, table, tab) {
  stopAutoRefresh();
  state.scope = scope;
  state.db = db;
  state.table = table;
  if (tab) {
    state.tab = tab;
  } else if (scope === 'server') {
    state.tab = 'status';
  } else if (scope === 'database') {
    state.tab = 'tables';
  } else {
    state.tab = 'browse';
  }
  if (scope === 'table') {
    state.browse.page = 1;
    state.browse.sortBy = '';
    state.browse.sortDir = 'asc';
    state.browse.searchCol = '';
    state.browse.searchVal = '';
    state.browse.selected.clear();
  }
  renderTree();
  renderBreadcrumbs();
  renderTabs();
  renderWorkspace();
}

function renderTree() {
  const nav = $('db-tree');
  const q = state.treeFilter.trim().toLowerCase();
  if (state.databases.length === 0) {
    nav.innerHTML = '<div class="muted" style="padding:10px 8px;font-size:12.5px">No databases yet.</div>';
    return;
  }
  let html = '';
  for (const d of state.databases) {
    const tables = state.tablesByDb.get(d.name) || [];
    const expanded = state.expandedDbs.has(d.name);
    const dbMatches = !q || d.name.toLowerCase().includes(q);
    const matchedTables = q ? tables.filter((t) => t.name.toLowerCase().includes(q)) : tables;
    if (q && !dbMatches && matchedTables.length === 0) continue;

    const dbActive = state.scope === 'database' && state.db === d.name ? 'active' : '';
    html += `<button class="tree-db-row ${dbActive}" data-tree-db="${escHtml(d.name)}">
      <span class="tree-chev" data-toggle-db="${escHtml(d.name)}">${expanded ? '&#x25BE;' : '&#x25B8;'}</span>
      <span class="tree-name">${escHtml(d.name)}</span>
      <span class="tree-count">${d.tableCount}</span>
    </button>`;

    if (expanded || (q && matchedTables.length > 0)) {
      const list = q && !dbMatches ? matchedTables : tables;
      for (const t of list) {
        const tActive = state.scope === 'table' && state.db === d.name && state.table === t.name ? 'active' : '';
        html += `<button class="tree-tbl-row ${tActive}" data-tree-table-db="${escHtml(d.name)}" data-tree-table="${escHtml(t.name)}">
          <span class="tree-name">${escHtml(t.name)}</span>
          <span class="tree-count">${t.rowCount}</span>
        </button>`;
      }
    }
  }
  nav.innerHTML = html;

  nav.querySelectorAll('[data-tree-db]').forEach((btn) => {
    btn.addEventListener('click', async (ev) => {
      const dbName = btn.dataset.treeDb;
      const clickedChev = ev.target.dataset && ev.target.dataset.toggleDb;
      if (clickedChev) {
        if (state.expandedDbs.has(dbName)) {
          state.expandedDbs.delete(dbName);
          renderTree();
        } else {
          state.expandedDbs.add(dbName);
          await loadTablesForDb(dbName);
          renderTree();
        }
        return;
      }
      state.expandedDbs.add(dbName);
      await loadTablesForDb(dbName);
      navigate('database', dbName, null, 'tables');
    });
  });

  nav.querySelectorAll('[data-tree-table]').forEach((btn) => {
    btn.addEventListener('click', () => {
      navigate('table', btn.dataset.treeTableDb, btn.dataset.treeTable, 'browse');
    });
  });
}

function renderBreadcrumbs() {
  const el = $('breadcrumbs');
  const parts = [];
  if (state.scope === 'server') {
    parts.push(`<span class="crumb-current">Server (${escHtml(state.me.host)}:${state.me.port})</span>`);
  } else {
    parts.push(`<button class="crumb-btn" id="crumb-srv">Server</button>`);
    parts.push(`<span class="crumb-sep">/</span>`);
    if (state.scope === 'database') {
      parts.push(`<span class="crumb-current">${escHtml(state.db)}</span>`);
    } else {
      parts.push(`<button class="crumb-btn" id="crumb-db">${escHtml(state.db)}</button>`);
      parts.push(`<span class="crumb-sep">/</span>`);
      parts.push(`<span class="crumb-current">${escHtml(state.table)}</span>`);
    }
  }
  el.innerHTML = parts.join('');
  const srvBtn = $('crumb-srv');
  if (srvBtn) srvBtn.addEventListener('click', () => navigate('server', null, null, 'status'));
  const dbBtn = $('crumb-db');
  if (dbBtn) dbBtn.addEventListener('click', () => navigate('database', state.db, null, 'tables'));
}

function getTabsForScope() {
  if (state.scope === 'server') {
    return [
      { id: 'status', label: 'Status' },
      { id: 'databases', label: 'Databases' },
      { id: 'sql', label: 'SQL' },
      { id: 'variables', label: 'Variables' },
      { id: 'operations', label: 'Operations' },
    ];
  }
  if (state.scope === 'database') {
    return [
      { id: 'tables', label: 'Tables' },
      { id: 'sql', label: 'SQL' },
      { id: 'export_import', label: 'Export / Import' },
    ];
  }
  return [
    { id: 'browse', label: 'Browse' },
    { id: 'structure', label: 'Structure' },
    { id: 'sql', label: 'SQL' },
    { id: 'insert', label: 'Insert' },
    { id: 'export', label: 'Export' },
    { id: 'table_ops', label: 'Operations' },
  ];
}

function renderTabs() {
  const bar = $('tab-bar');
  const tabs = getTabsForScope();
  bar.innerHTML = tabs
    .map(
      (t) =>
        `<button class="tab-btn ${state.tab === t.id ? 'active' : ''}" data-tab="${t.id}">${escHtml(t.label)}</button>`,
    )
    .join('');
  bar.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stopAutoRefresh();
      state.tab = btn.dataset.tab;
      renderTabs();
      renderWorkspace();
    });
  });
}

async function renderWorkspace() {
  const ws = $('workspace');
  ws.innerHTML = '<div class="muted">Loading...</div>';
  try {
    if (state.scope === 'server') {
      if (state.tab === 'status') return await viewServerStatus(ws);
      if (state.tab === 'databases') return await viewServerDatabases(ws);
      if (state.tab === 'sql') return viewSqlConsole(ws, null, null);
      if (state.tab === 'variables') return await viewServerVariables(ws);
      if (state.tab === 'operations') return await viewServerOperations(ws);
    } else if (state.scope === 'database') {
      if (state.tab === 'tables') return await viewDatabaseTables(ws);
      if (state.tab === 'sql') return viewSqlConsole(ws, state.db, null);
      if (state.tab === 'export_import') return viewDatabaseExportImport(ws);
    } else if (state.scope === 'table') {
      if (state.tab === 'browse') return await viewTableBrowse(ws);
      if (state.tab === 'structure') return await viewTableStructure(ws);
      if (state.tab === 'sql') {
        return viewSqlConsole(ws, state.db, `SELECT * FROM \`${state.table}\` LIMIT 50;`);
      }
      if (state.tab === 'insert') return await viewTableInsert(ws);
      if (state.tab === 'export') return viewTableExport(ws);
      if (state.tab === 'table_ops') return viewTableOperations(ws);
    }
  } catch (err) {
    ws.innerHTML = `<div class="alert alert-error">${escHtml(err.message)}</div>`;
  }
}

// ═══════════════════════════════════════════════════════════════════
// SERVER VIEWS
// ═══════════════════════════════════════════════════════════════════

async function viewServerStatus(ws) {
  const data = await api('GET', '/api/status');
  const st = data.status;
  const kpis = [
    ['Uptime', fmtUptime(st.Uptime)],
    ['Connections', `${st.Threads_connected || 0} active / ${st.Connections || 0} total`],
    ['Questions', Number(st.Questions || 0).toLocaleString()],
    ['Memory RSS', fmtBytes(st.Memory_rss_bytes)],
    ['WAL Size', fmtBytes(st.Wal_bytes)],
    ['Checkpoints', st.Checkpoints_total || '0'],
    ['Snapshot Rows', Number(st.Last_snapshot_live_rows || 0).toLocaleString()],
    ['Databases / Tables', `${data.databaseCount} / ${data.tableCount}`],
  ];

  const rowsHtml = Object.entries(st)
    .map(
      ([k, v]) => `<tr><td class="mono">${escHtml(k)}</td><td class="mono">${escHtml(v)}</td></tr>`,
    )
    .join('');

  ws.innerHTML = `
    <div class="kpi-grid">
      ${kpis
        .map(
          ([label, val]) =>
            `<div class="kpi-card"><div class="kpi-label">${escHtml(label)}</div><div class="kpi-val">${escHtml(val)}</div></div>`,
        )
        .join('')}
    </div>
    <div class="panel">
      <div class="panel-head">
        <h2>Server Status (SHOW STATUS)</h2>
        <div class="toolbar">
          <label class="check-inline">
            <input type="checkbox" id="status-autorefresh" ${state.autoRefreshTimer ? 'checked' : ''} />
            Auto-refresh (3s)
          </label>
          <button class="btn btn-sm" id="btn-status-refresh">Refresh</button>
          <button class="btn btn-primary btn-sm" id="btn-quick-checkpoint">Run Checkpoint</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Variable_name</th><th>Value</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  $('btn-status-refresh').addEventListener('click', () => viewServerStatus(ws));
  $('status-autorefresh').addEventListener('change', (ev) => {
    stopAutoRefresh();
    if (ev.target.checked) {
      state.autoRefreshTimer = setInterval(() => {
        if (state.scope === 'server' && state.tab === 'status') viewServerStatus(ws);
      }, 3000);
    }
  });
  $('btn-quick-checkpoint').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await api('POST', '/api/ops/checkpoint', {});
      toast(`Checkpoint complete (${r.durationMs} ms)`);
      await viewServerStatus(ws);
    } catch (err) {
      toast(err.message, 'err');
      ev.target.disabled = false;
    }
  });
}

async function viewServerDatabases(ws) {
  await refreshDatabases();
  const rowsHtml = state.databases
    .map(
      (d) => `<tr>
        <td><strong>${escHtml(d.name)}</strong></td>
        <td class="mono">${d.tableCount}</td>
        <td>
          <div class="toolbar">
            <button class="btn btn-sm" data-open-db="${escHtml(d.name)}">Open</button>
            <a class="btn btn-sm" href="/api/databases/${encodeURIComponent(d.name)}/export?format=sql">Export SQL</a>
            <button class="btn btn-danger btn-sm" data-drop-db="${escHtml(d.name)}">Drop</button>
          </div>
        </td>
      </tr>`,
    )
    .join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Create Database</h2></div>
      <div class="panel-body">
        <form id="create-db-form" class="toolbar">
          <input id="new-db-name" type="text" placeholder="Database name (e.g. analytics)" required style="min-width:260px" />
          <button type="submit" class="btn btn-primary">Create Database</button>
        </form>
      </div>
    </div>
    <div class="panel">
      <div class="panel-head"><h2>Databases (${state.databases.length})</h2></div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Database</th><th>Tables</th><th>Actions</th></tr></thead>
          <tbody>${rowsHtml || '<tr><td colspan="3" class="muted">No databases found.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  $('create-db-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = $('new-db-name').value.trim();
    if (!name) return;
    try {
      await api('POST', '/api/databases', { name });
      toast(`Database "${name}" created`);
      await refreshDatabases();
      await viewServerDatabases(ws);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  ws.querySelectorAll('[data-open-db]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.expandedDbs.add(b.dataset.openDb);
      await loadTablesForDb(b.dataset.openDb);
      navigate('database', b.dataset.openDb, null, 'tables');
    });
  });

  ws.querySelectorAll('[data-drop-db]').forEach((b) => {
    b.addEventListener('click', () => {
      const dbName = b.dataset.dropDb;
      confirmAction('Drop Database', `Permanently drop database "${dbName}" and all of its tables?`, 'Drop Database', async () => {
        await api('DELETE', `/api/databases/${encodeURIComponent(dbName)}`);
        toast(`Database "${dbName}" dropped`);
        await refreshDatabases();
        await viewServerDatabases(ws);
      });
    });
  });
}

async function viewServerVariables(ws) {
  const data = await api('GET', '/api/status');
  const keys = [...new Set([...Object.keys(data.globalVariables), ...Object.keys(data.sessionVariables)])].sort();

  const renderRows = (filter) => {
    const q = filter.trim().toLowerCase();
    return keys
      .filter((k) => !q || k.toLowerCase().includes(q))
      .map(
        (k) => `<tr>
          <td class="mono">${escHtml(k)}</td>
          <td class="mono">${escHtml(data.globalVariables[k] ?? '')}</td>
          <td class="mono">${escHtml(data.sessionVariables[k] ?? '')}</td>
        </tr>`,
      )
      .join('');
  };

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>Server Variables</h2>
        <input id="var-filter" type="search" placeholder="Filter variables..." style="width:240px" />
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Variable_name</th><th>GLOBAL Value</th><th>SESSION Value</th></tr></thead>
          <tbody id="var-tbody">${renderRows('')}</tbody>
        </table>
      </div>
    </div>
  `;

  $('var-filter').addEventListener('input', (ev) => {
    $('var-tbody').innerHTML = renderRows(ev.target.value);
  });
}

async function viewServerOperations(ws) {
  const [statusData, backupData] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/ops/backups')]);
  const st = statusData.status;

  const backupRows = backupData.backups
    .map((b) => {
      const m = b.manifest || {};
      return `<tr>
        <td class="mono"><strong>${escHtml(b.name)}</strong></td>
        <td class="mono">${escHtml(m.checkpoint_id ?? '-')}</td>
        <td class="mono">${m.snapshot_bytes ? fmtBytes(m.snapshot_bytes) : '-'}</td>
        <td class="mono">${m.wal_bytes ? fmtBytes(m.wal_bytes) : '-'}</td>
        <td class="mono">${escHtml(b.createdAt.replace('T', ' ').slice(0, 19))}</td>
        <td class="mono muted">${escHtml(b.path)}</td>
      </tr>`;
    })
    .join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>WAL Checkpoint</h2></div>
      <div class="panel-body">
        <p class="muted" style="margin-top:0">
          Compacts WAL frames into a fresh copy-on-write snapshot. Current WAL since checkpoint:
          <strong class="mono">${fmtBytes(st.Wal_bytes_since_checkpoint)}</strong>
          (${escHtml(st.Wal_frames_since_checkpoint || '0')} frames, ${escHtml(st.Checkpoints_total || '0')} checkpoints completed).
        </p>
        <button id="btn-run-ckpt" class="btn btn-primary">Execute CHECKPOINT</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Online Consistent Backup (BACKUP TO)</h2></div>
      <div class="panel-body">
        <p class="muted" style="margin-top:0">
          Creates a crash-consistent snapshot + WAL + manifest inside the configured backup directory
          (<span class="mono">${escHtml(backupData.backupRoot)}</span>).
        </p>
        <form id="backup-form" class="toolbar">
          <input id="backup-name" type="text" placeholder="Optional backup name (e.g. pre-release-1)" style="min-width:290px" />
          <button type="submit" class="btn btn-primary">Create Online Backup</button>
        </form>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Existing Backups (${backupData.backups.length})</h2></div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Name</th><th>Checkpoint ID</th><th>Snapshot</th><th>WAL</th><th>Created (UTC)</th><th>Path</th></tr></thead>
          <tbody>${backupRows || '<tr><td colspan="6" class="muted">No backups yet.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  $('btn-run-ckpt').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await api('POST', '/api/ops/checkpoint', {});
      toast(`Checkpoint finished in ${r.durationMs} ms`);
      await viewServerOperations(ws);
    } catch (err) {
      toast(err.message, 'err');
      ev.target.disabled = false;
    }
  });

  $('backup-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = $('backup-name').value.trim();
    try {
      const r = await api('POST', '/api/ops/backup', name ? { name } : {});
      toast(`Backup "${r.name}" created in ${r.durationMs} ms`);
      await viewServerOperations(ws);
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

// ═══════════════════════════════════════════════════════════════════
// DATABASE VIEWS
// ═══════════════════════════════════════════════════════════════════

async function viewDatabaseTables(ws) {
  const tables = await loadTablesForDb(state.db);
  renderTree();

  const rowsHtml = tables
    .map(
      (t) => `<tr>
        <td><button class="crumb-btn" style="padding:0;font-weight:600;color:var(--text)" data-browse-tbl="${escHtml(t.name)}">${escHtml(t.name)}</button></td>
        <td class="mono">${t.rowCount.toLocaleString()}</td>
        <td class="mono">${t.columnCount}</td>
        <td class="mono">${t.autoIncrement ?? '-'}</td>
        <td class="mono muted">${escHtml(t.collation)}</td>
        <td>
          <div class="toolbar">
            <button class="btn btn-sm" data-browse-tbl="${escHtml(t.name)}">Browse</button>
            <button class="btn btn-sm" data-struct-tbl="${escHtml(t.name)}">Structure</button>
            <button class="btn btn-sm" data-insert-tbl="${escHtml(t.name)}">Insert</button>
            <a class="btn btn-sm" href="/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(t.name)}/export?format=sql">Export</a>
            <button class="btn btn-danger btn-sm" data-trunc-tbl="${escHtml(t.name)}">Empty</button>
            <button class="btn btn-danger btn-sm" data-drop-tbl="${escHtml(t.name)}">Drop</button>
          </div>
        </td>
      </tr>`,
    )
    .join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>Tables in ${escHtml(state.db)} (${tables.length})</h2>
        <div class="toolbar">
          <button id="btn-create-table" class="btn btn-primary btn-sm">+ Create Table</button>
          <button id="btn-refresh-tbls" class="btn btn-sm">Refresh</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Table</th><th>Rows</th><th>Columns</th><th>AUTO_INCREMENT</th><th>Collation</th><th>Actions</th></tr></thead>
          <tbody>${rowsHtml || '<tr><td colspan="6" class="muted">No tables in this database yet. Click "+ Create Table" to add one.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  $('btn-refresh-tbls').addEventListener('click', () => viewDatabaseTables(ws));
  $('btn-create-table').addEventListener('click', () => openCreateTableModal(ws));

  ws.querySelectorAll('[data-browse-tbl]').forEach((b) =>
    b.addEventListener('click', () => navigate('table', state.db, b.dataset.browseTbl, 'browse')),
  );
  ws.querySelectorAll('[data-struct-tbl]').forEach((b) =>
    b.addEventListener('click', () => navigate('table', state.db, b.dataset.structTbl, 'structure')),
  );
  ws.querySelectorAll('[data-insert-tbl]').forEach((b) =>
    b.addEventListener('click', () => navigate('table', state.db, b.dataset.insertTbl, 'insert')),
  );
  ws.querySelectorAll('[data-trunc-tbl]').forEach((b) =>
    b.addEventListener('click', () => {
      const t = b.dataset.truncTbl;
      confirmAction('Truncate Table', `Delete ALL rows from "${state.db}.${t}"?`, 'Truncate', async () => {
        await api('POST', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(t)}/truncate`, {});
        toast(`Table "${t}" emptied`);
        await viewDatabaseTables(ws);
      });
    }),
  );
  ws.querySelectorAll('[data-drop-tbl]').forEach((b) =>
    b.addEventListener('click', () => {
      const t = b.dataset.dropTbl;
      confirmAction('Drop Table', `Permanently drop table "${state.db}.${t}"?`, 'Drop Table', async () => {
        await api('DELETE', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(t)}`);
        toast(`Table "${t}" dropped`);
        await refreshDatabases();
        await viewDatabaseTables(ws);
      });
    }),
  );
}

function openCreateTableModal(ws) {
  const defaultCols = [
    { name: 'id', type: 'INT', nullable: false, primaryKey: true, autoIncrement: true, unique: false, defaultValue: '' },
    { name: 'name', type: 'VARCHAR(255)', nullable: false, primaryKey: false, autoIncrement: false, unique: false, defaultValue: '' },
  ];

  const rowTpl = (c) => `<div class="col-builder-row">
    <input class="cb-name" type="text" placeholder="col_name" value="${escHtml(c.name)}" />
    <input class="cb-type" type="text" placeholder="INT / VARCHAR(100) / DECIMAL(18,2)" value="${escHtml(c.type)}" />
    <input class="cb-def" type="text" placeholder="Default" value="${escHtml(c.defaultValue)}" />
    <label class="check-inline"><input class="cb-null" type="checkbox" ${c.nullable ? 'checked' : ''} />NULL</label>
    <label class="check-inline"><input class="cb-pk" type="checkbox" ${c.primaryKey ? 'checked' : ''} />PK</label>
    <label class="check-inline"><input class="cb-ai" type="checkbox" ${c.autoIncrement ? 'checked' : ''} />AI</label>
    <button type="button" class="icon-btn cb-rm" title="Remove">&times;</button>
  </div>`;

  openModal(
    `Create Table in ${state.db}`,
    `<div class="form-stack">
      <label class="field">
        <span>Table Name</span>
        <input id="ct-name" type="text" placeholder="e.g. orders" required />
      </label>
      <div>
        <div class="toolbar" style="justify-content:space-between;margin-bottom:8px">
          <span class="muted" style="font-size:12px;font-weight:600">Columns</span>
          <button type="button" id="ct-add-col" class="btn btn-sm">+ Add Column</button>
        </div>
        <div id="ct-cols">${defaultCols.map(rowTpl).join('')}</div>
      </div>
    </div>`,
    [
      { label: 'Cancel', className: 'btn', onClick: closeModal },
      {
        label: 'Create Table',
        className: 'btn btn-primary',
        onClick: async (btn) => {
          const name = $('ct-name').value.trim();
          const cols = [...$('ct-cols').querySelectorAll('.col-builder-row')]
            .map((r) => ({
              name: r.querySelector('.cb-name').value.trim(),
              type: r.querySelector('.cb-type').value.trim(),
              defaultValue: r.querySelector('.cb-def').value.trim(),
              nullable: r.querySelector('.cb-null').checked,
              primaryKey: r.querySelector('.cb-pk').checked,
              autoIncrement: r.querySelector('.cb-ai').checked,
            }))
            .filter((c) => c.name);
          if (!name || cols.length === 0) {
            toast('Table name and at least one column are required', 'err');
            return;
          }
          btn.disabled = true;
          try {
            await api('POST', `/api/databases/${encodeURIComponent(state.db)}/tables`, { name, columns: cols });
            toast(`Table "${name}" created`);
            closeModal();
            await refreshDatabases();
            await viewDatabaseTables(ws);
          } catch (err) {
            toast(err.message, 'err');
            btn.disabled = false;
          }
        },
      },
    ],
  );

  const wireRemovers = () => {
    $('ct-cols').querySelectorAll('.cb-rm').forEach((b) => {
      b.onclick = () => b.closest('.col-builder-row').remove();
    });
  };
  wireRemovers();
  $('ct-add-col').addEventListener('click', () => {
    $('ct-cols').insertAdjacentHTML(
      'beforeend',
      rowTpl({ name: '', type: 'VARCHAR(255)', nullable: true, primaryKey: false, autoIncrement: false, defaultValue: '' }),
    );
    wireRemovers();
  });
}

function viewDatabaseExportImport(ws) {
  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Export Database: ${escHtml(state.db)}</h2></div>
      <div class="panel-body">
        <p class="muted" style="margin-top:0">Downloads all table definitions and row data as a standard SQL script.</p>
        <a class="btn btn-primary" href="/api/databases/${encodeURIComponent(state.db)}/export?format=sql">Download ${escHtml(state.db)}.sql</a>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Import SQL Script into ${escHtml(state.db)}</h2></div>
      <div class="panel-body form-stack">
        <div class="toolbar">
          <input type="file" id="import-file" accept=".sql,.txt" />
          <label class="check-inline">
            <input type="checkbox" id="import-stop-err" checked /> Stop on first error
          </label>
        </div>
        <textarea id="import-sql" class="sql-editor" placeholder="Paste SQL statements here or choose a .sql file above..."></textarea>
        <div><button id="btn-run-import" class="btn btn-primary">Run SQL Import</button></div>
        <div id="import-results"></div>
      </div>
    </div>
  `;

  $('import-file').addEventListener('change', async (ev) => {
    const f = ev.target.files[0];
    if (f) $('import-sql').value = await f.text();
  });

  $('btn-run-import').addEventListener('click', async (ev) => {
    const sql = $('import-sql').value;
    if (!sql.trim()) return toast('Provide SQL to import', 'err');
    ev.target.disabled = true;
    try {
      const r = await api('POST', `/api/databases/${encodeURIComponent(state.db)}/import`, {
        sql,
        stopOnError: $('import-stop-err').checked,
      });
      await refreshDatabases();
      const rows = r.results
        .map(
          (item) => `<tr>
            <td class="mono">${item.index}</td>
            <td><span class="pill ${item.ok ? 'pill-ok' : 'pill-err'}">${item.ok ? 'OK' : 'ERR'}</span></td>
            <td class="mono">${escHtml(item.sql)}</td>
            <td class="mono">${item.ok ? `${item.affectedRows} rows` : escHtml(item.error)}</td>
            <td class="mono">${item.durationMs} ms</td>
          </tr>`,
        )
        .join('');
      $('import-results').innerHTML = `
        <div class="alert ${r.ok ? 'alert-ok' : 'alert-error'}" style="margin-bottom:10px">
          Executed ${r.succeeded}/${r.total} statements (${r.failed} failed) in ${r.durationMs} ms.
        </div>
        <div class="table-wrap"><table class="grid">
          <thead><tr><th>#</th><th>Status</th><th>Statement</th><th>Detail</th><th>Time</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>
      `;
      toast(r.ok ? `Imported ${r.succeeded} statements` : `Import finished with ${r.failed} error(s)`, r.ok ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      ev.target.disabled = false;
    }
  });
}

// ═══════════════════════════════════════════════════════════════════
// TABLE VIEWS
// ═══════════════════════════════════════════════════════════════════

function isBinaryCell(val) {
  return Boolean(val && typeof val === 'object' && val.__blooddb_binary === true);
}

function formatCellPreview(val) {
  if (isBinaryCell(val)) {
    const preview = val.hex.length > 32 ? val.hex.slice(0, 32) + '...' : val.hex;
    return `0x${preview} (${val.length} B)`;
  }
  return String(val);
}

function extractRowKey(row, editableKeyColumns) {
  if (!Array.isArray(editableKeyColumns) || editableKeyColumns.length === 0) return null;
  const key = {};
  for (const c of editableKeyColumns) key[c] = row[c] === undefined ? null : row[c];
  return key;
}

async function viewTableBrowse(ws) {
  const b = state.browse;
  const qs = new URLSearchParams({
    page: String(b.page),
    pageSize: String(b.pageSize),
    sortBy: b.sortBy,
    sortDir: b.sortDir,
    searchCol: b.searchCol,
    searchOp: b.searchOp,
    searchVal: b.searchVal,
  });
  const data = await api(
    'GET',
    `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rows?${qs}`,
  );
  b.lastData = data;
  b.selected.clear();

  const hasStableKey = Array.isArray(data.editableKeyColumns) && data.editableKeyColumns.length > 0;
  const noKeyTip = 'Row editing/deletion requires a PRIMARY KEY or non-null UNIQUE key; use SQL Console';
  const totalPages = Math.max(1, Math.ceil(data.totalRows / data.pageSize));
  const colOpts = data.columns
    .map((c) => `<option value="${escHtml(c.name)}" ${b.searchCol === c.name ? 'selected' : ''}>${escHtml(c.name)}</option>`)
    .join('');

  const headCols = data.columns
    .map((c) => {
      const arrow = b.sortBy === c.name ? (b.sortDir === 'asc' ? ' &#x25B4;' : ' &#x25BE;') : '';
      const keyTag = c.key === 'PRI' ? ' <span class="pill pill-pri">PK</span>' : '';
      return `<th class="sortable" data-sort="${escHtml(c.name)}">${escHtml(c.name)}${keyTag}${arrow}</th>`;
    })
    .join('');

  const bodyRows = data.rows
    .map((row, idx) => {
      const cells = data.columns
        .map((c) => {
          const val = row[c.name];
          if (val === null || val === undefined) {
            return `<td><span class="pill pill-null">NULL</span></td>`;
          }
          const text = formatCellPreview(val);
          return `<td class="mono" title="${escHtml(text)}">${escHtml(text)}</td>`;
        })
        .join('');
      return `<tr>
        <td><input type="checkbox" class="row-sel" data-row-idx="${idx}" ${hasStableKey ? '' : `disabled title="${noKeyTip}"`} /></td>
        <td>
          <div class="toolbar">
            <button class="btn btn-sm" data-edit-row="${idx}" ${hasStableKey ? '' : `disabled title="${noKeyTip}"`}>Edit</button>
            <button class="btn btn-danger btn-sm" data-del-row="${idx}" ${hasStableKey ? '' : `disabled title="${noKeyTip}"`}>Del</button>
          </div>
        </td>
        ${cells}
      </tr>`;
    })
    .join('');

  ws.innerHTML = `
    <div class="panel">
      ${hasStableKey ? '' : `<div class="alert" style="margin:10px 12px 0">This table has no PRIMARY KEY or non-null UNIQUE key. Row Edit/Delete buttons are disabled to prevent modifying ambiguous rows; use the SQL Console instead.</div>`}
      <div class="panel-head">
        <form id="browse-filter-form" class="toolbar">
          <select id="bf-col"><option value="">-- Filter column --</option>${colOpts}</select>
          <select id="bf-op">
            ${['=', '!=', 'LIKE', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL']
              .map((op) => `<option value="${op}" ${b.searchOp === op ? 'selected' : ''}>${op}</option>`)
              .join('')}
          </select>
          <input id="bf-val" type="text" placeholder="Value..." value="${escHtml(b.searchVal)}" style="width:180px" />
          <button type="submit" class="btn btn-sm btn-primary">Filter</button>
          ${b.searchCol ? '<button type="button" id="bf-clear" class="btn btn-sm">Clear</button>' : ''}
        </form>
        <div class="toolbar">
          <span class="muted mono">${data.totalRows.toLocaleString()} rows &middot; ${data.durationMs} ms</span>
          <button id="btn-bulk-del" class="btn btn-danger btn-sm hidden">Delete Selected</button>
          <button id="btn-goto-insert" class="btn btn-primary btn-sm">+ Insert Row</button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th style="width:32px"><input type="checkbox" id="sel-all-rows" ${hasStableKey ? '' : `disabled title="${noKeyTip}"`} /></th>
              <th style="width:110px">Actions</th>
              ${headCols}
            </tr>
          </thead>
          <tbody>
            ${bodyRows || `<tr><td colspan="${data.columns.length + 2}" class="muted">No rows match this query.</td></tr>`}
          </tbody>
        </table>
      </div>

      <div class="pager">
        <div class="toolbar">
          <button class="btn btn-sm" id="pg-prev" ${b.page <= 1 ? 'disabled' : ''}>&laquo; Prev</button>
          <span>Page <strong>${b.page}</strong> of <strong>${totalPages}</strong></span>
          <button class="btn btn-sm" id="pg-next" ${b.page >= totalPages ? 'disabled' : ''}>Next &raquo;</button>
        </div>
        <div class="toolbar">
          <span class="muted">Rows per page:</span>
          <select id="pg-size">
            ${[25, 50, 100, 200]
              .map((n) => `<option value="${n}" ${b.pageSize === n ? 'selected' : ''}>${n}</option>`)
              .join('')}
          </select>
        </div>
      </div>
    </div>
  `;

  $('browse-filter-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    b.searchCol = $('bf-col').value;
    b.searchOp = $('bf-op').value;
    b.searchVal = $('bf-val').value;
    b.page = 1;
    viewTableBrowse(ws);
  });
  if ($('bf-clear')) {
    $('bf-clear').addEventListener('click', () => {
      b.searchCol = '';
      b.searchVal = '';
      b.page = 1;
      viewTableBrowse(ws);
    });
  }

  ws.querySelectorAll('[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const col = th.dataset.sort;
      if (b.sortBy === col) b.sortDir = b.sortDir === 'asc' ? 'desc' : 'asc';
      else {
        b.sortBy = col;
        b.sortDir = 'asc';
      }
      b.page = 1;
      viewTableBrowse(ws);
    });
  });

  $('pg-prev').addEventListener('click', () => {
    if (b.page > 1) {
      b.page--;
      viewTableBrowse(ws);
    }
  });
  $('pg-next').addEventListener('click', () => {
    if (b.page < totalPages) {
      b.page++;
      viewTableBrowse(ws);
    }
  });
  $('pg-size').addEventListener('change', (ev) => {
    b.pageSize = Number(ev.target.value);
    b.page = 1;
    viewTableBrowse(ws);
  });
  $('btn-goto-insert').addEventListener('click', () => {
    state.tab = 'insert';
    renderTabs();
    renderWorkspace();
  });

  const syncBulkBtn = () => {
    const btn = $('btn-bulk-del');
    if (b.selected.size > 0) {
      btn.classList.remove('hidden');
      btn.textContent = `Delete Selected (${b.selected.size})`;
    } else {
      btn.classList.add('hidden');
    }
  };

  $('sel-all-rows').addEventListener('change', (ev) => {
    ws.querySelectorAll('.row-sel').forEach((cb) => {
      cb.checked = ev.target.checked;
      const idx = Number(cb.dataset.rowIdx);
      if (ev.target.checked) b.selected.add(idx);
      else b.selected.delete(idx);
    });
    syncBulkBtn();
  });
  ws.querySelectorAll('.row-sel').forEach((cb) => {
    cb.addEventListener('change', () => {
      const idx = Number(cb.dataset.rowIdx);
      if (cb.checked) b.selected.add(idx);
      else b.selected.delete(idx);
      syncBulkBtn();
    });
  });

  $('btn-bulk-del').addEventListener('click', () => {
    const keys = [...b.selected].map((idx) => extractRowKey(data.rows[idx], data.editableKeyColumns)).filter(Boolean);
    if (keys.length === 0) return toast('Table has no PRIMARY KEY or non-null UNIQUE key', 'err');
    confirmAction('Delete Rows', `Delete ${keys.length} selected row(s) from "${state.table}"?`, 'Delete', async () => {
      await api('DELETE', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rows`, {
        keys,
      });
      toast(`Deleted ${keys.length} row(s)`);
      await loadTablesForDb(state.db);
      renderTree();
      await viewTableBrowse(ws);
    });
  });

  ws.querySelectorAll('[data-del-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = data.rows[Number(btn.dataset.delRow)];
      const key = extractRowKey(row, data.editableKeyColumns);
      if (!key) return toast('Table has no PRIMARY KEY or non-null UNIQUE key', 'err');
      confirmAction('Delete Row', `Delete this row from "${state.table}"?`, 'Delete', async () => {
        await api('DELETE', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rows`, {
          key,
        });
        toast('Row deleted');
        await loadTablesForDb(state.db);
        renderTree();
        await viewTableBrowse(ws);
      });
    });
  });

  ws.querySelectorAll('[data-edit-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = data.rows[Number(btn.dataset.editRow)];
      openEditRowModal(ws, data, row);
    });
  });
}

function openEditRowModal(ws, data, row) {
  const key = extractRowKey(row, data.editableKeyColumns);
  if (!key) return toast('Table has no PRIMARY KEY or non-null UNIQUE key', 'err');

  const originals = new Map();
  const fieldsHtml = data.columns
    .map((c) => {
      const val = row[c.name];
      const isNull = val === null || val === undefined;
      const isBin = isBinaryCell(val);
      const origStr = isNull ? '' : isBin ? val.hex : String(val);
      originals.set(c.name, { isNull, isBin, origStr });

      const useTextarea =
        !isBin &&
        (/(text|char|json)/i.test(c.type) || origStr.includes('\n') || origStr.includes('\r'));
      const inputHtml = useTextarea
        ? `<textarea rows="3" class="er-val mono" data-col="${escHtml(c.name)}" ${isNull ? 'disabled' : ''}>${escHtml(origStr)}</textarea>`
        : `<input type="text" class="er-val mono" data-col="${escHtml(c.name)}" value="${escHtml(origStr)}" ${isBin ? 'placeholder="Hex bytes (e.g. ff00ab)"' : ''} ${isNull ? 'disabled' : ''} />`;

      return `<div class="field">
        <div class="toolbar" style="justify-content:space-between">
          <span>${escHtml(c.name)} <span class="mono muted">(${escHtml(c.type)}${isBin ? ', hex' : ''})</span></span>
          ${c.nullable ? `<label class="check-inline"><input type="checkbox" class="er-null" data-col="${escHtml(c.name)}" ${isNull ? 'checked' : ''} />NULL</label>` : ''}
        </div>
        ${inputHtml}
      </div>`;
    })
    .join('');

  openModal(
    `Edit Row in ${state.table}`,
    `<div class="form-stack">${fieldsHtml}</div>`,
    [
      { label: 'Cancel', className: 'btn', onClick: closeModal },
      {
        label: 'Save Changes',
        className: 'btn btn-primary',
        onClick: async (btn) => {
          const values = {};
          for (const c of data.columns) {
            const orig = originals.get(c.name);
            const nullCb = $('modal-body').querySelector(`.er-null[data-col="${CSS.escape(c.name)}"]`);
            const inp = $('modal-body').querySelector(`.er-val[data-col="${CSS.escape(c.name)}"]`);
            const nowNull = Boolean(nullCb && nullCb.checked);
            if (nowNull) {
              if (!orig.isNull) values[c.name] = null;
              continue;
            }
            const curVal = inp.value;
            if (!orig.isNull && curVal === orig.origStr) {
              continue; // unchanged — preserve exact DB value (multiline, binary, etc.)
            }
            if (orig.isBin || /blob|binary/i.test(c.type)) {
              const cleaned = curVal.trim().replace(/^0x/i, '');
              values[c.name] = { __blooddb_binary: true, hex: cleaned };
            } else {
              values[c.name] = curVal;
            }
          }
          if (Object.keys(values).length === 0) {
            toast('No changes to save');
            closeModal();
            return;
          }
          btn.disabled = true;
          try {
            await api('PUT', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rows`, {
              key,
              values,
            });
            toast('Row updated');
            closeModal();
            await viewTableBrowse(ws);
          } catch (err) {
            toast(err.message, 'err');
            btn.disabled = false;
          }
        },
      },
    ],
  );

  $('modal-body').querySelectorAll('.er-null').forEach((cb) => {
    cb.addEventListener('change', () => {
      const inp = $('modal-body').querySelector(`.er-val[data-col="${CSS.escape(cb.dataset.col)}"]`);
      if (inp) inp.disabled = cb.checked;
    });
  });
}

async function viewTableStructure(ws) {
  const struct = await api(
    'GET',
    `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/structure`,
  );

  const colRows = struct.columns
    .map((c) => {
      const keyPill =
        c.key === 'PRI'
          ? '<span class="pill pill-pri">PRI</span>'
          : c.key === 'UNI'
            ? '<span class="pill pill-uni">UNI</span>'
            : c.key === 'MUL'
              ? '<span class="pill pill-mul">MUL</span>'
              : '';
      return `<tr>
        <td><strong>${escHtml(c.name)}</strong></td>
        <td class="mono">${escHtml(c.type)}</td>
        <td>${c.nullable ? 'YES' : 'NO'}</td>
        <td>${keyPill}</td>
        <td class="mono muted">${escHtml(c.extra)}</td>
        <td>
          <div class="toolbar">
            <button class="btn btn-sm" data-mod-col="${escHtml(c.name)}">Modify</button>
            <button class="btn btn-danger btn-sm" data-drop-col="${escHtml(c.name)}">Drop</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  const idxRows = struct.indexes
    .map(
      (idx) => `<tr>
        <td class="mono"><strong>${escHtml(idx.name)}</strong></td>
        <td>${idx.unique ? '<span class="pill pill-uni">UNIQUE</span>' : '<span class="pill pill-mul">INDEX</span>'}</td>
        <td class="mono">${escHtml(idx.type)}</td>
        <td class="mono">${escHtml(idx.columns.join(', '))}</td>
        <td>
          ${idx.name !== 'PRIMARY' ? `<button class="btn btn-danger btn-sm" data-drop-idx="${escHtml(idx.name)}">Drop</button>` : '<span class="muted">Primary</span>'}
        </td>
      </tr>`,
    )
    .join('');

  const colCheckboxes = struct.columns
    .map((c) => `<label class="check-inline"><input type="checkbox" class="add-idx-col" value="${escHtml(c.name)}" />${escHtml(c.name)}</label>`)
    .join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>Columns (${struct.columns.length}) &middot; ${struct.rowCount.toLocaleString()} rows</h2>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Column</th><th>Type</th><th>Nullable</th><th>Key</th><th>Extra</th><th>Actions</th></tr></thead>
          <tbody>${colRows}</tbody>
        </table>
      </div>
      <div class="panel-body" style="border-top:1px solid var(--border)">
        <form id="add-col-form" class="inline-grid">
          <label class="field"><span>Add Column Name</span><input id="ac-name" type="text" placeholder="e.g. notes" required /></label>
          <label class="field"><span>Type</span><input id="ac-type" type="text" value="VARCHAR(255)" required /></label>
          <label class="field"><span>Default (optional)</span><input id="ac-def" type="text" placeholder="e.g. 0 or active" /></label>
          <label class="check-inline" style="padding-bottom:8px"><input id="ac-null" type="checkbox" checked />Nullable</label>
          <button type="submit" class="btn btn-primary">+ Add Column</button>
        </form>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Indexes (${struct.indexes.length})</h2></div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>Index Name</th><th>Kind</th><th>Type</th><th>Columns</th><th>Action</th></tr></thead>
          <tbody>${idxRows || '<tr><td colspan="5" class="muted">No indexes.</td></tr>'}</tbody>
        </table>
      </div>
      <div class="panel-body" style="border-top:1px solid var(--border)">
        <form id="add-idx-form" class="form-stack">
          <div class="toolbar">
            <input id="ai-name" type="text" placeholder="Index name (e.g. idx_status)" required style="width:220px" />
            <label class="check-inline"><input id="ai-unique" type="checkbox" />UNIQUE</label>
            <button type="submit" class="btn btn-primary btn-sm">+ Create Index</button>
          </div>
          <div class="toolbar">${colCheckboxes}</div>
        </form>
      </div>
    </div>
  `;

  $('add-col-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/columns`, {
        name: $('ac-name').value.trim(),
        type: $('ac-type').value.trim(),
        defaultValue: $('ac-def').value.trim(),
        nullable: $('ac-null').checked,
      });
      toast('Column added');
      await viewTableStructure(ws);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  ws.querySelectorAll('[data-mod-col]').forEach((b) => {
    b.addEventListener('click', () => {
      const col = struct.columns.find((c) => c.name === b.dataset.modCol);
      const isAutoInc = Boolean(col.extra && col.extra.toLowerCase().includes('auto_increment'));
      const curDef = col.defaultValue === null || col.defaultValue === undefined ? '' : String(col.defaultValue);
      openModal(
        `Modify Column ${col.name}`,
        `<div class="form-stack">
          <label class="field"><span>Type</span><input id="mc-type" type="text" value="${escHtml(col.type)}" required /></label>
          <label class="field"><span>Default (optional)</span><input id="mc-def" type="text" value="${escHtml(curDef)}" placeholder="Leave blank for none" /></label>
          <div class="toolbar">
            <label class="check-inline"><input id="mc-null" type="checkbox" ${col.nullable ? 'checked' : ''} />Nullable</label>
            <label class="check-inline"><input id="mc-ai" type="checkbox" ${isAutoInc ? 'checked' : ''} />AUTO_INCREMENT</label>
          </div>
        </div>`,
        [
          { label: 'Cancel', className: 'btn', onClick: closeModal },
          {
            label: 'Modify Column',
            className: 'btn btn-primary',
            onClick: async () => {
              await api(
                'PUT',
                `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/columns/${encodeURIComponent(col.name)}`,
                {
                  type: $('mc-type').value.trim(),
                  nullable: $('mc-null').checked,
                  autoIncrement: $('mc-ai').checked,
                  defaultValue: $('mc-def').value.trim(),
                },
              );
              toast(`Column "${col.name}" modified`);
              closeModal();
              await viewTableStructure(ws);
            },
          },
        ],
      );
    });
  });

  ws.querySelectorAll('[data-drop-col]').forEach((b) => {
    b.addEventListener('click', () => {
      const colName = b.dataset.dropCol;
      confirmAction('Drop Column', `Drop column "${colName}" from "${state.table}"?`, 'Drop Column', async () => {
        await api(
          'DELETE',
          `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/columns/${encodeURIComponent(colName)}`,
        );
        toast(`Column "${colName}" dropped`);
        await viewTableStructure(ws);
      });
    });
  });

  $('add-idx-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const columns = [...ws.querySelectorAll('.add-idx-col:checked')].map((el) => el.value);
    if (columns.length === 0) return toast('Select at least one column for the index', 'err');
    try {
      await api('POST', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/indexes`, {
        name: $('ai-name').value.trim(),
        unique: $('ai-unique').checked,
        columns,
      });
      toast('Index created');
      await viewTableStructure(ws);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  ws.querySelectorAll('[data-drop-idx]').forEach((b) => {
    b.addEventListener('click', () => {
      const idxName = b.dataset.dropIdx;
      confirmAction('Drop Index', `Drop index "${idxName}" on "${state.table}"?`, 'Drop Index', async () => {
        await api(
          'DELETE',
          `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/indexes/${encodeURIComponent(idxName)}`,
        );
        toast(`Index "${idxName}" dropped`);
        await viewTableStructure(ws);
      });
    });
  });
}

async function viewTableInsert(ws) {
  const struct = await api(
    'GET',
    `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/structure`,
  );

  const fields = struct.columns
    .map((c) => {
      const isAi = c.extra && c.extra.toLowerCase().includes('auto_increment');
      return `<div class="field">
        <div class="toolbar" style="justify-content:space-between">
          <span>${escHtml(c.name)} <span class="mono muted">(${escHtml(c.type)}${isAi ? ', AUTO_INCREMENT' : ''})</span></span>
          ${c.nullable ? `<label class="check-inline"><input type="checkbox" class="ins-null" data-col="${escHtml(c.name)}" />NULL</label>` : ''}
        </div>
        <input type="text" class="ins-val mono" data-col="${escHtml(c.name)}" placeholder="${isAi ? 'Leave blank for AUTO_INCREMENT' : ''}" />
      </div>`;
    })
    .join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Insert Row into ${escHtml(state.db)}.${escHtml(state.table)}</h2></div>
      <div class="panel-body">
        <form id="insert-row-form" class="form-stack" style="max-width:600px">
          ${fields}
          <div class="toolbar">
            <button type="submit" class="btn btn-primary">Insert Row</button>
          </div>
        </form>
      </div>
    </div>
  `;

  ws.querySelectorAll('.ins-null').forEach((cb) => {
    cb.addEventListener('change', () => {
      const inp = ws.querySelector(`.ins-val[data-col="${CSS.escape(cb.dataset.col)}"]`);
      if (inp) inp.disabled = cb.checked;
    });
  });

  $('insert-row-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const values = {};
    for (const c of struct.columns) {
      const nullCb = ws.querySelector(`.ins-null[data-col="${CSS.escape(c.name)}"]`);
      const inp = ws.querySelector(`.ins-val[data-col="${CSS.escape(c.name)}"]`);
      const isAi = c.extra && c.extra.toLowerCase().includes('auto_increment');
      if (nullCb && nullCb.checked) {
        values[c.name] = null;
      } else if (isAi && inp.value === '') {
        continue;
      } else {
        values[c.name] = inp.value;
      }
    }
    try {
      const r = await api(
        'POST',
        `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rows`,
        { values },
      );
      toast(`Inserted row${r.insertId ? ` (id=${r.insertId})` : ''}`);
      await loadTablesForDb(state.db);
      renderTree();
      navigate('table', state.db, state.table, 'browse');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

function viewTableExport(ws) {
  const base = `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/export`;
  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Export Table: ${escHtml(state.db)}.${escHtml(state.table)}</h2></div>
      <div class="panel-body">
        <p class="muted" style="margin-top:0">Choose a format to download the full table:</p>
        <div class="toolbar">
          <a class="btn btn-primary" href="${base}?format=sql">Download SQL (.sql)</a>
          <a class="btn" href="${base}?format=csv">Download CSV (.csv)</a>
          <a class="btn" href="${base}?format=json">Download JSON (.json)</a>
        </div>
      </div>
    </div>
  `;
}

function viewTableOperations(ws) {
  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Rename Table</h2></div>
      <div class="panel-body">
        <form id="rename-tbl-form" class="toolbar">
          <input id="rename-tbl-val" type="text" value="${escHtml(state.table)}" required style="min-width:240px" />
          <button type="submit" class="btn btn-primary">Rename</button>
        </form>
      </div>
    </div>
    <div class="panel danger-zone">
      <div class="panel-head"><h2>Danger Zone</h2></div>
      <div class="panel-body toolbar">
        <button id="op-trunc-tbl" class="btn btn-danger">Truncate Table (Empty Rows)</button>
        <button id="op-drop-tbl" class="btn btn-danger">Drop Table</button>
      </div>
    </div>
  `;

  $('rename-tbl-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const newName = $('rename-tbl-val').value.trim();
    if (!newName || newName === state.table) return;
    try {
      await api(
        'POST',
        `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/rename`,
        { newName },
      );
      toast(`Renamed to "${newName}"`);
      await loadTablesForDb(state.db);
      navigate('table', state.db, newName, 'table_ops');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('op-trunc-tbl').addEventListener('click', () => {
    confirmAction('Truncate Table', `Empty all rows from "${state.db}.${state.table}"?`, 'Truncate', async () => {
      await api(
        'POST',
        `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}/truncate`,
        {},
      );
      toast('Table truncated');
      await loadTablesForDb(state.db);
      renderTree();
    });
  });

  $('op-drop-tbl').addEventListener('click', () => {
    confirmAction('Drop Table', `Permanently drop "${state.db}.${state.table}"?`, 'Drop Table', async () => {
      await api('DELETE', `/api/databases/${encodeURIComponent(state.db)}/tables/${encodeURIComponent(state.table)}`);
      toast('Table dropped');
      await refreshDatabases();
      navigate('database', state.db, null, 'tables');
    });
  });
}

// ═══════════════════════════════════════════════════════════════════
// SQL CONSOLE (Server / Database / Table)
// ═══════════════════════════════════════════════════════════════════

function viewSqlConsole(ws, defaultDb, initialSql) {
  const dbOpts = [
    '<option value="">(no database selected)</option>',
    ...state.databases.map(
      (d) => `<option value="${escHtml(d.name)}" ${defaultDb === d.name ? 'selected' : ''}>${escHtml(d.name)}</option>`,
    ),
  ].join('');

  ws.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>SQL Console</h2>
        <div class="toolbar">
          <select id="sql-db-select">${dbOpts}</select>
          <label class="check-inline">
            <input type="checkbox" id="sql-wrap-tx" />
            Wrap in Transaction
          </label>
          <button id="btn-sql-clear" class="btn btn-sm">Clear</button>
          <button id="btn-sql-run" class="btn btn-primary btn-sm">Run (Ctrl+Enter)</button>
        </div>
      </div>
      <div class="panel-body">
        <textarea id="sql-input" class="sql-editor" placeholder="Enter one or more SQL statements separated by semicolons...">${escHtml(initialSql || '')}</textarea>
      </div>
    </div>
    <div id="sql-output"></div>
    ${
      state.sqlHistory.length > 0
        ? `<div class="panel">
            <div class="panel-head"><h3>Recent Queries</h3></div>
            <div class="table-wrap"><table class="grid">
              <thead><tr><th>DB</th><th>SQL</th><th>Time</th><th></th></tr></thead>
              <tbody>
                ${state.sqlHistory
                  .slice(0, 10)
                  .map(
                    (h, i) => `<tr>
                      <td class="mono muted">${escHtml(h.db || '-')}</td>
                      <td class="mono">${escHtml(h.sql.slice(0, 120))}</td>
                      <td class="mono">${h.durationMs} ms</td>
                      <td><button class="btn btn-sm" data-hist="${i}">Load</button></td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;

  const runSql = async () => {
    const sql = $('sql-input').value.trim();
    const database = $('sql-db-select').value || null;
    if (!sql) return;
    $('btn-sql-run').disabled = true;
    try {
      const resp = await api('POST', '/api/sql', {
        database,
        sql,
        inTransaction: $('sql-wrap-tx').checked,
      });
      state.sqlHistory.unshift({ db: database, sql, durationMs: resp.totalDurationMs });
      if (state.sqlHistory.length > 25) state.sqlHistory.pop();

      const out = resp.results
        .map((r) => {
          if (r.kind === 'error') {
            return `<div class="panel sql-result-block">
              <div class="panel-head">
                <span class="pill pill-err">ERROR ${r.errno || ''} ${escHtml(r.sqlState || '')}</span>
                <span class="mono muted">${r.durationMs} ms</span>
              </div>
              <div class="panel-body">
                <div class="mono muted" style="margin-bottom:8px">${escHtml(r.sql)}</div>
                <div class="alert alert-error">${escHtml(r.error)}</div>
              </div>
            </div>`;
          }
          if (r.kind === 'ok') {
            return `<div class="panel sql-result-block">
              <div class="panel-head">
                <span class="pill pill-ok">OK &middot; ${r.affectedRows} affected${r.insertId ? ` &middot; insertId=${r.insertId}` : ''}</span>
                <span class="mono muted">${r.durationMs} ms</span>
              </div>
              <div class="panel-body mono muted">${escHtml(r.sql)}${r.info ? `<br/>${escHtml(r.info)}` : ''}</div>
            </div>`;
          }
          const ths = r.columns.map((c) => `<th>${escHtml(c)}</th>`).join('');
          const trs = r.rows
            .map(
              (row) =>
                `<tr>${r.columns
                  .map((c) => {
                    const v = row[c];
                    if (v === null || v === undefined) {
                      return '<td><span class="pill pill-null">NULL</span></td>';
                    }
                    const text = formatCellPreview(v);
                    return `<td class="mono" title="${escHtml(text)}">${escHtml(text)}</td>`;
                  })
                  .join('')}</tr>`,
            )
            .join('');
          return `<div class="panel sql-result-block">
            <div class="panel-head">
              <span class="pill pill-ok">${r.rowCount} row(s)</span>
              <span class="mono muted">${r.durationMs} ms</span>
            </div>
            <div class="table-wrap"><table class="grid">
              <thead><tr>${ths}</tr></thead>
              <tbody>${trs || `<tr><td colspan="${Math.max(1, r.columns.length)}" class="muted">Empty result set.</td></tr>`}</tbody>
            </table></div>
          </div>`;
        })
        .join('');

      $('sql-output').innerHTML =
        (resp.rolledBack
          ? '<div class="alert alert-error" style="margin-bottom:10px">Transaction rolled back due to error.</div>'
          : '') + out;

      // Refresh sidebar tree in case DDL ran
      if (/\b(CREATE|DROP|ALTER|TRUNCATE)\b/i.test(sql)) {
        await refreshDatabases();
      }
    } catch (err) {
      $('sql-output').innerHTML = `<div class="alert alert-error">${escHtml(err.message)}</div>`;
    } finally {
      $('btn-sql-run').disabled = false;
    }
  };

  $('btn-sql-run').addEventListener('click', runSql);
  $('btn-sql-clear').addEventListener('click', () => {
    $('sql-input').value = '';
    $('sql-output').innerHTML = '';
  });
  $('sql-input').addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      runSql();
    }
  });
  ws.querySelectorAll('[data-hist]').forEach((b) => {
    b.addEventListener('click', () => {
      const h = state.sqlHistory[Number(b.dataset.hist)];
      if (h) {
        $('sql-input').value = h.sql;
        if (h.db) $('sql-db-select').value = h.db;
      }
    });
  });
}

// ═══════════════════════════════════════════════════════════════════
// GLOBAL WIRING & INIT
// ═══════════════════════════════════════════════════════════════════

$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', (ev) => {
  if (ev.target === $('modal-backdrop')) closeModal();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') closeModal();
});

$('btn-home').addEventListener('click', () => navigate('server', null, null, 'status'));
$('btn-refresh-tree').addEventListener('click', async () => {
  await refreshDatabases();
  toast('Refreshed');
});
$('btn-new-db-side').addEventListener('click', () => navigate('server', null, null, 'databases'));
$('tree-filter').addEventListener('input', (ev) => {
  state.treeFilter = ev.target.value;
  renderTree();
});

$('btn-theme').addEventListener('click', () => {
  const html = document.documentElement;
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  $('btn-theme').textContent = next === 'dark' ? 'Light' : 'Dark';
});

$('btn-logout').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  showLogin();
});

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const errEl = $('login-error');
  errEl.classList.add('hidden');
  $('login-submit').disabled = true;
  try {
    const me = await api('POST', '/api/login', {
      host: $('login-host').value.trim(),
      port: Number($('login-port').value),
      user: $('login-user').value.trim(),
      password: $('login-password').value,
    });
    $('login-password').value = '';
    await showApp(me);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    $('login-submit').disabled = false;
  }
});

(async function boot() {
  try {
    const cfg = await api('GET', '/api/config');
    $('login-host').value = cfg.defaultHost;
    $('login-port').value = cfg.defaultPort;
    $('login-user').value = cfg.defaultUser;
    if (!cfg.allowCustomHost) {
      $('login-host').readOnly = true;
      $('login-port').readOnly = true;
      $('login-host').title = 'Locked to configured BloodDB host (set ADMIN_ALLOW_CUSTOM_HOST=1 to unlock)';
      $('login-port').title = 'Locked to configured BloodDB port (set ADMIN_ALLOW_CUSTOM_HOST=1 to unlock)';
    }
  } catch {
    // defaults stay
  }
  try {
    const me = await api('GET', '/api/me');
    await showApp(me);
  } catch {
    showLogin();
  }
})();
