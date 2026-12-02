#!/usr/bin/env node
// ============================================================================
//  tarmac local server — optional. The pages still work from file:// without it.
//
//  What it adds when you open http://tarmac.localhost:8765 instead of the file:
//    - every save lands in a SQLite file on disk (not only in Chrome's storage)
//    - day-scoped data is archived forever (the page still prunes at 30 days)
//    - full-text search across tasks, notes, decisions, snippets, achievements
//    - hourly version snapshots + a nightly backup of the whole database
//    - an MCP endpoint (/mcp) so Claude can read and add tasks / achievements
//    - the PR deployments page (deployments.html), via a read-only Jenkins proxy
//    - the Claude usage card on Home, from Claude Code's transcripts on this machine
//
//  Zero dependencies: Node 22.5+ (built-in node:sqlite). No build step.
//
//  Usage:
//    node server/server.js                 start the server (or double-click tarmac.cmd)
//    node server/server.js import <file>   load a migrate.html / Export file
//    node server/server.js export [file]   dump every document as JSON
//    node server/server.js backup          write a backup now
//
//  Env: TARMAC_PORT (default 8765), TARMAC_DATA (default %LOCALAPPDATA%\tarmac),
//       JENKINS_URL / JENKINS_USER / JENKINS_TOKEN, GITHUB_TOKEN, JIRA_URL / JIRA_USER / JIRA_TOKEN
//       (or a git-ignored .env in the repo root)
//
//  SECTIONS (grep the quoted anchor):
//    "Storage"      schema, migrations, getDoc / writeDoc
//    "Projection"   daily archive + search index derived from each document
//    "Backups"      nightly VACUUM INTO + retention, history pruning
//    "MCP"          tool definitions + JSON-RPC handler
//    "Jenkins"      read-only proxy for the PR deployments page
//    "Feeds"        read-only documents the server computes for the pages
//    "Claude usage" token counts and list-price cost from Claude Code's transcripts
//    "HTTP"        routing, page injection, SSE
//    "CLI"          import / export / backup / serve
// ============================================================================
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.TARMAC_PORT) || 8765;
// HOST is where the server listens. SITE_HOST is the one name the pages are served
// under: browsers resolve *.localhost to this machine by themselves. Windows and
// Node do not, so the API and /mcp also answer on 127.0.0.1 for scripts and Claude.
// localStorage is per-origin, so a page asked for under any other name is handed
// off to SITE (see "handoff") rather than served.
const HOST = "127.0.0.1";
const SITE_HOST = "tarmac.localhost";
const SITE = `http://${SITE_HOST}:${PORT}`;
const DATA_DIR = process.env.TARMAC_DATA ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "tarmac");
const DB_PATH = path.join(DATA_DIR, "tarmac.db");
const BACKUP_DIR = path.join(DATA_DIR, "backups");

