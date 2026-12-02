// ============================================================================
//  tarmac sync client — injected into every page by server/server.js.
//  (Never loaded under file://, where the pages use localStorage alone.)
//
//  The pages keep reading and writing localStorage exactly as before. This
//  script sits underneath:
//    1. before the page boots, it puts the server's copy of each document
//       into localStorage (unless this browser has edits the server lacks);
//    2. it watches writes to the tarmac:* keys and sends each one to the server;
//    3. it listens for saves made elsewhere (another browser, Claude via MCP)
//       and hands them to the page as an ordinary "storage" event.
//  It also stores the server's read-only feeds (tarmac:feed:*) for the page to read.
//
//  Bookkeeping lives in localStorage under tarmac-sync:meta:
//    { client, keys: { <key>: { rev, dirty, deleted? } } }
//  rev = server revision this browser last agreed with; dirty = local edits
//  not yet confirmed by the server.
// ============================================================================
(function () {
  "use strict";

  var boot = window.__TARMAC__ || { docs: {}, keys: [] };
  var KEYS = boot.keys;
  var META_KEY = "tarmac-sync:meta";
  var ls;
  try { ls = window.localStorage; } catch (e) { return; }   // storage blocked: nothing to sync

  var rawSet = Storage.prototype.setItem;
  var rawRemove = Storage.prototype.removeItem;
  var isDoc = function (k) { return KEYS.indexOf(String(k)) !== -1; };

  function get(k) { try { return ls.getItem(k); } catch (e) { return null; } }
  function put(k, v) { try { rawSet.call(ls, k, v); return true; } catch (e) { return false; } }

  function readMeta() {
    var m = null;
    try { m = JSON.parse(get(META_KEY) || "null"); } catch (e) { /* rebuilt below */ }
    if (!m || typeof m !== "object") m = {};
    if (!m.client) m.client = "browser-" + Math.random().toString(36).slice(2, 10);
    if (!m.keys || typeof m.keys !== "object") m.keys = {};
    return m;
  }
  function writeMeta(m) { put(META_KEY, JSON.stringify(m)); }
  function entry(m, k) { return m.keys[k] || (m.keys[k] = { rev: 0, dirty: false }); }

  function request(method, url, body, keepalive) {
    var opts = { method: method, headers: { "Content-Type": "application/json" } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    if (keepalive) opts.keepalive = true;
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        return { ok: r.ok, status: r.status, data: data };
      });
    });
  }
  var docUrl = function (k) { return "/api/docs/" + encodeURIComponent(k); };
  // Park a copy in the server's version history without making it current.
  function stash(k, json) { request("POST", "/api/stash", { key: k, json: json }).catch(function () {}); }

  // ── 0. Feeds: read-only documents the server computes ───────────────────
  // (see "Feeds" in server.js). Stored for the page to read; never sent back.
  var FEEDS = boot.feeds || {};
  Object.keys(FEEDS).forEach(function (k) { put(k, FEEDS[k]); });
  function refreshFeed(k) {
    request("GET", "/api/feeds/" + encodeURIComponent(k)).then(function (r) {
      if (!r.ok || typeof r.data.json !== "string" || FEEDS[k] === r.data.json) return;
      var old = get(k);
      FEEDS[k] = r.data.json;
      if (put(k, r.data.json)) announce(k, old, r.data.json);
    }).catch(function () {});
  }

  // What the server is known to hold, per key — lets us skip no-op saves.
  var synced = {};

  // ── 1. Reconcile before the page reads anything ─────────────────────────
  var notices = [];
  (function reconcile() {
    var meta = readMeta();
    KEYS.forEach(function (k) {
      var srv = boot.docs[k], local = get(k), e = entry(meta, k);
      if (e.deleted) return;                                   // a reset is still on its way: resent below
      if (!srv) { if (local != null) { e.dirty = true; e.rev = 0; } return; }   // server has nothing yet: upload ours
      synced[k] = srv.json;
      if (local === srv.json) { e.rev = srv.rev; e.dirty = false; return; }
      if (e.dirty && local != null) {
        if (e.rev === srv.rev) { synced[k] = null; return; }   // only we changed it: keep ours, push below
        stash(k, local);                                       // both changed: server wins, ours is kept in History
        notices.push("Newer data was saved elsewhere; this browser's unsaved copy is under History → Versions.");
      } else if (!e.rev && local != null) {
        stash(k, local);                                       // first contact (say, after an import): server wins, ours is kept too
      }
      if (put(k, srv.json)) { e.rev = srv.rev; e.dirty = false; }
    });
    writeMeta(meta);
  })();

  // ── 2. Watch the pages' writes ──────────────────────────────────────────
  Storage.prototype.setItem = function (k, v) {
    rawSet.apply(this, arguments);
    if (this === ls && isDoc(k)) markDirty(String(k), String(v));
  };
  Storage.prototype.removeItem = function (k) {
    rawRemove.apply(this, arguments);
    if (this === ls && isDoc(k)) markDeleted(String(k));
  };

  function markDirty(k, v) {
    var m = readMeta(), e = entry(m, k);
    if (!e.dirty && !e.deleted && v === synced[k]) return;     // same as the server's copy
    e.dirty = true; delete e.deleted;
    writeMeta(m);
    schedule(k);
  }
  function markDeleted(k) {
    var m = readMeta(), e = entry(m, k);
    e.deleted = true; e.dirty = false;
    writeMeta(m);
    sendDelete(k);
  }

  var timers = {}, inflight = {};
  function schedule(k, ms) {
    clearTimeout(timers[k]);
    timers[k] = setTimeout(function () { timers[k] = null; push(k); }, ms == null ? 400 : ms);
    setStatus("saving");
  }

  function push(k, force, keepalive) {
    if (inflight[k]) { schedule(k, 300); return; }
    var m = readMeta(), e = entry(m, k);
    if (e.deleted) { sendDelete(k); return; }
    var body = get(k);
    if (body == null || !e.dirty) { settle(); return; }
    inflight[k] = true;
    request("PUT", docUrl(k), { json: body, baseRev: e.rev, client: m.client, force: !!force }, keepalive)
      .then(function (r) {
        inflight[k] = false;
        if (r.status === 409) { onConflict(k, body, r.data); return; }
        if (!r.ok) { setStatus(r.status >= 500 ? "offline" : "error"); if (r.status >= 500) schedule(k, 5000); return; }
        var m2 = readMeta(), e2 = entry(m2, k);
        e2.rev = r.data.rev;
        synced[k] = body;
        if (get(k) === body) e2.dirty = false;                 // else a newer write is already scheduled
        writeMeta(m2);
        settle();
      })
      .catch(function () { inflight[k] = false; setStatus("offline"); schedule(k, 5000); });
  }

  // The server holds a revision we haven't seen.
  function onConflict(k, body, srv) {
    if (srv.writer === readMeta().client) { push(k, true); return; }   // another tab of this browser: last write wins, as it always has
    stash(k, body);
    adopt(k, srv.json, srv.rev);
    note("That change clashed with one saved elsewhere. The other one was kept; yours is under History → Versions.");
    settle();
  }

  function sendDelete(k) {
    var m = readMeta();
    request("DELETE", docUrl(k) + "?client=" + encodeURIComponent(m.client), undefined, true)
      .then(function (r) {
        if (!r.ok) return;
        var m2 = readMeta(), e2 = entry(m2, k);
        if (e2.deleted) { delete e2.deleted; e2.rev = 0; synced[k] = null; writeMeta(m2); }
        if (e2.dirty) schedule(k);                             // the page re-seeded while we waited
      })
      .catch(function () { setStatus("offline"); });
  }

  // Take the server's copy and tell the page, the same way another tab would.
  function adopt(k, json, rev) {
    var old = get(k);
    if (!put(k, json)) return;
    var m = readMeta(), e = entry(m, k);
    e.rev = rev; e.dirty = false; delete e.deleted;
    writeMeta(m);
    synced[k] = json;
    announce(k, old, json);
  }
  function announce(k, oldValue, newValue) {
    try {
      window.dispatchEvent(new StorageEvent("storage", {
        key: k, oldValue: oldValue, newValue: newValue, storageArea: ls, url: location.href
      }));
    } catch (e) { /* very old browser: the next reload picks it up */ }
  }

  // ── 3. Hear about saves made elsewhere ──────────────────────────────────
  var shown = {};   // last value this tab's page was told about, per key
  function listen() {
    var es = new EventSource("/api/events");
    es.onopen = function () { resume(); };
    es.onerror = function () { setStatus("offline"); };        // EventSource reconnects by itself
    es.onmessage = function (ev) {
      var d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (d && d.feed) { refreshFeed(String(d.feed)); return; }
      if (!d || !isDoc(d.key)) return;
      var m = readMeta();
      if (d.writer === m.client || entry(m, d.key).dirty) return;   // ours, or ours is about to be pushed
      if (d.deleted) return;                                   // a reset elsewhere: keep this browser's copy
      request("GET", docUrl(d.key)).then(function (r) {
        if (!r.ok || entry(readMeta(), d.key).dirty) return;
        if (get(d.key) !== r.data.json) adopt(d.key, r.data.json, r.data.rev);
        else if (shown[d.key] !== r.data.json) announce(d.key, null, r.data.json);   // another tab stored it; this page still has to re-read
        shown[d.key] = r.data.json;
      }).catch(function () {});
    };
  }
  // Back online (or first connect): send whatever is still waiting.
  function resume() {
    var m = readMeta(), waiting = false;
    KEYS.forEach(function (k) {
      var e = entry(m, k);
      if (e.deleted) { sendDelete(k); waiting = true; }
      else if (e.dirty) { schedule(k, 0); waiting = true; }
    });
    if (!waiting) setStatus("saved");
  }
  function settle() {
    var m = readMeta();
    var pending = KEYS.some(function (k) { return entry(m, k).dirty || inflight[k]; });
    setStatus(pending ? "saving" : "saved");
  }

  // Leaving the page: send pending saves now. (If one doesn't make it, the
  // dirty flag survives in localStorage and the next page load sends it.)
  function flush() {
    KEYS.forEach(function (k) {
      if (!timers[k]) return;
      clearTimeout(timers[k]); timers[k] = null;
      var body = get(k);
      push(k, false, !!body && body.length < 60000);           // keepalive requests are capped at 64 KB
    });
  }
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function () { if (document.hidden) flush(); });

  // ── Status pill (bottom-left) ───────────────────────────────────────────
  var STATUS = {
    saved:   { dot: "#4ade80", text: "Saved to disk" },
    saving:  { dot: "#fbbf24", text: "Saving…" },
    offline: { dot: "#f87171", text: "Server offline — changes kept in this browser" },
    error:   { dot: "#f87171", text: "Couldn’t save to the server" }
  };
  var status = "saving", pill = null, noteTimer = null;
  function setStatus(s) { status = s; paint(); }
  function note(msg) {
    if (!pill) { notices.push(msg); return; }
    pill.querySelector("[data-t]").textContent = msg;
    pill.style.opacity = "1";
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { noteTimer = null; pill.style.opacity = ".5"; paint(); }, 9000);
  }
  function paint() {
    if (!pill || noteTimer) return;                            // a notice is showing: don't overwrite it
    var s = STATUS[status] || STATUS.saved;
    pill.querySelector("[data-d]").style.background = s.dot;
    pill.querySelector("[data-t]").textContent = s.text;
  }
  function buildPill() {
    var onHistory = /history\.html$/.test(location.pathname);
    pill = document.createElement(onHistory ? "div" : "a");
    if (!onHistory) { pill.href = "/history.html"; pill.title = "Search everything, browse history, restore versions"; }
    pill.id = "tarmac-sync-pill";
    pill.innerHTML =
      '<span data-d style="width:7px;height:7px;border-radius:50%;flex:none"></span><span data-t></span>' +
      (onHistory ? "" : '<span style="opacity:.7">· History &amp; search</span>');
    pill.style.cssText =
      "position:fixed;left:12px;bottom:12px;z-index:2147483000;display:flex;align-items:center;gap:7px;" +
      "max-width:min(560px,calc(100vw - 24px));padding:5px 10px;border-radius:6px;" +
      "font:12px/1.3 Outfit,system-ui,-apple-system,'Segoe UI',sans-serif;text-decoration:none;" +
      // The pages' own tokens (tarmac ui), with fallbacks for a page that has none.
      "color:hsl(var(--popover-foreground,240 10% 4%));background:hsl(var(--popover,0 0% 100%));" +
      "border:1px solid hsl(var(--border,240 6% 90%));box-shadow:0 2px 10px rgba(0,0,0,.14);" +
      "opacity:.5;transition:opacity .15s";
    pill.onmouseenter = function () { pill.style.opacity = "1"; };
    pill.onmouseleave = function () { if (!noteTimer) pill.style.opacity = ".5"; };
    document.body.appendChild(pill);
    paint();
    if (notices.length) note(notices[notices.length - 1]);
  }

  function start() { buildPill(); listen(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
