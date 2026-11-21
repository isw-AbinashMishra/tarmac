#!/usr/bin/env node
// ============================================================================
//  tarmac local server — optional. The pages still work from file:// without it.
//
//  What it adds when you open http://localhost:4747 instead of the file:
//    - every save lands in a SQLite file on disk (not only in Chrome's storage)
//    - day-scoped data is archived forever (the page still prunes at 30 days)
//    - full-text search across tasks, notes, decisions, snippets, achievements
//    - hourly version snapshots + a nightly backup of the whole database
//    - an MCP endpoint (/mcp) so Claude can read and add tasks / achievements
//
//  Zero dependencies: Node 22.5+ (built-in node:sqlite). No build step.
//
//  Usage:
//    node server/server.js                 start the server
//    node server/server.js import <file>   load a migrate.html / Export file
//    node server/server.js export [file]   dump every document as JSON
//    node server/server.js backup          write a backup now
//
//  Env: TARMAC_PORT (default 4747), TARMAC_DATA (default %LOCALAPPDATA%\tarmac)
//
//  SECTIONS (grep the quoted anchor):
//    "Storage"      schema, migrations, getDoc / writeDoc
//    "Projection"   daily archive + search index derived from each document
//    "Backups"      nightly VACUUM INTO + retention, history pruning
//    "MCP"          tool definitions + JSON-RPC handler
//    "HTTP"         routing, page injection, SSE
//    "CLI"          import / export / backup / serve
// ============================================================================
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.TARMAC_PORT) || 4747;
const DATA_DIR = process.env.TARMAC_DATA ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "tarmac");
const DB_PATH = path.join(DATA_DIR, "tarmac.db");
const BACKUP_DIR = path.join(DATA_DIR, "backups");

// The three localStorage keys the pages own. One JSON document each.
const STATE_KEY = "tarmac:state";
const TASKS_KEY = "tarmac:tasks";
const RELEASES_KEY = "tarmac:releases";
const DOC_KEYS = [STATE_KEY, TASKS_KEY, RELEASES_KEY];

const SNAPSHOT_EVERY_MS = 60 * 60 * 1000;   // at most one automatic version per hour
const KEEP_DAILY_BACKUPS = 14;
const MAX_BODY = 20 * 1024 * 1024;

const nowIso = () => new Date().toISOString();
// Local YYYY-MM-DD, matching the pages' dateKey() (never UTC).
function localDate(d = new Date()) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
const isDateKey = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));

// ============================================================================
//  Storage
// ============================================================================
const MIGRATIONS = [
  `CREATE TABLE docs (
     key TEXT PRIMARY KEY, json TEXT NOT NULL, rev INTEGER NOT NULL,
     writer TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE doc_history (
     id INTEGER PRIMARY KEY, key TEXT NOT NULL, json TEXT NOT NULL, rev INTEGER NOT NULL,
     reason TEXT NOT NULL, saved_at TEXT NOT NULL);
   CREATE INDEX doc_history_key ON doc_history (key, saved_at);
   CREATE TABLE daily (
     date TEXT NOT NULL, applet TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL,
     PRIMARY KEY (date, applet));
   CREATE VIRTUAL TABLE search_idx USING fts5 (
     source UNINDEXED, kind UNINDEXED, ref UNINDEXED, date UNINDEXED, title, body,
     tokenize = 'porter unicode61');`
];

let db;
function openDb() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
  let v = db.prepare("PRAGMA user_version").get().user_version;
  for (; v < MIGRATIONS.length; v++) {
    tx(() => { db.exec(MIGRATIONS[v]); db.exec(`PRAGMA user_version = ${v + 1}`); });
  }
}
function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const out = fn(); db.exec("COMMIT"); return out; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