// The localStorage keys the pages own. One JSON document each.
const STATE_KEY = "tarmac:state";
const TASKS_KEY = "tarmac:tasks";
const RELEASES_KEY = "tarmac:releases";
const INITIATIVES_KEY = "tarmac:initiatives";
const DOC_KEYS = [STATE_KEY, TASKS_KEY, RELEASES_KEY, INITIATIVES_KEY];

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
     tokenize = 'porter unicode61');`,
  // One row per Claude API response found in Claude Code's transcripts ("Claude usage").
  `CREATE TABLE claude_msgs (
     id TEXT PRIMARY KEY, day TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
     session TEXT NOT NULL, fast INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
     cache_read INTEGER NOT NULL, cache_w5 INTEGER NOT NULL, cache_w1 INTEGER NOT NULL) WITHOUT ROWID;
   CREATE INDEX claude_msgs_day ON claude_msgs (day);
   CREATE TABLE claude_files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL);`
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
    // A snippet tagged "password" is searchable by label and tag only, never by its value.
    arr(data.snippets).forEach(s => add("snippet", s.id, "", s.label, /password/i.test(String(s.tag)) ? s.tag : text(s.snippet, s.tag)));
    arr(data.bookmarkGroups).forEach(g => arr(g.links).forEach(l => add("bookmark", l.id, "", l.label, text(g.label, l.url))));
    archiveDaily(data.daily);
  } else if (key === TASKS_KEY) {
    // A task is also found by the name of the initiative it belongs to.
    const names = initiativeNames();
    arr(data.tasks || data).forEach(t => add("task", t.id, t.due, t.title,
      text(t.notes, arr(t.subtasks).map(s => s.title).join("; "), t.group, names[t.initiative], t.status)));
  } else if (key === RELEASES_KEY) {
    arr(data.milestones).forEach(m => add("milestone", m.id, m.date, text(m.release, m.name), m.category));
    arr(data.sprints).forEach(s => add("sprint", s.id, s.start, s.name, text(s.remRelease, s.notes)));
    arr(data.timeOff).forEach(o => add("time off", o.id, o.start, o.label, o.kind));
  } else if (key === INITIATIVES_KEY) {
    const zoneName = {};
    arr(data.zones).forEach(z => { zoneName[z.id] = z.name; });
    arr(data.initiatives).forEach(i => add("initiative", i.id, "", text(i.name, i.sub),
      text(i.note, i.details, i.epic, zoneName[i.zone], i.status)));
    arr(data.notes).forEach(x => add("board note", x.id, "", x.text, ""));
    // Task rows carry initiative names, so a rename here refreshes them too.
    const tasks = readObj(TASKS_KEY);
    if (tasks) project(TASKS_KEY, tasks);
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
// Same values and limits as normalizeTasks() and normalizeBoard() in work.html.
const INITIATIVE_STATUSES = ["experiment", "proposed", "planned", "progress", "hold", "done"];
const EPIC_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function readObj(key) { const d = getDoc(key); return d ? JSON.parse(d.json) : null; }
function saveObj(key, obj) { return writeDoc(key, JSON.stringify(obj), "mcp", { keep: "mcp" }); }
function dashboardState() {
  const s = readObj(STATE_KEY);
  if (!s) throw new Error("No dashboard data on the server yet. Open " + SITE + " once first.");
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
const clip = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
function optEpic(v) {
  const e = clip(v, 20);
  if (e && !EPIC_KEY.test(e)) throw new Error("epic must look like LA-1234");
  return e;
}
// The board document, or a fresh one-zone board when the page has never saved.
function initiativesDoc() {
  const doc = readObj(INITIATIVES_KEY);
  if (doc && Array.isArray(doc.zones) && doc.zones.length && Array.isArray(doc.initiatives)) return doc;
  return { version: 5, zones: [{ id: "general", name: "General" }], initiatives: [], deps: [], notes: [], theme: "light" };
}
// Accepts a zone id or its name (case-insensitive).
function findZone(doc, zone) {
  const want = String(zone).trim().toLowerCase();
  const hit = arr(doc.zones).find(z => String(z.id).toLowerCase() === want || String(z.name).toLowerCase() === want);
  if (!hit) throw new Error("No zone \"" + zone + "\". Zones: " + arr(doc.zones).map(z => z.name).join(", "));
  return hit;
}
// Initiative id -> name, for showing and indexing the initiative a task belongs to.
function initiativeNames() {
  const names = {};
  arr((readObj(INITIATIVES_KEY) || {}).initiatives).forEach(i => { if (i && i.id) names[i.id] = String(i.name || ""); });
  return names;
}
// A task's link to an initiative: an existing initiative id, or "" for none.
function optInitiative(v) {
  const id = clip(v, 60);
  if (id && !(id in initiativeNames())) throw new Error("No initiative with id " + id + " (get ids from list_initiatives)");
  return id;
}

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
    description: "Full-text search across tarmac: tasks, to-dos, standup notes (all dates), decisions, achievements, snippets, blockers, bookmarks, release milestones and sprints, and initiatives.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"] },
    run: (a) => search(need(a.query, "query"), a.limit)
      .map(r => ({ kind: r.kind, id: r.ref, date: r.date, title: r.title.replace(/[⟦⟧]/g, ""), text: r.body.replace(/[⟦⟧]/g, "") }))
  },
  {
    name: "list_tasks",
    description: "List tasks on the task board, optionally filtered by status (" + TASK_STATUSES.join(", ") + "), group or initiative (an initiative id from list_initiatives). Each task carries the id of its initiative (empty when it has none) and that initiative's name.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: TASK_STATUSES }, group: { type: "string" },
        initiative: { type: "string", description: "Initiative id: only the tasks linked to it" }
      }
    },
    run: (a) => {
      oneOf(a.status, TASK_STATUSES, "status");
      const doc = readObj(TASKS_KEY) || { tasks: [] };
      const names = initiativeNames();
      return arr(doc.tasks)
        .filter(t => (!a.status || t.status === a.status) && (!a.group || String(t.group).toLowerCase() === String(a.group).toLowerCase())
          && (!a.initiative || String(t.initiative || "") === String(a.initiative)))
        .map(t => Object.assign({}, t, { initiative: t.initiative || "", initiativeName: names[t.initiative] || "" }));
    }
  },
  {
    name: "add_task",
    description: "Add a task to the task board. Status defaults to backlog, priority to medium. Pass initiative (an id from list_initiatives) to put the task under that initiative.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" }, notes: { type: "string" }, group: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES }, priority: { type: "string", enum: TASK_PRIORITIES },
        initiative: { type: "string", description: "Initiative id the task belongs to" },
        due: { type: "string", description: "YYYY-MM-DD" },
        subtasks: { type: "array", items: { type: "string" } }
      },
      required: ["title"]
    },
    run: (a) => {
      const doc = readObj(TASKS_KEY) || { version: 3, tasks: [] };
      const task = {
        id: newId("t"), title: need(a.title, "title").slice(0, 300), notes: String(a.notes || "").slice(0, 2000),
        status: oneOf(a.status, TASK_STATUSES, "status") || "backlog",
        priority: oneOf(a.priority, TASK_PRIORITIES, "priority") || "medium",
        group: String(a.group || "").trim().slice(0, 60) || "General",
        initiative: optInitiative(a.initiative),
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
        initiative: { type: "string", description: "Initiative id the task belongs to, or empty to unlink" },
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
      if (a.initiative != null) task.initiative = optInitiative(a.initiative);
      if (a.due != null) task.due = optDate(a.due, "due");
      if (a.progress != null) task.progress = Math.max(0, Math.min(100, Number(a.progress) || 0));
      saveObj(TASKS_KEY, doc);
      return task;
    }
  },
  {
    name: "list_initiatives",
    description: "List initiatives on the whiteboard with their zone, optionally filtered by status (" + INITIATIVE_STATUSES.join(", ") + "), zone (id or name) or live (being worked on now). Also returns the zones.",
    inputSchema: { type: "object", properties: { status: { type: "string", enum: INITIATIVE_STATUSES }, zone: { type: "string" }, live: { type: "boolean" } } },
    run: (a) => {
      oneOf(a.status, INITIATIVE_STATUSES, "status");
      const doc = initiativesDoc();
      const zone = a.zone ? findZone(doc, a.zone) : null;
      const zoneName = {};
      arr(doc.zones).forEach(z => { zoneName[z.id] = z.name; });
      return {
        zones: arr(doc.zones).map(z => ({ id: z.id, name: z.name })),
        initiatives: arr(doc.initiatives)
          .filter(i => (!a.status || i.status === a.status) && (!zone || i.zone === zone.id) && (a.live == null || !!i.live === !!a.live))
          .map(i => Object.assign({}, i, { zoneName: zoneName[i.zone] || "" }))
      };
    }
  },
  {
    name: "add_initiative",
    description: "Add an initiative sticky to the whiteboard. Zone is an existing zone id or name (defaults to the first zone); status defaults to proposed.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Up to 60 characters" }, sub: { type: "string", description: "Subtitle, up to 40" },
        zone: { type: "string" }, status: { type: "string", enum: INITIATIVE_STATUSES }, live: { type: "boolean" },
        note: { type: "string", description: "Next step, up to 80" }, details: { type: "string", description: "Up to 600" },
        epic: { type: "string", description: "Jira epic key, e.g. LA-1234" }
      },
      required: ["name"]
    },
    run: (a) => {
      const doc = initiativesDoc();
      const zone = a.zone ? findZone(doc, a.zone) : doc.zones[0];
      const item = {
        id: newId("i"), zone: zone.id, name: need(a.name, "name").slice(0, 60), sub: clip(a.sub, 40),
        status: oneOf(a.status, INITIATIVE_STATUSES, "status") || "proposed", live: a.live === true,
        note: clip(a.note, 80), details: clip(a.details, 600), epic: optEpic(a.epic), links: []
      };
      doc.initiatives = arr(doc.initiatives).concat(item);
      saveObj(INITIATIVES_KEY, doc);
      return item;
    }
  },
  {
    name: "update_initiative",
    description: "Change fields of an existing initiative by id (get ids from list_initiatives or search).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, name: { type: "string" }, sub: { type: "string" }, zone: { type: "string" },
        status: { type: "string", enum: INITIATIVE_STATUSES }, live: { type: "boolean" },
        note: { type: "string" }, details: { type: "string" }, epic: { type: "string", description: "Jira epic key, or empty to clear" }
      },
      required: ["id"]
    },
    run: (a) => {
      const doc = initiativesDoc();
      const item = arr(doc.initiatives).find(i => String(i.id) === String(a.id));
      if (!item) throw new Error("No initiative with id " + a.id);
      if (a.name != null) item.name = need(a.name, "name").slice(0, 60);
      if (a.sub != null) item.sub = clip(a.sub, 40);
      if (a.zone != null) item.zone = findZone(doc, a.zone).id;
      if (a.status != null) item.status = oneOf(a.status, INITIATIVE_STATUSES, "status");
      if (a.live != null) item.live = a.live === true;
      if (a.note != null) item.note = clip(a.note, 80);
      if (a.details != null) item.details = clip(a.details, 600);
      if (a.epic != null) item.epic = optEpic(a.epic);
      saveObj(INITIATIVES_KEY, doc);
      return item;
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
//  Jenkins — read-only proxy for the PR deployments page (deployments.html).
//  Two fixed upstream paths are the only things it will ever request.
// ============================================================================
const JENKINS_JOB = "REM-Scrum-PM-DEPLOY-Test-V2";
const BUILDS_PATH = `/job/${JENKINS_JOB}/api/json?tree=` + encodeURIComponent(
  "builds[number,result,building,timestamp,duration,estimatedDuration,url,actions[parameters[name,value]]]{0,25}");
const QUEUE_PATH = "/queue/api/json?tree=" + encodeURIComponent(
  "items[id,why,inQueueSince,task[name],actions[parameters[name,value]]]");

// Minimal KEY=VALUE parser for the .env in the repo root; existing environment variables win.
function loadEnvFile() {
  try {
    const lines = fs.readFileSync(path.join(ROOT, ".env"), "utf8").split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith("#")) continue;
      const v = m[2].replace(/^(['"])(.*)\1$/, "$2");
      if (v && !process.env[m[1]]) process.env[m[1]] = v;
    }
  } catch (e) { /* no .env file: rely on the environment */ }
}
const jenkinsMissing = () => ["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"].filter(k => !process.env[k]);
const jenkinsBase = () => process.env.JENKINS_URL.replace(/\/+$/, "");

async function jenkinsGet(upstreamPath) {
  const auth = Buffer.from(`${process.env.JENKINS_USER}:${process.env.JENKINS_TOKEN}`).toString("base64");
  const res = await fetch(jenkinsBase() + upstreamPath, {
    method: "GET",
    headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw Object.assign(new Error(`Jenkins answered HTTP ${res.status}`), { upstream: true });
  return res.json();
}
// Always answers 200: the page shows { ok: false } as a banner.
async function jenkinsProxy(res, upstreamPath, shape) {
  const missing = jenkinsMissing();
  if (missing.length) return sendJson(res, 200, { ok: false, missing });
  try {
    sendJson(res, 200, { ok: true, data: shape(await jenkinsGet(upstreamPath)) });
  } catch (e) {
    // Message only: never echo headers or the request URL.
    sendJson(res, 200, { ok: false, error: e.upstream ? e.message : "Could not reach Jenkins (" + ((e.cause && e.cause.code) || e.name) + ")" });
  }
}

// ============================================================================
//  GitHub + Jira — read-only proxy for the inbox page (inbox.html).
//  One fixed request each: a GraphQL query for the token owner's open pull
//  requests, and a JQL search for their open Jira issues. Nothing the page
//  sends reaches the upstream request. Answers are kept for FEED_TTL_MS so a
//  reload does not spend API quota.
//    GITHUB_TOKEN                        classic PAT, repo scope, SSO-authorised
//    JIRA_URL / JIRA_USER / JIRA_TOKEN   site, email, Atlassian API token
// ============================================================================
const FEED_TTL_MS = 30000;
const GITHUB_API = "https://api.github.com/graphql";
const GITHUB_QUERY = `
  query {
    viewer { login }
    authored: search(query: "is:pr is:open author:@me archived:false sort:updated-desc", type: ISSUE, first: 50) { nodes { ...pr } }
    review: search(query: "is:pr is:open review-requested:@me archived:false sort:updated-desc", type: ISSUE, first: 50) { nodes { ...pr } }
  }
  fragment pr on PullRequest {
    number title url isDraft updatedAt reviewDecision baseRefName headRefName
    repository { nameWithOwner } author { login }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  }`;
const JIRA_JQL = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
const JIRA_SEARCH_PATH = "/rest/api/3/search/jql?maxResults=100&fields=summary,status,issuetype,priority,updated,parent&jql=" + encodeURIComponent(JIRA_JQL);
// "Merged" sits in an in-progress category on this board but counts as done.
const JIRA_DONE_STATUSES = ["merged"];

const missingEnv = (keys) => keys.filter(k => !process.env[k]);
const upstreamError = (msg) => Object.assign(new Error(msg), { upstream: true });

function shapePull(n) {
  const last = arr(n.commits && n.commits.nodes)[0];
  const rollup = last && last.commit && last.commit.statusCheckRollup;
  return {
    number: n.number, title: String(n.title || ""), url: String(n.url || ""), draft: !!n.isDraft,
    updated: n.updatedAt, review: n.reviewDecision || "", checks: rollup ? rollup.state : "",
    repo: n.repository ? n.repository.nameWithOwner : "", author: n.author ? n.author.login : "",
    base: n.baseRefName || "", head: n.headRefName || ""
  };
}
async function githubPulls() {
  const res = await fetch(GITHUB_API, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "Content-Type": "application/json", "User-Agent": "tarmac-dashboard" },
    body: JSON.stringify({ query: GITHUB_QUERY }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw upstreamError(`GitHub answered HTTP ${res.status}` + (res.status === 401 ? " (check GITHUB_TOKEN)" : ""));
  const body = await res.json();
  if (!body.data) throw upstreamError("GitHub: " + ((arr(body.errors)[0] || {}).message || "no data"));
  const pulls = (part) => arr(part && part.nodes).filter(n => n && n.number).map(shapePull);
  return { login: body.data.viewer ? body.data.viewer.login : "", authored: pulls(body.data.authored), review: pulls(body.data.review) };
}
async function jiraIssues() {
  const base = process.env.JIRA_URL.replace(/\/+$/, "");
  const auth = Buffer.from(`${process.env.JIRA_USER}:${process.env.JIRA_TOKEN}`).toString("base64");
  const res = await fetch(base + JIRA_SEARCH_PATH, {
    method: "GET",
    headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw upstreamError(`Jira answered HTTP ${res.status}` + (res.status === 401 ? " (check JIRA_USER / JIRA_TOKEN)" : ""));
  const body = await res.json();
  const issues = arr(body.issues).filter(i => i && i.key && i.fields).map(i => {
    const f = i.fields, status = f.status || {};
    return {
      key: String(i.key), summary: String(f.summary || ""), status: String(status.name || ""),
      category: (status.statusCategory && status.statusCategory.key) || "", type: f.issuetype ? f.issuetype.name : "",
      priority: f.priority ? f.priority.name : "", updated: f.updated || "", parent: f.parent ? String(f.parent.key) : ""
    };
  }).filter(i => !JIRA_DONE_STATUSES.includes(i.status.toLowerCase()));
  return { base, issues };
}
// Always answers 200: the page shows { ok: false } as a banner. ?fresh=1 skips the short cache.
const feedCache = {};
async function feedProxy(res, name, missing, load, fresh) {
  if (missing.length) return sendJson(res, 200, { ok: false, missing });
  const hit = feedCache[name];
  if (hit && !fresh && Date.now() - hit.at < FEED_TTL_MS) return sendJson(res, 200, { ok: true, data: hit.data });
  try {
    const data = await load();
    feedCache[name] = { at: Date.now(), data };
    sendJson(res, 200, { ok: true, data });
  } catch (e) {
    // Message only: never echo headers, tokens or the request URL.
    sendJson(res, 200, { ok: false, error: e.upstream ? e.message : `Could not reach ${name} (${(e.cause && e.cause.code) || e.name})` });
  }
}

// ============================================================================
//  Feeds — read-only documents the server computes and the pages only read.
//  A feed reaches a page the same way a saved document does: it is put into
//  localStorage (key "tarmac:feed:<name>") before the page boots, and a change
//  arrives as a "storage" event (see sync-client.js). So a page reads a feed
//  with no fetch() and shows an empty state under file://, where there is none.
//  Feeds live in memory only: each one is rebuilt from its source at startup.
// ============================================================================
const FEED_PREFIX = "tarmac:feed:";
const feeds = {};                 // key -> JSON string
function publishFeed(name, obj) {
  const key = FEED_PREFIX + name, json = JSON.stringify(obj);
  if (feeds[key] === json) return;
  feeds[key] = json;
  broadcast({ feed: key });
}

// ============================================================================
//  Claude usage — what Claude Code spent, read from its own transcripts
//  (~/.claude/projects/**/*.jsonl). Nothing leaves this machine and no token
//  is needed. Each API response is stored once in claude_msgs, so the history
//  outlives Claude Code's own transcript clean-up.
//    - A response is written to the transcript once per content block, and
//      again in a resumed session's file: rows are keyed by message id +
//      request id, or the totals come out about three times too high.
//    - Only files whose size or modified time changed are read again.
//    - Cost is an estimate at API list prices (CLAUDE_PRICES), not a bill.
// ============================================================================
const CLAUDE_PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
const CLAUDE_SCAN_MS = 2 * 60 * 1000;
const CLAUDE_FEED_DAYS = 30;
// US$ per million tokens: input, output, cache read. A cache write costs 1.25x
// input (5-minute) or 2x input (1-hour); a cache read 0.1x input unless given.
// Fast mode is billed at twice the standard rate. Update when prices change:
// costs are worked out when the feed is built, so a new price applies to all history.
const CLAUDE_PRICES = {
  "claude-fable-5-2":  { in: 8,   out: 40,  read: 0.20 },
  "claude-fable-5-1":  { in: 10,  out: 50,  read: 0.25 },
  "claude-fable-5":    { in: 10,  out: 50,  read: 1 },
  "claude-opus-5-5":   { in: 4,   out: 20,  read: 0.20 },
  "claude-opus-5":     { in: 5,   out: 25 },
  "claude-opus-4-8":   { in: 5,   out: 25 },
  "claude-opus-4-7":   { in: 5,   out: 25 },
  "claude-opus-4-6":   { in: 5,   out: 25 },
  "claude-sonnet-5-5": { in: 2,   out: 10,  read: 0.10 },
  "claude-sonnet-5":   { in: 2,   out: 10 },
  "claude-sonnet-4-6": { in: 3,   out: 15 },
  "claude-haiku-5-5":  { in: 0.1, out: 0.5 },
  "claude-haiku-4-5":  { in: 1,   out: 5 }
};
const claudePrice = (model) => CLAUDE_PRICES[String(model).replace(/-\d{8}$/, "")] || null;   // ids may carry a date suffix
// Cost in US$ of one aggregated row, or null when the model has no price here.
function claudeCost(r) {
  const p = claudePrice(r.model);
  if (!p) return null;
  const read = p.read == null ? p.in * 0.1 : p.read;
  const usd = (r.input * p.in + r.output * p.out + r.cache_read * read + r.cache_w5 * p.in * 1.25 + r.cache_w1 * p.in * 2) / 1e6;
  return r.fast ? usd * 2 : usd;
}

function walkJsonl(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  entries.forEach(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  });
  return out;
}
// The repo a response belongs to: the nearest folder at or above its working
// directory that holds a .git, so a session that moved into a subfolder still
// counts for its repo. A Claude worktree (<repo>/.claude/worktrees/<name>)
// counts as its repo; a folder outside any repo (or gone since) goes by its own name.
const claudeProjects = new Map();   // cwd -> name
function claudeProject(cwd) {
  const start = String(cwd || "").replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/i, "").replace(/[\\/]+$/, "");
  if (claudeProjects.has(start)) return claudeProjects.get(start);
  let name = path.basename(start) || "unknown";
  for (let dir = start, up; dir; dir = up) {
    if (fs.existsSync(path.join(dir, ".git"))) { name = path.basename(dir) || name; break; }
    up = path.dirname(dir);
    if (up === dir) break;
  }
  claudeProjects.set(start, name);
  return name;
}
const tokenCount = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

// Every API response in one transcript, keyed by message id + request id.
async function readClaudeFile(file) {
  const rows = new Map();
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.indexOf('"usage"') === -1) continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }   // a line still being written
    const m = o && o.message, u = m && m.usage;
    if (!u || o.type !== "assistant" || !m.id || !m.model || m.model === "<synthetic>") continue;
    const when = new Date(o.timestamp);
    if (isNaN(when)) continue;
    const written = tokenCount(u.cache_creation_input_tokens);
    const w1 = Math.min(written, tokenCount((u.cache_creation || {}).ephemeral_1h_input_tokens));
    rows.set(m.id + ":" + (o.requestId || ""), {
      day: localDate(when), model: String(m.model), project: claudeProject(o.cwd),
      session: String(o.sessionId || ""), fast: u.speed === "fast" ? 1 : 0,
      input: tokenCount(u.input_tokens), output: tokenCount(u.output_tokens),
      cache_read: tokenCount(u.cache_read_input_tokens), cache_w5: written - w1, cache_w1: w1
    });
  }
  return rows;
}

// Read the transcripts that changed since the last scan, then publish the feed.
let claudeScanning = null;
function scanClaude() {
  if (!claudeScanning) {
    claudeScanning = scanClaudeOnce()
      .catch(e => console.error("tarmac: Claude usage scan failed:", e.message))
      .finally(() => { claudeScanning = null; });
  }
  return claudeScanning;
}
async function scanClaudeOnce() {
  if (!fs.existsSync(CLAUDE_PROJECTS)) return publishFeed("claude", { version: 1, status: "missing" });
  const known = new Map(db.prepare("SELECT path, size, mtime FROM claude_files").all().map(r => [r.path, r]));
  if (!known.size) publishFeed("claude", { version: 1, status: "scanning" });   // first run reads everything: about a minute
  else if (!feeds[FEED_PREFIX + "claude"]) publishFeed("claude", claudeFeed()); // just started: show what is stored while reading the rest
  const putMsg = db.prepare(`INSERT INTO claude_msgs (id, day, model, project, session, fast, input, output, cache_read, cache_w5, cache_w1)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                             ON CONFLICT (id) DO UPDATE SET day = excluded.day, model = excluded.model, project = excluded.project,
                               session = excluded.session, fast = excluded.fast, input = excluded.input, output = excluded.output,
                               cache_read = excluded.cache_read, cache_w5 = excluded.cache_w5, cache_w1 = excluded.cache_w1`);
  const putFile = db.prepare(`INSERT INTO claude_files (path, size, mtime) VALUES (?, ?, ?)
                              ON CONFLICT (path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime`);
  for (const file of walkJsonl(CLAUDE_PROJECTS)) {
    let st, rows;
    try { st = fs.statSync(file); } catch (e) { continue; }          // removed since the walk
    const mtime = Math.floor(st.mtimeMs), old = known.get(file);
    if (old && old.size === st.size && old.mtime === mtime) continue;
    try { rows = await readClaudeFile(file); } catch (e) { continue; }
    tx(() => {
      rows.forEach((r, id) => putMsg.run(id, r.day, r.model, r.project, r.session, r.fast, r.input, r.output, r.cache_read, r.cache_w5, r.cache_w1));
      putFile.run(file, st.size, mtime);                              // size as it was before the read: a file that grew meanwhile is read again
    });
  }
  publishFeed("claude", claudeFeed());
}

// The Home card's document: the last CLAUDE_FEED_DAYS days, one entry per day,
// plus the split by model and by repo over the last 7 and 30 days.
function claudeFeed() {
  const dates = [];
  for (let i = CLAUDE_FEED_DAYS - 1; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); dates.push(localDate(d)); }
  const from = dates[0], week = dates[dates.length - 7];
  const blank = () => ({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 });
  const add = (into, r, cost) => {
    into.cost += cost || 0; into.input += r.input; into.output += r.output;
    into.cacheRead += r.cache_read; into.cacheWrite += r.cache_w5 + r.cache_w1; into.messages += r.n;
  };
  const days = {}, split = { model: { d7: {}, d30: {} }, project: { d7: {}, d30: {} } }, unpriced = new Set();
  dates.forEach(d => { days[d] = Object.assign({ date: d, sessions: 0 }, blank()); });

  db.prepare(`SELECT day, model, project, fast, sum(input) AS input, sum(output) AS output, sum(cache_read) AS cache_read,
                     sum(cache_w5) AS cache_w5, sum(cache_w1) AS cache_w1, count(*) AS n
              FROM claude_msgs WHERE day >= ? GROUP BY day, model, project, fast`).all(from).forEach(r => {
    if (!days[r.day]) return;                                         // a clock set ahead: ignore
    const cost = claudeCost(r);
    if (cost == null) unpriced.add(r.model);
    add(days[r.day], r, cost);
    ["model", "project"].forEach(by => {
      const name = r[by];
      add(split[by].d30[name] || (split[by].d30[name] = blank()), r, cost);
      if (r.day >= week) add(split[by].d7[name] || (split[by].d7[name] = blank()), r, cost);
    });
  });
  db.prepare("SELECT day, count(DISTINCT session) AS s FROM claude_msgs WHERE day >= ? GROUP BY day").all(from)
    .forEach(r => { if (days[r.day]) days[r.day].sessions = r.s; });

  const cents = (v) => Math.round(v * 100) / 100;
  const ranked = (map) => Object.keys(map).map(name => Object.assign({ name }, map[name], { cost: cents(map[name].cost) }))
    .sort((a, b) => b.cost - a.cost || b.output - a.output);
  const first = db.prepare("SELECT min(day) AS d FROM claude_msgs").get().d;
  return {
    version: 1, status: "ok", firstDay: first || "",
    days: dates.map(d => Object.assign(days[d], { cost: cents(days[d].cost) })),
    byModel: { d7: ranked(split.model.d7), d30: ranked(split.model.d30) },
    byProject: { d7: ranked(split.project.d7), d30: ranked(split.project.d30) },
    unpriced: [...unpriced].sort()
  };
}

// ============================================================================
//  HTTP
// ============================================================================
// Pages are served from the repo as-is, with the saved documents and the sync
// client (server/sync-client.js) injected at the top of <head> — so the HTML
// files themselves carry no server code and keep working from file://.
const PAGES = {
  "/": "index.html", "/index.html": "index.html", "/work.html": "work.html",
  "/tasks.html": "tasks.html", "/initiatives.html": "initiatives.html",   // old addresses: stubs that go to work.html
  "/releases.html": "releases.html",
  "/inbox.html": "inbox.html", "/deployments.html": "deployments.html", "/history.html": "server/history.html"
};

// '<' could close the <script>; U+2028 / U+2029 are legal in JSON but end a line in JS.
const UNICODE_ESCAPE = String.fromCharCode(92) + 'u';

function servePage(res, file) {
  const html = fs.readFileSync(path.join(ROOT, file), "utf8");
  const shim = fs.readFileSync(path.join(__dirname, "sync-client.js"), "utf8");
  const docs = {};
  DOC_KEYS.forEach(k => { const d = getDoc(k); if (d) docs[k] = { json: d.json, rev: d.rev }; });
  const boot = JSON.stringify({ docs, keys: DOC_KEYS, feeds })
    .replace(/[<\u2028\u2029]/g, (c) => UNICODE_ESCAPE + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const inject = `<script>window.__TARMAC__=${boot};\n${shim}\n</script>`;
  const out = html.replace(/<head[^>]*>/i, (m) => m + "\n" + inject);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(out);
}

// A page was asked for under another name (127.0.0.1, localhost). That origin's
// browser storage may hold documents the server has never seen, so this small
// page posts them to /api/handoff before going to the same page on SITE. It
// remembers what it sent, and sends a document again only if it changed.
function serveHandoff(res, reqUrl) {
  const cfg = JSON.stringify({ to: SITE + reqUrl, keys: DOC_KEYS })
    .replace(/[<\u2028\u2029]/g, (c) => UNICODE_ESCAPE + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const html = `<!doctype html><meta charset="utf-8"><title>tarmac</title>
<body style="font:14px system-ui,sans-serif;padding:24px"><p id="msg">Opening ${SITE_HOST}…</p>
<script>
(function () {
  var cfg = ${cfg}, MARK = "tarmac-sync:handoff";
  var go = function () { location.replace(cfg.to); };
  var ls; try { ls = window.localStorage; } catch (e) { return go(); }
  var print = function (v) { for (var h = 5381, i = 0; i < v.length; i++) h = (h * 33 + v.charCodeAt(i)) | 0; return v.length + ":" + h; };
  var sent = {}; try { sent = JSON.parse(ls.getItem(MARK) || "{}") || {}; } catch (e) { sent = {}; }
  var docs = {}, any = false;
  cfg.keys.forEach(function (k) {
    var v = ls.getItem(k);
    if (v != null && sent[k] !== print(v)) { docs[k] = v; sent[k] = print(v); any = true; }
  });
  if (!any) return go();
  fetch("/api/handoff", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ docs: docs }) })
    .then(function (r) { if (!r.ok) throw new Error(r.status); ls.setItem(MARK, JSON.stringify(sent)); go(); })
    .catch(function () {
      document.getElementById("msg").textContent = "Could not hand the data in this browser to the tarmac server. Reload to try again.";
    });
})();
${"<"}/script>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

