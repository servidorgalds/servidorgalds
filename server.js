/**
 * ┌─────────────────────────────────────────────────────────────┐
 * │         IOT TELEMETRY SERVER  —  ESP32-S3 Gateway           │
 * │         Node.js + Express + SQLite (WAL) + Dashboard        │
 * └─────────────────────────────────────────────────────────────┘
 *
 * Single-file deploy. Compatible with Render, Railway, Fly.io.
 *
 * ENV VARS:
 *   PORT            — HTTP port (default: 3000)
 *   DEVICE_TOKEN    — Secret header token for ESP32 devices
 *   DASHBOARD_PASS  — Password for the web dashboard
 *   DB_PATH         — SQLite file path (default: ./telemetry.db)
 */

'use strict';

const express      = require('express');
const Database     = require('better-sqlite3');
const path         = require('path');
const crypto       = require('crypto');

// ─── Config ───────────────────────────────────────────────────
const PORT           = process.env.PORT           || 3000;
const DEVICE_TOKEN   = process.env.DEVICE_TOKEN   || 'esp32-secret-token-change-me';
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || 'admin123';
const DB_PATH        = process.env.DB_PATH        || path.join(process.cwd(), 'telemetry.db');
const DASHBOARD_REALM = 'iot-telemetry-dashboard';

// ─── Database ─────────────────────────────────────────────────
const db = new Database(DB_PATH);

// WAL mode for concurrent writes from multiple ESP32 sensors
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('cache_size = -8000');   // 8 MB cache
db.pragma('temp_store = MEMORY');

db.exec(`
  CREATE TABLE IF NOT EXISTS sensor_data (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id   TEXT    NOT NULL,
    session_id  TEXT    NOT NULL,
    data_packet TEXT    NOT NULL,
    timestamp   TEXT    NOT NULL,
    received_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_device   ON sensor_data(device_id);
  CREATE INDEX IF NOT EXISTS idx_received ON sensor_data(received_at DESC);
`);

// Prepared statements
const stmtInsert = db.prepare(`
  INSERT INTO sensor_data (device_id, session_id, data_packet, timestamp)
  VALUES (@device_id, @session_id, @data_packet, @timestamp)
`);

const stmtList = db.prepare(`
  SELECT id, device_id, session_id, data_packet, timestamp,
         datetime(received_at, 'unixepoch') AS received_at
  FROM sensor_data
  ORDER BY id DESC
  LIMIT ?
`);

const stmtCount = db.prepare(`SELECT COUNT(*) AS total FROM sensor_data`);

const stmtDeleteOld = db.prepare(`
  DELETE FROM sensor_data
  WHERE received_at < strftime('%s','now') - (? * 86400)
`);

const stmtDeleteAll = db.prepare(`DELETE FROM sensor_data`);

// ─── Express App ──────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '256kb' }));
app.disable('x-powered-by');

// ─── Middleware: Device Token Auth ────────────────────────────
function deviceAuth(req, res, next) {
  const token = req.headers['x-device-token'];
  // Return 404 to hide API from scanners — never 401/403
  if (!token || !crypto.timingSafeEqual(
    Buffer.from(token.padEnd(64)),
    Buffer.from(DEVICE_TOKEN.padEnd(64))
  )) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
}

// ─── Middleware: Dashboard Basic Auth ─────────────────────────
function dashAuth(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const b64 = authHeader.replace(/^Basic\s+/i, '');
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  const [, pass] = decoded.split(':');

  if (pass && crypto.timingSafeEqual(
    Buffer.from(pass.padEnd(64)),
    Buffer.from(DASHBOARD_PASS.padEnd(64))
  )) return next();

  res.set('WWW-Authenticate', `Basic realm="${DASHBOARD_REALM}"`);
  res.status(401).send('Unauthorized');
}

// ─── API: Ingest sensor data ──────────────────────────────────
app.post('/api/v1/sensor-data', deviceAuth, (req, res) => {
  const { device_id, session_id, data_packet, timestamp } = req.body;

  if (!device_id || !session_id || !data_packet || !timestamp) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (typeof device_id !== 'string'   || device_id.length   > 64)  return res.status(400).json({ error: 'Invalid device_id'   });
  if (typeof session_id !== 'string'  || session_id.length  > 64)  return res.status(400).json({ error: 'Invalid session_id'  });
  if (typeof data_packet !== 'string' || data_packet.length > 8192) return res.status(400).json({ error: 'data_packet too large' });
  if (typeof timestamp !== 'string'   || timestamp.length   > 32)  return res.status(400).json({ error: 'Invalid timestamp'   });

  try {
    const info = stmtInsert.run({ device_id, session_id, data_packet, timestamp });
    return res.status(201).json({ ok: true, id: info.lastInsertRowid });
  } catch (err) {
    console.error('[DB] Insert error:', err.message);
    return res.status(500).json({ error: 'Storage failure' });
  }
});