function getDoc(key) {
  return db.prepare("SELECT key, json, rev, writer, updated_at FROM docs WHERE key = ?").get(key) || null;
}
function snapshot(key, json, rev, reason) {
  db.prepare("INSERT INTO doc_history (key, json, rev, reason, saved_at) VALUES (?, ?, ?, ?, ?)")
    .run(key, json, rev, reason, nowIso());
}
// Revisions only ever grow, even across a delete + re-create.
function nextRev(key, cur) {
  if (cur) return cur.rev + 1;
  const h = db.prepare("SELECT max(rev) AS r FROM doc_history WHERE key = ?").get(key);
  return (h && h.r ? h.r : 0) + 1;
}

// Replace a document. Keeps the previous version in history when `keep` is set
// or the last automatic snapshot is more than an hour old.
function writeDoc(key, json, writer, opts = {}) {
  const data = JSON.parse(json);                      // throws on bad JSON: nothing is written
  if (!data || typeof data !== "object") throw new Error("document must be a JSON object or array");
  const doc = tx(() => {
    const cur = getDoc(key);
    if (cur) {
      const last = db.prepare("SELECT max(saved_at) AS t FROM doc_history WHERE key = ? AND reason = 'auto'").get(key);
      const due = !last || !last.t || Date.now() - Date.parse(last.t) > SNAPSHOT_EVERY_MS;
      if (opts.keep) snapshot(key, cur.json, cur.rev, opts.keep);
      else if (due) snapshot(key, cur.json, cur.rev, "auto");
    }
    const rev = nextRev(key, cur);
    db.prepare(`INSERT INTO docs (key, json, rev, writer, updated_at) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (key) DO UPDATE SET json = excluded.json, rev = excluded.rev,
                  writer = excluded.writer, updated_at = excluded.updated_at`)
      .run(key, json, rev, writer, nowIso());
    project(key, data);
    return { key, rev, writer };
  });
  broadcast(doc);
  return doc;
}
function deleteDoc(key, writer) {
  const cur = getDoc(key);
  if (!cur) return;
  tx(() => {
    snapshot(key, cur.json, cur.rev, "delete");
    db.prepare("DELETE FROM docs WHERE key = ?").run(key);
    db.prepare("DELETE FROM search_idx WHERE source = ?").run(key);
  });
  broadcast({ key, rev: cur.rev + 1, writer, deleted: true });
}

// ============================================================================
//  Projection — derived tables, rebuilt from a document every time it is saved.
//  The document stays the source of truth for the live page; these exist so
//  history outlives the page's 30-day prune and everything is searchable.
// ============================================================================
const arr = (v) => (Array.isArray(v) ? v : []);
const text = (...parts) => parts.filter(Boolean).map(String).join(" — ");

function project(key, data) {
  db.prepare("DELETE FROM search_idx WHERE source = ?").run(key);
  const ins = db.prepare("INSERT INTO search_idx (source, kind, ref, date, title, body) VALUES (?, ?, ?, ?, ?, ?)");
  const add = (kind, ref, date, title, body) => {
    if (!title && !body) return;
    ins.run(key, kind, String(ref || ""), String(date || ""), String(title || ""), String(body || ""));
  };

  if (key === STATE_KEY) {
    arr(data.todos).forEach(t => add("todo", t.id, t.due, t.text, t.group));
    arr(data.blockers).forEach(b => add("blocker", b.id, String(b.since || "").slice(0, 10), b.item, b.who));
    arr(data.decisions).forEach(d => add("decision", d.id, d.date, d.decision, d.why));
    arr(data.inprogress).forEach(p => add("in progress", p.id, "", p.title, p.notes));
    arr(data.achievements).forEach(a => add("achievement", a.id, a.date, a.title, text(a.impact, a.tag, a.url)));
    arr(data.snippets).forEach(s => add("snippet", s.id, "", s.label, text(s.snippet, s.tag)));
    arr(data.bookmarkGroups).forEach(g => arr(g.links).forEach(l => add("bookmark", l.id, "", l.label, text(g.label, l.url))));
    archiveDaily(data.daily);
  } else if (key === TASKS_KEY) {
    arr(data.tasks || data).forEach(t => add("task", t.id, t.due, t.title,
      text(t.notes, arr(t.subtasks).map(s => s.title).join("; "), t.group, t.status)));
  } else if (key === RELEASES_KEY) {
    arr(data.milestones).forEach(m => add("milestone", m.id, m.date, text(m.release, m.name), m.category));
    arr(data.sprints).forEach(s => add("sprint", s.id, s.start, s.name, text(s.remRelease, s.notes)));
    arr(data.timeOff).forEach(o => add("time off", o.id, o.start, o.label, o.kind));
  }
}