// What the handoff page found. The server's copy stays current when it has one;
// a different copy from the browser is kept in history, never dropped.
function acceptHandoff(docs) {
  const out = {};
  Object.keys(docs || {}).forEach(key => {
    const json = docs[key];
    if (!DOC_KEYS.includes(key) || typeof json !== "string") return;
    try { JSON.parse(json); } catch (e) { out[key] = "skipped: not JSON"; return; }
    const cur = getDoc(key);
    if (!cur) { writeDoc(key, json, "handoff"); out[key] = "adopted"; }
    else if (cur.json !== json) { snapshot(key, json, cur.rev, "handoff"); out[key] = "kept in history"; }
    else out[key] = "same";
  });
  return out;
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

// Local only: reject anything that isn't addressed to this machine by name (DNS rebinding)
// or that comes from another site's page (cross-site requests carry an Origin).
function isLocalRequest(req) {
  const hosts = [`${SITE_HOST}:${PORT}`, `localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`];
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
  const url = new URL(req.url, SITE);
  const route = url.pathname, method = req.method;

  if (method === "GET" && PAGES[route]) {
    // One origin only: localStorage is per-origin, so pages are served under SITE alone.
    if ((req.headers.host || "") === `${SITE_HOST}:${PORT}`) return servePage(res, PAGES[route]);
    return serveHandoff(res, req.url);
  }
  if (method === "GET" && route === "/api/health") return sendJson(res, 200, health());
  if (method === "GET" && route === "/api/events") return openStream(req, res);
  if (method === "GET" && route === "/api/search") return sendJson(res, 200, search(url.searchParams.get("q"), url.searchParams.get("limit")));
  if (method === "GET" && route === "/api/daily") return sendJson(res, 200, dailyRows(url.searchParams.get("from"), url.searchParams.get("to")));
  if (method === "POST" && route === "/api/backup") return sendJson(res, 200, { file: backupNow() });
  // Clean stop for "tarmac.cmd stop": answer first, then close the database and exit.
  if (method === "POST" && route === "/api/shutdown") {
    sendJson(res, 200, { ok: true });
    setTimeout(() => { try { db.close(); } catch (e) { /* already closed */ } process.exit(0); }, 150);
    return;
  }
  if (method === "GET" && route === "/api/builds") {
    return jenkinsProxy(res, BUILDS_PATH, d => ({ job: JENKINS_JOB, base: jenkinsBase(), builds: d.builds || [] }));
  }
  if (method === "GET" && route === "/api/queue") {
    return jenkinsProxy(res, QUEUE_PATH, d => ({ items: (d.items || []).filter(i => i.task && i.task.name === JENKINS_JOB) }));
  }
  if (method === "GET" && route === "/api/github/pulls") {
    return feedProxy(res, "GitHub", missingEnv(["GITHUB_TOKEN"]), githubPulls, url.searchParams.has("fresh"));
  }
  if (method === "GET" && route === "/api/jira/issues") {
    return feedProxy(res, "Jira", missingEnv(["JIRA_URL", "JIRA_USER", "JIRA_TOKEN"]), jiraIssues, url.searchParams.has("fresh"));
  }

  const feedRoute = route.match(/^\/api\/feeds\/([^/]+)$/);
  if (feedRoute && method === "GET") {
    const key = decodeURIComponent(feedRoute[1]);
    return Object.hasOwn(feeds, key) ? sendJson(res, 200, { key, json: feeds[key] }) : sendJson(res, 404, { error: "unknown feed" });
  }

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

  if (route === "/api/handoff" && method === "POST") {
    const b = await readJson(req);
    return sendJson(res, 200, acceptHandoff(b && b.docs));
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
  main.listen(PORT, HOST, () => {
    console.log(`tarmac  →  ${SITE}`);
    console.log(`mcp     →  http://${HOST}:${PORT}/mcp`);
    console.log(`data    →  ${DB_PATH}`);
    const missing = jenkinsMissing();
    if (missing.length) console.log(`deploys →  off, missing ${missing.join(", ")} (set in .env or the environment)`);
    const inboxMissing = missingEnv(["GITHUB_TOKEN", "JIRA_URL", "JIRA_USER", "JIRA_TOKEN"]);
    if (inboxMissing.length) console.log(`inbox   →  partly off, missing ${inboxMissing.join(", ")} (set in .env or the environment)`);
  });
  // A browser may try IPv6 first for a localhost name; listen there too when available.
  http.createServer(onRequest).on("error", () => {}).listen(PORT, "::1");

  setInterval(() => broadcast({ ping: 1 }), 25000).unref();   // keep idle streams open
  maintenance();
  setInterval(maintenance, 30 * 60 * 1000).unref();
  scanClaude();
  setInterval(scanClaude, CLAUDE_SCAN_MS).unref();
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
  else if (raw && Array.isArray(raw.zones) && Array.isArray(raw.initiatives)) docs[INITIATIVES_KEY] = raw;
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
    if (!cmd || cmd === "serve") { loadEnvFile(); return serve(); }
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