// ─── API: List records (dashboard JSON) ───────────────────────
app.get('/api/v1/records', dashAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
  const rows  = stmtList.all(limit);
  const total = stmtCount.get().total;
  res.json({ total, rows });
});

// ─── API: Export CSV ──────────────────────────────────────────
app.get('/api/v1/export.csv', dashAuth, (req, res) => {
  const rows = stmtList.all(100000);
  const header = 'id,device_id,session_id,data_packet,timestamp,received_at\n';
  const csvEscape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const body = rows.map(r =>
    [r.id, r.device_id, r.session_id, r.data_packet, r.timestamp, r.received_at]
      .map(csvEscape).join(',')
  ).join('\n');

  res.set({
    'Content-Type': 'text/csv',
    'Content-Disposition': `attachment; filename="telemetry-${Date.now()}.csv"`,
  });
  res.send(header + body);
});

// ─── API: Purge old records ───────────────────────────────────
app.delete('/api/v1/records/purge', dashAuth, (req, res) => {
  const days = parseInt(req.query.days) || 7;
  const info = stmtDeleteOld.run(days);
  res.json({ ok: true, deleted: info.changes, older_than_days: days });
});

// ─── API: Delete ALL records ──────────────────────────────────
app.delete('/api/v1/records/all', dashAuth, (req, res) => {
  const info = stmtDeleteAll.run();
  res.json({ ok: true, deleted: info.changes });
});

// ─── Dashboard HTML (served at /) ────────────────────────────
app.get('/', dashAuth, (req, res) => {
  res.send(DASHBOARD_HTML);
});