// Copy state.daily[date][applet] into the `daily` table. Rows are only ever
// added or updated here — a date dropping out of the page's 30-day window
// leaves its archived row untouched.
function archiveDaily(daily) {
  if (!daily || typeof daily !== "object") return;
  const have = db.prepare("SELECT json FROM daily WHERE date = ? AND applet = ?");
  const put = db.prepare(`INSERT INTO daily (date, applet, json, updated_at) VALUES (?, ?, ?, ?)
                          ON CONFLICT (date, applet) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`);
  const dropNote = db.prepare("DELETE FROM search_idx WHERE source = 'daily' AND ref = ?");
  const addNote = db.prepare("INSERT INTO search_idx (source, kind, ref, date, title, body) VALUES ('daily', 'standup', ?, ?, ?, ?)");
  Object.keys(daily).forEach(date => {
    if (!isDateKey(date) || !daily[date] || typeof daily[date] !== "object") return;
    Object.keys(daily[date]).forEach(applet => {
      const slice = daily[date][applet];
      if (!slice || typeof slice !== "object") return;
      const json = JSON.stringify(slice);
      const old = have.get(date, applet);
      const empty = Object.values(slice).every(v => !v);
      if (old ? old.json === json : empty) return;      // unchanged, or nothing worth archiving yet
      put.run(date, applet, json, nowIso());
      if (applet === "standup") {
        dropNote.run(date);
        if (slice.text) addNote.run(date, date, "Standup " + date, String(slice.text));
      }
    });
  });
}

function dailyRows(from, to) {
  return db.prepare("SELECT date, applet, json FROM daily WHERE date >= ? AND date <= ? ORDER BY date")
    .all(isDateKey(from) ? from : "0000-00-00", isDateKey(to) ? to : "9999-99-99")
    .map(r => ({ date: r.date, applet: r.applet, data: JSON.parse(r.json) }));
}

// Words are AND-ed and prefix-matched; anything that isn't a letter/digit is dropped,
// so user input can never be read as FTS5 query syntax.
function search(q, limit) {
  const words = (String(q || "").match(/[\p{L}\p{N}_]+/gu) || []).slice(0, 8);
  if (!words.length) return [];
  const match = words.map(w => `"${w}"*`).join(" ");
  return db.prepare(`SELECT source, kind, ref, date,
                            snippet(search_idx, 4, '⟦', '⟧', '…', 16) AS title,
                            snippet(search_idx, 5, '⟦', '⟧', '…', 28) AS body
                     FROM search_idx WHERE search_idx MATCH ? ORDER BY rank LIMIT ?`)
    .all(match, Math.min(100, Math.max(1, Number(limit) || 30)));
}

// ============================================================================
//  Backups — one consistent copy of the database per day, made by SQLite itself.
// ============================================================================
function backupFile(date) { return path.join(BACKUP_DIR, `tarmac-${date}.db`); }
function backupNow() {
  const file = backupFile(localDate());
  if (fs.existsSync(file)) fs.unlinkSync(file);        // VACUUM INTO refuses to overwrite
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function listBackups() {
  return fs.readdirSync(BACKUP_DIR).filter(f => /^tarmac-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse();
}
// Keep the newest 14 dailies; beyond that keep the first backup of each month.
function pruneBackups() {
  const older = listBackups().slice(KEEP_DAILY_BACKUPS);
  const firstOfMonth = {};
  older.forEach(f => { const m = f.slice(7, 14); if (!firstOfMonth[m] || f < firstOfMonth[m]) firstOfMonth[m] = f; });
  older.forEach(f => { if (firstOfMonth[f.slice(7, 14)] !== f) fs.unlinkSync(path.join(BACKUP_DIR, f)); });
}
// Versions older than a week thin out to the last one per document per day.
function pruneHistory() {
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString();
  db.prepare(`DELETE FROM doc_history WHERE saved_at < ? AND id NOT IN
                (SELECT max(id) FROM doc_history GROUP BY key, substr(saved_at, 1, 10))`).run(cutoff);
}
function maintenance() {
  try {
    if (fs.existsSync(backupFile(localDate()))) return;
    backupNow(); pruneBackups(); pruneHistory();
  } catch (e) { console.error("tarmac: maintenance failed:", e.message); }
}

// ============================================================================
//  MCP — lets Claude (or any MCP client) read and add to the same data.
//  Stateless JSON-RPC over POST /mcp.
// ============================================================================
const TASK_STATUSES = ["backlog", "today", "doing", "blocked", "review", "done"];
const TASK_PRIORITIES = ["low", "medium", "high"];
const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function readObj(key) { const d = getDoc(key); return d ? JSON.parse(d.json) : null; }
function saveObj(key, obj) { return writeDoc(key, JSON.stringify(obj), "mcp", { keep: "mcp" }); }
function dashboardState() {
  const s = readObj(STATE_KEY);
  if (!s) throw new Error("No dashboard data on the server yet. Open http://localhost:" + PORT + " once first.");
  return s;
}
function oneOf(v, list, name) {
  if (v != null && !list.includes(v)) throw new Error(`${name} must be one of: ${list.join(", ")}`);
  return v;
}
function need(v, name) {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
}
const optDate = (v, name) => { if (v && !isDateKey(v)) throw new Error(`${name} must be YYYY-MM-DD`); return v || ""; };

function summarize(from, to) {
  const totals = { days: 0, focusBlocks: 0, interruptions: 0, focusHours: 0, meetingHours: 0, water: 0, walks: 0, standupDays: 0 };
  const days = new Set();
  dailyRows(from, to).forEach(({ date, applet, data }) => {
    days.add(date);
    if (applet === "deepwork") { totals.focusBlocks += data.blocks || 0; totals.interruptions += data.interruptions || 0; }
    if (applet === "tally") { totals.focusHours += data.focusHours || 0; totals.meetingHours += data.meetingHours || 0; }
    if (applet === "water") totals.water += data.count || 0;
    if (applet === "walks") totals.walks += data.count || 0;
    if (applet === "standup" && data.text) totals.standupDays += 1;
  });
  totals.days = days.size;
  return totals;
}

const TOOLS = [
  {
    name: "search",
    description: "Full-text search across tarmac: tasks, to-dos, standup notes (all dates), decisions, achievements, snippets, blockers, bookmarks, release milestones and sprints.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"] },
    run: (a) => search(need(a.query, "query"), a.limit)
      .map(r => ({ kind: r.kind, id: r.ref, date: r.date, title: r.title.replace(/[⟦⟧]/g, ""), text: r.body.replace(/[⟦⟧]/g, "") }))
  },
  {
    name: "list_tasks",
    description: "List tasks on the task board, optionally filtered by status (" + TASK_STATUSES.join(", ") + ") or group.",
    inputSchema: { type: "object", properties: { status: { type: "string", enum: TASK_STATUSES }, group: { type: "string" } } },
    run: (a) => {
      oneOf(a.status, TASK_STATUSES, "status");
      const doc = readObj(TASKS_KEY) || { tasks: [] };
      return arr(doc.tasks)
        .filter(t => (!a.status || t.status === a.status) && (!a.group || String(t.group).toLowerCase() === String(a.group).toLowerCase()));
    }
  },
  {
    name: "add_task",
    description: "Add a task to the task board. Status defaults to backlog, priority to medium.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" }, notes: { type: "string" }, group: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES }, priority: { type: "string", enum: TASK_PRIORITIES },
        due: { type: "string", description: "YYYY-MM-DD" },
        subtasks: { type: "array", items: { type: "string" } }
      },
      required: ["title"]
    },
    run: (a) => {
      const doc = readObj(TASKS_KEY) || { version: 2, tasks: [] };
      const task = {
        id: newId("t"), title: need(a.title, "title").slice(0, 300), notes: String(a.notes || "").slice(0, 2000),
        status: oneOf(a.status, TASK_STATUSES, "status") || "backlog",
        priority: oneOf(a.priority, TASK_PRIORITIES, "priority") || "medium",
        group: String(a.group || "").trim().slice(0, 60) || "General",
        due: optDate(a.due, "due"), progress: 0,
        subtasks: arr(a.subtasks).filter(s => typeof s === "string" && s.trim()).map(s => ({ id: newId("s"), title: s.trim().slice(0, 200), done: false }))
      };
      doc.tasks = arr(doc.tasks).concat(task);
      saveObj(TASKS_KEY, doc);
      return task;
    }
  },
  {
    name: "update_task",
    description: "Change fields of an existing task by id (get ids from list_tasks or search).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, notes: { type: "string" }, group: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES }, priority: { type: "string", enum: TASK_PRIORITIES },
        due: { type: "string", description: "YYYY-MM-DD, or empty to clear" },
        progress: { type: "integer", minimum: 0, maximum: 100 }
      },
      required: ["id"]
    },
    run: (a) => {
      const doc = readObj(TASKS_KEY) || { tasks: [] };
      const task = arr(doc.tasks).find(t => String(t.id) === String(a.id));
      if (!task) throw new Error("No task with id " + a.id);
      if (a.title != null) task.title = need(a.title, "title").slice(0, 300);
      if (a.notes != null) task.notes = String(a.notes).slice(0, 2000);
      if (a.group != null) task.group = String(a.group).trim().slice(0, 60) || "General";
      if (a.status != null) task.status = oneOf(a.status, TASK_STATUSES, "status");
      if (a.priority != null) task.priority = oneOf(a.priority, TASK_PRIORITIES, "priority");
      if (a.due != null) task.due = optDate(a.due, "due");
      if (a.progress != null) task.progress = Math.max(0, Math.min(100, Number(a.progress) || 0));
      saveObj(TASKS_KEY, doc);
      return task;
    }
  },
  {
    name: "add_achievement",
    description: "Record an achievement on the dashboard's achievements card (date defaults to today).",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, impact: { type: "string" }, tag: { type: "string" }, url: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" } },
      required: ["title"]
    },
    run: (a) => {
      const s = dashboardState();
      const item = { id: newId("a"), date: optDate(a.date, "date") || localDate(), title: need(a.title, "title"),
                     impact: String(a.impact || ""), tag: String(a.tag || ""), url: String(a.url || "") };
      s.achievements = arr(s.achievements).concat(item);
      saveObj(STATE_KEY, s);
      return item;
    }
  },
  {
    name: "add_decision",
    description: "Record a decision and its reasoning on the dashboard's decisions card (date defaults to today).",
    inputSchema: {
      type: "object",
      properties: { decision: { type: "string" }, why: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" } },
      required: ["decision"]
    },
    run: (a) => {
      const s = dashboardState();
      const item = { id: newId("d"), date: optDate(a.date, "date") || localDate(), decision: need(a.decision, "decision"), why: String(a.why || "") };
      s.decisions = arr(s.decisions).concat(item);
      saveObj(STATE_KEY, s);
      return item;
    }
  },
  {
    name: "get_day",
    description: "Everything recorded for one day: standup note, focus blocks, meeting/focus hours, water, walks, plus achievements and decisions dated that day. Defaults to today.",
    inputSchema: { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD" } } },
    run: (a) => {
      const date = optDate(a.date, "date") || localDate();
      const out = { date };
      dailyRows(date, date).forEach(r => { out[r.applet] = r.data; });
      const s = readObj(STATE_KEY) || {};
      out.achievements = arr(s.achievements).filter(x => x.date === date);
      out.decisions = arr(s.decisions).filter(x => x.date === date);
      return out;
    }
  },
  {
    name: "activity_summary",
    description: "Totals over a date range (inclusive): focus blocks, interruptions, focus and meeting hours, water, walks, days with a standup note, and the achievements in that range. Omit both dates for all time.",
    inputSchema: { type: "object", properties: { from: { type: "string", description: "YYYY-MM-DD" }, to: { type: "string", description: "YYYY-MM-DD" } } },
    run: (a) => {
      const from = optDate(a.from, "from"), to = optDate(a.to, "to");
      const s = readObj(STATE_KEY) || {};
      return {
        from: from || "start", to: to || "now", totals: summarize(from, to),
        achievements: arr(s.achievements).filter(x => (!from || x.date >= from) && (!to || x.date <= to))
      };
    }
  }
];

function mcpHandle(msg) {
  if (!msg || typeof msg !== "object" || msg.id === undefined) return null;   // notification: no reply
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  const p = msg.params || {};
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: p.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "tarmac", version: "1.0.0" },
        instructions: "tarmac is the user's personal developer dashboard: tasks, standup notes, focus stats, decisions, achievements."
      });
    case "ping": return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find(t => t.name === p.name);
      if (!tool) return fail(-32602, "Unknown tool: " + p.name);
      try {
        return reply({ content: [{ type: "text", text: JSON.stringify(tool.run(p.arguments || {}), null, 2) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: "Error: " + e.message }], isError: true });
      }
    }
    default: return fail(-32601, "Method not found: " + msg.method);
  }
}