// ─── 404 catch-all ───────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Start ────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔═══════════════════════════════════════════════╗
║      IoT Telemetry Server — ONLINE            ║
╠═══════════════════════════════════════════════╣
║  Port     : ${String(PORT).padEnd(32)}║
║  DB       : ${DB_PATH.slice(-32).padEnd(32)}║
║  WAL mode : enabled                           ║
╚═══════════════════════════════════════════════╝
  `);
});

// ─── Dashboard HTML ───────────────────────────────────────────
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>IoT Telemetry — Dashboard</title>
<script src="https://cdn.tailwindcss.com"></script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;600;700&family=Syne:wght@400;700;800&display=swap" rel="stylesheet">
<style>
  :root {
    --acid:    #00ff9d;
    --acid2:   #00e5ff;
    --warn:    #ffb800;
    --danger:  #ff3860;
    --bg:      #080c10;
    --surface: #0d1117;
    --border:  #1e2a35;
    --muted:   #3d5068;
    --text:    #c9d6e3;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'JetBrains Mono', monospace;
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    overflow-x: hidden;
  }

  /* ── Scanline overlay ── */
  body::before {
    content:'';
    position:fixed; inset:0; pointer-events:none; z-index:9999;
    background: repeating-linear-gradient(
      to bottom,
      transparent 0px,
      transparent 2px,
      rgba(0,0,0,.07) 2px,
      rgba(0,0,0,.07) 4px
    );
  }

  /* ── Grid bg ── */
  .grid-bg {
    background-image:
      linear-gradient(rgba(0,255,157,.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(0,255,157,.035) 1px, transparent 1px);
    background-size: 40px 40px;
  }

  h1 { font-family: 'Syne', sans-serif; }

  /* ── Glowing text ── */
  .glow { color: var(--acid); text-shadow: 0 0 12px rgba(0,255,157,.6); }
  .glow2 { color: var(--acid2); text-shadow: 0 0 12px rgba(0,229,255,.5); }

  /* ── Cards ── */
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    position: relative;
    overflow: hidden;
  }
  .card::after {
    content:'';
    position:absolute; top:0; left:0; right:0; height:1px;
    background: linear-gradient(90deg, transparent, var(--acid), transparent);
    opacity: .5;
  }

  /* ── Stat chips ── */
  .stat-val {
    font-family: 'Syne', sans-serif;
    font-size: 2rem;
    font-weight: 800;
    color: var(--acid);
    text-shadow: 0 0 20px rgba(0,255,157,.4);
    line-height: 1;
  }

  /* ── Buttons ── */
  .btn {
    display: inline-flex; align-items: center; gap: .45rem;
    padding: .45rem 1rem;
    font-family: 'JetBrains Mono', monospace;
    font-size: .75rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;
    border-radius: 4px;
    border: none;
    cursor: pointer;
    transition: all .15s;
  }
  .btn-primary { background: var(--acid);  color: #000; }
  .btn-primary:hover { box-shadow: 0 0 16px rgba(0,255,157,.5); transform: translateY(-1px); }
  .btn-secondary { background: transparent; color: var(--acid2); border: 1px solid var(--acid2); }
  .btn-secondary:hover { background: rgba(0,229,255,.08); box-shadow: 0 0 12px rgba(0,229,255,.25); }
  .btn-danger { background: transparent; color: var(--danger); border: 1px solid var(--danger); }
  .btn-danger:hover { background: rgba(255,56,96,.08); }

  /* ── Table ── */
  .tbl-wrap {
    overflow-x: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--muted) transparent;
  }
  table { width: 100%; border-collapse: collapse; font-size: .72rem; }
  thead th {
    background: #0a1018;
    color: var(--acid);
    font-size: .65rem;
    letter-spacing: .1em;
    text-transform: uppercase;
    padding: .6rem 1rem;
    text-align: left;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  tbody tr {
    border-bottom: 1px solid rgba(30,42,53,.6);
    transition: background .1s;
  }
  tbody tr:hover { background: rgba(0,255,157,.03); }
  tbody tr.new-row { animation: flashRow .8s ease; }
  @keyframes flashRow {
    0%   { background: rgba(0,255,157,.12); }
    100% { background: transparent; }
  }
  td { padding: .55rem 1rem; color: var(--text); white-space: nowrap; max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
  td.id-col { color: var(--muted); }
  td.device-col { color: var(--acid2); font-weight: 600; }
  td.session-col { color: #9b8cff; }

  /* ── Pulse dot ── */
  .pulse-dot {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--acid);
    box-shadow: 0 0 6px var(--acid);
    animation: pulse 1.8s ease-in-out infinite;
    display: inline-block;
  }
  @keyframes pulse {
    0%,100% { opacity: 1; transform: scale(1);   }
    50%      { opacity: .4; transform: scale(.7); }
  }

  /* ── Scrollbar ── */
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-thumb { background: var(--muted); border-radius: 3px; }

  /* ── Toast ── */
  #toast {
    position: fixed; bottom: 1.5rem; right: 1.5rem;
    background: var(--surface); border: 1px solid var(--acid);
    color: var(--acid); padding: .7rem 1.2rem;
    border-radius: 6px; font-size: .75rem;
    box-shadow: 0 0 24px rgba(0,255,157,.15);
    transition: opacity .3s;
    z-index: 9998;
  }
  #toast.hidden { opacity: 0; pointer-events: none; }

  /* ── Modal ── */
  .modal-overlay {
    position: fixed; inset: 0; background: rgba(0,0,0,.7);
    display: flex; align-items: center; justify-content: center;
    z-index: 1000; backdrop-filter: blur(4px);
  }
  .modal-overlay.hidden { display: none; }
</style>
</head>
<body class="grid-bg">

<!-- ───── Header ───── -->
<header class="sticky top-0 z-50 border-b border-[--border]"
        style="background:rgba(8,12,16,.92);backdrop-filter:blur(12px)">
  <div class="max-w-screen-xl mx-auto px-6 py-3 flex items-center justify-between">
    <div class="flex items-center gap-3">
      <span class="pulse-dot"></span>
      <h1 class="text-lg font-extrabold glow tracking-widest uppercase">IoT Telemetry</h1>
      <span class="text-[--muted] text-xs hidden sm:block">// ESP32-S3 Gateway</span>
    </div>
    <div class="flex items-center gap-2">
      <span id="last-update" class="text-[--muted] text-xs hidden sm:block"></span>
      <span id="status-badge"
        class="text-xs px-2 py-0.5 rounded border border-[--acid] text-[--acid] font-mono">
        LIVE
      </span>
    </div>
  </div>
</header>

<!-- ───── Stats Row ───── -->
<main class="max-w-screen-xl mx-auto px-6 py-6 space-y-6">

  <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
    <div class="card p-4">
      <p class="text-[--muted] text-xs uppercase tracking-widest mb-2">Total Registros</p>
      <p id="stat-total" class="stat-val">—</p>
    </div>
    <div class="card p-4">
      <p class="text-[--muted] text-xs uppercase tracking-widest mb-2">Dispositivos</p>
      <p id="stat-devices" class="stat-val" style="color:var(--acid2);text-shadow:0 0 20px rgba(0,229,255,.4)">—</p>
    </div>
    <div class="card p-4">
      <p class="text-[--muted] text-xs uppercase tracking-widest mb-2">Sessões</p>
      <p id="stat-sessions" class="stat-val" style="color:#9b8cff;text-shadow:0 0 20px rgba(155,140,255,.4)">—</p>
    </div>
    <div class="card p-4">
      <p class="text-[--muted] text-xs uppercase tracking-widest mb-2">Exibindo</p>
      <p id="stat-showing" class="stat-val" style="color:var(--warn);text-shadow:0 0 20px rgba(255,184,0,.4)">—</p>
    </div>
  </div>

  <!-- ───── Toolbar ───── -->
  <div class="flex flex-wrap items-center gap-3">
    <button class="btn btn-primary" onclick="fetchData()">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
      </svg>
      Atualizar
    </button>

    <button class="btn btn-secondary" onclick="exportCSV()">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
      </svg>
      Exportar CSV
    </button>

    <button class="btn btn-danger" onclick="openPurgeModal()">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>
      </svg>
      Limpar Antigos
    </button>

    <button class="btn btn-danger" onclick="openDeleteModal()">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>
      </svg>
      Apagar Tudo
    </button>

    <div class="ml-auto flex items-center gap-2">
      <label class="text-xs text-[--muted] uppercase tracking-widest">Auto-refresh</label>
      <button id="auto-btn" onclick="toggleAuto()"
        class="btn btn-secondary" style="min-width:80px">
        ON
      </button>
    </div>
  </div>

  <!-- ───── Table ───── -->
  <div class="card">
    <div class="tbl-wrap">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Device ID</th>
            <th>Session ID</th>
            <th>Data Packet</th>
            <th>Timestamp (Sensor)</th>
            <th>Recebido em</th>
          </tr>
        </thead>
        <tbody id="data-table">
          <tr><td colspan="6" class="text-center text-[--muted] py-10">Carregando...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- ───── Footer ───── -->
  <p class="text-center text-[--muted] text-xs pb-4">
    IoT Telemetry Server &nbsp;|&nbsp; SQLite WAL &nbsp;|&nbsp;
    <span class="glow">ESP32-S3</span> Gateway
  </p>

</main>

<!-- ───── Modal: Purge ───── -->
<div id="modal-purge" class="modal-overlay hidden">
  <div class="card p-6 w-80 space-y-4">
    <h2 class="font-extrabold text-sm uppercase tracking-widest" style="font-family:'Syne',sans-serif;color:var(--warn)">
      Limpar registros antigos
    </h2>
    <p class="text-xs text-[--muted]">Remover registros com mais de:</p>
    <select id="purge-days"
      class="w-full bg-[--bg] border border-[--border] text-[--text] text-sm rounded px-3 py-2 font-mono">
      <option value="1">1 dia</option>
      <option value="3">3 dias</option>
      <option value="7" selected>7 dias</option>
      <option value="14">14 dias</option>
      <option value="30">30 dias</option>
    </select>
    <div class="flex gap-3">
      <button class="btn btn-danger flex-1" onclick="purgeOld()">Confirmar</button>
      <button class="btn btn-secondary flex-1" onclick="closeModals()">Cancelar</button>
    </div>
  </div>
</div>

<!-- ───── Modal: Delete All ───── -->
<div id="modal-delete" class="modal-overlay hidden">
  <div class="card p-6 w-80 space-y-4">
    <h2 class="font-extrabold text-sm uppercase tracking-widest" style="font-family:'Syne',sans-serif;color:var(--danger)">
      ⚠ Ação Irreversível
    </h2>
    <p class="text-xs text-[--text]">
      Todos os registros de telemetria serão <span class="text-[--danger]">permanentemente apagados</span>.
    </p>
    <div class="flex gap-3">
      <button class="btn btn-danger flex-1" onclick="deleteAll()">Apagar Tudo</button>
      <button class="btn btn-secondary flex-1" onclick="closeModals()">Cancelar</button>
    </div>
  </div>
</div>

<!-- ───── Toast ───── -->
<div id="toast" class="hidden"></div>

<script>
  let autoRefresh = true;
  let autoTimer   = null;
  let knownIds    = new Set();

  // ── Fetch & render ──────────────────────────────────────────
  async function fetchData() {
    try {
      const res  = await fetch('/api/v1/records?limit=200');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const { total, rows } = await res.json();

      renderStats(total, rows);
      renderTable(rows);

      document.getElementById('last-update').textContent =
        'atualizado: ' + new Date().toLocaleTimeString('pt-BR');
    } catch(e) {
      showToast('Erro ao buscar dados: ' + e.message, true);
    }
  }

  function renderStats(total, rows) {
    document.getElementById('stat-total').textContent    = total.toLocaleString('pt-BR');
    document.getElementById('stat-showing').textContent  = rows.length;

    const devices  = new Set(rows.map(r => r.device_id)).size;
    const sessions = new Set(rows.map(r => r.session_id)).size;
    document.getElementById('stat-devices').textContent  = devices;
    document.getElementById('stat-sessions').textContent = sessions;
  }

  function renderTable(rows) {
    const tbody = document.getElementById('data-table');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center text-[--muted] py-10">Nenhum registro encontrado.</td></tr>';
      knownIds.clear();
      return;
    }

    const newIds = new Set(rows.map(r => r.id));
    tbody.innerHTML = rows.map(r => {
      const isNew = !knownIds.has(r.id);
      const esc   = v => String(v ?? '').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      return \`<tr class="\${isNew ? 'new-row' : ''}">
        <td class="id-col">\${esc(r.id)}</td>
        <td class="device-col">\${esc(r.device_id)}</td>
        <td class="session-col">\${esc(r.session_id)}</td>
        <td title="\${esc(r.data_packet)}">\${esc(r.data_packet)}</td>
        <td>\${esc(r.timestamp)}</td>
        <td class="text-[--muted]">\${esc(r.received_at)}</td>
      </tr>\`;
    }).join('');

    knownIds = newIds;
  }

  // ── Auto refresh ────────────────────────────────────────────
  function toggleAuto() {
    autoRefresh = !autoRefresh;
    const btn = document.getElementById('auto-btn');
    if (autoRefresh) {
      btn.textContent = 'ON';
      btn.style.color = 'var(--acid2)';
      btn.style.borderColor = 'var(--acid2)';
      scheduleNext();
    } else {
      btn.textContent = 'OFF';
      btn.style.color = 'var(--muted)';
      btn.style.borderColor = 'var(--muted)';
      clearTimeout(autoTimer);
    }
  }

  function scheduleNext() {
    clearTimeout(autoTimer);
    if (autoRefresh) autoTimer = setTimeout(async () => { await fetchData(); scheduleNext(); }, 3000);
  }

  // ── Export CSV ──────────────────────────────────────────────
  function exportCSV() {
    window.location.href = '/api/v1/export.csv';
    showToast('Download iniciado…');
  }

  // ── Purge ───────────────────────────────────────────────────
  function openPurgeModal()  { document.getElementById('modal-purge').classList.remove('hidden'); }
  function openDeleteModal() { document.getElementById('modal-delete').classList.remove('hidden'); }
  function closeModals() {
    document.getElementById('modal-purge').classList.add('hidden');
    document.getElementById('modal-delete').classList.add('hidden');
  }

  async function purgeOld() {
    const days = document.getElementById('purge-days').value;
    closeModals();
    try {
      const res  = await fetch(\`/api/v1/records/purge?days=\${days}\`, { method: 'DELETE' });
      const data = await res.json();
      showToast(\`\${data.deleted} registros removidos (> \${days} dias)\`);
      knownIds.clear();
      fetchData();
    } catch(e) { showToast('Erro: ' + e.message, true); }
  }

  async function deleteAll() {
    closeModals();
    try {
      const res  = await fetch('/api/v1/records/all', { method: 'DELETE' });
      const data = await res.json();
      showToast(\`\${data.deleted} registros apagados.\`);
      knownIds.clear();
      fetchData();
    } catch(e) { showToast('Erro: ' + e.message, true); }
  }

  // ── Toast ────────────────────────────────────────────────────
  let toastTimer;
  function showToast(msg, isErr = false) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.style.color = isErr ? 'var(--danger)' : 'var(--acid)';
    t.style.borderColor = isErr ? 'var(--danger)' : 'var(--acid)';
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }

  // ── Init ─────────────────────────────────────────────────────
  fetchData();
  scheduleNext();
</script>
</body>
</html>`;