// ============================================================================
//  HTTP
// ============================================================================
// Pages are served from the repo as-is, with the saved documents and the sync
// client (server/sync-client.js) injected at the top of <head> — so the HTML
// files themselves carry no server code and keep working from file://.
const PAGES = {
  "/": "index.html", "/index.html": "index.html", "/tasks.html": "tasks.html",
  "/releases.html": "releases.html", "/history.html": "server/history.html"
};

// '<' could close the <script>; U+2028 / U+2029 are legal in JSON but end a line in JS.
const UNICODE_ESCAPE = String.fromCharCode(92) + 'u';

function servePage(res, file) {
  const html = fs.readFileSync(path.join(ROOT, file), "utf8");
  const shim = fs.readFileSync(path.join(__dirname, "sync-client.js"), "utf8");
  const docs = {};
  DOC_KEYS.forEach(k => { const d = getDoc(k); if (d) docs[k] = { json: d.json, rev: d.rev }; });
  const boot = JSON.stringify({ docs, keys: DOC_KEYS })
    .replace(/[<\u2028\u2029]/g, (c) => UNICODE_ESCAPE + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const inject = `<script>window.__TARMAC__=${boot};\n${shim}\n</script>`;
  const out = html.replace(/<head[^>]*>/i, (m) => m + "\n" + inject);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(out);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")); }
      catch (e) { reject(Object.assign(new Error("invalid JSON body"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

// Local only: reject anything that isn't addressed to localhost (DNS rebinding)
// or that comes from another site's page (cross-site requests carry an Origin).
function isLocalRequest(req) {
  const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`];
  if (!hosts.includes(req.headers.host || "")) return false;
  const origin = req.headers.origin;
  return !origin || hosts.some(h => origin === "http://" + h);
}

// Live updates: every open tab holds one of these and hears about each save.
const streams = new Set();
function broadcast(evt) {
  const line = `data: ${JSON.stringify(evt)}\n\n`;
  streams.forEach(res => res.write(line));
}
function openStream(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write(": connected\n\n");
  streams.add(res);
  req.on("close", () => streams.delete(res));
}

function health() {
  const backups = listBackups();
  return {
    ok: true, database: DB_PATH, backupDir: BACKUP_DIR, lastBackup: backups[0] || null, backups: backups.length,
    docs: db.prepare("SELECT key, rev, writer, updated_at, length(json) AS bytes FROM docs ORDER BY key").all(),
    archivedDays: db.prepare("SELECT count(DISTINCT date) AS n FROM daily").get().n,
    firstDay: db.prepare("SELECT min(date) AS d FROM daily").get().d
  };
}

async function handle(req, res) {
  if (!isLocalRequest(req)) return sendJson(res, 403, { error: "forbidden" });
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const route = url.pathname, method = req.method;

  if (method === "GET" && PAGES[route]) {
    // One origin only: localStorage is per-origin, so 127.0.0.1 and localhost must not both be used.
    if ((req.headers.host || "").startsWith("localhost:")) return servePage(res, PAGES[route]);
    res.writeHead(302, { Location: `http://localhost:${PORT}${req.url}` }); return res.end();
  }
  if (method === "GET" && route === "/api/health") return sendJson(res, 200, health());
  if (method === "GET" && route === "/api/events") return openStream(req, res);
  if (method === "GET" && route === "/api/search") return sendJson(res, 200, search(url.searchParams.get("q"), url.searchParams.get("limit")));
  if (method === "GET" && route === "/api/daily") return sendJson(res, 200, dailyRows(url.searchParams.get("from"), url.searchParams.get("to")));
  if (method === "POST" && route === "/api/backup") return sendJson(res, 200, { file: backupNow() });

  if (route === "/api/history" && method === "GET") {
    const key = url.searchParams.get("key");
    return sendJson(res, 200, db.prepare(
      "SELECT id, key, rev, reason, saved_at, length(json) AS bytes FROM doc_history WHERE key = ? ORDER BY id DESC LIMIT 200").all(key));
  }
  const restore = route.match(/^\/api\/history\/(\d+)\/restore$/);
  if (restore && method === "POST") {
    const h = db.prepare("SELECT key, json FROM doc_history WHERE id = ?").get(Number(restore[1]));
    if (!h) return sendJson(res, 404, { error: "no such version" });
    return sendJson(res, 200, writeDoc(h.key, h.json, "restore", { keep: "before-restore" }));
  }

  // A copy the page wants kept but not made current (it lost a conflict).
  if (route === "/api/stash" && method === "POST") {
    const b = await readJson(req);
    if (!b || !DOC_KEYS.includes(b.key) || typeof b.json !== "string") return sendJson(res, 400, { error: "bad stash" });
    JSON.parse(b.json);
    const cur = getDoc(b.key);
    snapshot(b.key, b.json, cur ? cur.rev : 0, "conflict");
    return sendJson(res, 200, { ok: true });
  }

  const docRoute = route.match(/^\/api\/docs\/([^/]+)$/);
  if (docRoute) {
    const key = decodeURIComponent(docRoute[1]);
    if (!DOC_KEYS.includes(key)) return sendJson(res, 404, { error: "unknown document" });
    const cur = getDoc(key);
    if (method === "GET") return cur ? sendJson(res, 200, cur) : sendJson(res, 404, { error: "not saved yet" });
    if (method === "DELETE") { deleteDoc(key, url.searchParams.get("client") || "browser"); return sendJson(res, 200, { ok: true }); }
    if (method === "PUT") {
      const b = await readJson(req);
      if (!b || typeof b.json !== "string") return sendJson(res, 400, { error: "expected { json, baseRev, client }" });
      if (cur && cur.json === b.json) return sendJson(res, 200, { rev: cur.rev, unchanged: true });
      // Someone else saved since this page last synced: let the page decide (see sync-client.js).
      if (cur && !b.force && Number(b.baseRev) !== cur.rev) {
        return sendJson(res, 409, { rev: cur.rev, json: cur.json, writer: cur.writer });
      }
      return sendJson(res, 200, writeDoc(key, b.json, String(b.client || "browser")));
    }
  }

  if (route === "/mcp") {
    if (method !== "POST") { res.writeHead(405, { Allow: "POST" }); return res.end(); }
    const body = await readJson(req);
    const out = Array.isArray(body) ? body.map(mcpHandle).filter(Boolean) : mcpHandle(body);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
    return sendJson(res, 200, out);
  }

  sendJson(res, 404, { error: "not found" });
}

function serve() {
  const onRequest = (req, res) => {
    handle(req, res).catch(e => {
      if (!res.headersSent) sendJson(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e.message });
      else res.end();
    });
  };
  const main = http.createServer(onRequest);
  main.on("error", (e) => {
    console.error(e.code === "EADDRINUSE" ? `tarmac: port ${PORT} is in use — is tarmac already running?` : "tarmac: " + e.message);
    process.exit(1);
  });
  main.listen(PORT, "127.0.0.1", () => {
    console.log(`tarmac  →  http://localhost:${PORT}`);
    console.log(`data    →  ${DB_PATH}`);
  });
  // "localhost" may resolve to IPv6 first; listen there too when available.
  http.createServer(onRequest).on("error", () => {}).listen(PORT, "::1");

  setInterval(() => broadcast({ ping: 1 }), 25000).unref();   // keep idle streams open
  maintenance();
  setInterval(maintenance, 30 * 60 * 1000).unref();
}

// ============================================================================
//  CLI
// ============================================================================
// Accepts a migrate.html bundle ({ docs: { key: json } }) or a single page's
// own Export file (recognised by its fields).
function importFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  let docs = {};
  if (raw && raw.format === "tarmac-migration" && raw.docs) docs = raw.docs;
  else if (raw && (Array.isArray(raw.tasks) || Array.isArray(raw))) docs[TASKS_KEY] = raw;
  else if (raw && (Array.isArray(raw.milestones) || Array.isArray(raw.sprints) || Array.isArray(raw.timeOff))) docs[RELEASES_KEY] = raw;
  else if (raw && ["applets", "todos", "bookmarkGroups", "daily", "quotas"].some(k => k in raw)) docs[STATE_KEY] = raw;
  else throw new Error("not a tarmac export (no known fields)");

  let n = 0;
  Object.keys(docs).forEach(key => {
    if (!DOC_KEYS.includes(key) || docs[key] == null) return;
    const json = typeof docs[key] === "string" ? docs[key] : JSON.stringify(docs[key]);
    const doc = writeDoc(key, json, "import", { keep: "before-import" });
    console.log(`imported ${key} (rev ${doc.rev}, ${json.length} bytes)`);
    n++;
  });
  if (!n) throw new Error("nothing to import in that file");
}
function exportFile(file) {
  const docs = {};
  DOC_KEYS.forEach(k => { const d = getDoc(k); if (d) docs[k] = JSON.parse(d.json); });
  const out = JSON.stringify({ format: "tarmac-migration", version: 1, exportedAt: nowIso(), docs, daily: dailyRows() }, null, 2);
  if (file) { fs.writeFileSync(file, out); console.log("wrote " + file); } else process.stdout.write(out + "\n");
}

function main() {
  const [cmd, arg] = process.argv.slice(2);
  openDb();
  try {
    if (!cmd || cmd === "serve") return serve();
    if (cmd === "import") { if (!arg) throw new Error("usage: server.js import <file>"); importFile(arg); }
    else if (cmd === "export") exportFile(arg);
    else if (cmd === "backup") console.log("backup written: " + backupNow());
    else throw new Error("unknown command: " + cmd + " (serve | import <file> | export [file] | backup)");
  } catch (e) {
    console.error("tarmac: " + e.message);
    process.exitCode = 1;
  }
  db.close();
}

main();
