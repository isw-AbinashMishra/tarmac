# CLAUDE.md

Guidance for Claude Code working in this repo.

## What this is

**tarmac** — a personal developer dashboard. The entire app is ONE self-contained
file, `index.html` (inline CSS + JS, vanilla, no framework). It must run when opened
directly via `file://` as a Chrome homepage / pinned tab. `README.md` is user docs;
`tarmac-config.example.json` is an importable example backup. `tasks.html`,
`releases.html` and `initiatives.html` are sibling pages with their own storage keys;
`deployments.html` only works when served by the local server.

## Golden rules (do not break these)

- **Keep it one file.** Do not split `index.html` into separate `.js`/`.css`, and do
  not add a build step, bundler, npm deps, or `<script type="module">`. ES modules and
  most `fetch()` calls fail under `file://` — that's why everything is inline.
- **No external network / CDN.** Only bookmark links may hit the network. No analytics,
  web fonts, or CDN scripts. The app must work fully offline.
- **The localStorage key is `tarmac:state`.** Don't rename it — it orphans user data.
- **Schema changes:** update `normalizeState()` (and `normalizeDaily()` for day-scoped
  data) so old/partial JSON still loads with sane defaults, and bump `STATE_VERSION`.
  A bad import must never wipe state (see the `looksLikeState` guard).
- **All state changes go through `mutate(fn, opts)`** — it saves (debounced) and
  re-renders. Never touch `localStorage` outside `saveNow()`.
- **Escape everything user-supplied** with `escapeHtml()` inside template strings, and
  run URLs through `safeUrl()`. There is no framework auto-escaping here.
- **Renders must be focus-safe and idempotent.** `render()` can fire at any time
  (mutations, the 1s tick, midnight rollover). Build persistent inputs once in
  `mount()`; in `render()` only refresh dynamic regions and never clobber an input the
  user is typing in (see the standup applet's `document.activeElement` guard). When
  saving on keystroke, use `mutate(fn, { render: false })`.
- **Match the surrounding style:** small functions, clear names, comments at the existing
  density. No golf.

## The optional local server (`server/`)

`node server/server.js` (or `tarmac.cmd`) serves the same pages at
`http://tarmac.localhost:8765` and stores their data in SQLite (`node:sqlite`, zero npm deps — keep it that way). The golden
rules above still hold: the pages must keep working from `file://` with no server.

- **The pages don't know about the server.** `server.js` injects the saved documents
  and `server/sync-client.js` at the top of `<head>` when it serves a page. The client
  hydrates `localStorage` before the page boots, pushes every write to the document keys
  (`DOC_KEYS`: `tarmac:state`, `tarmac:tasks`, `tarmac:releases`, `tarmac:initiatives`),
  and delivers outside changes as a normal `storage` event. So: pages keep using
  `localStorage`; never add `fetch()` calls or server checks to `index.html` /
  `tasks.html` / `releases.html` / `initiatives.html`.
- **One address only.** Pages are served under `tarmac.localhost` (`SITE_HOST`), because
  `localStorage` is per-origin. A page asked for as `127.0.0.1` or `localhost` gets the
  handoff page (`serveHandoff`), which posts that origin's documents to `/api/handoff`
  and then goes to `SITE`. Only browsers resolve `*.localhost`: scripts, `curl` tests and
  the MCP client use `127.0.0.1`, where the API and `/mcp` also answer. Only the files in
  `PAGES` are served.
- **A new page with its own storage key** needs: the key in `DOC_KEYS`, the file in
  `PAGES`, a branch in `project()` and `importFile()`, and an entry in
  `server/history.html` and `migrate.html`.
- **`deployments.html` is the exception** to "no fetch": it has no `file://` mode and
  reads `/api/builds` and `/api/queue`, the read-only Jenkins proxy ("Jenkins" section,
  credentials from `.env`). Keep that proxy to fixed upstream paths.
- **Each page must handle a `storage` event for its own key** (re-read + re-render) —
  that is how changes from Claude/MCP or another browser appear without a reload.
- **Derived tables are rebuilt on every save** in `project()` (search index) and
  `archiveDaily()` (never-pruned daily archive). If you add a searchable field or a
  day-scoped applet, add it there, to `summarize()` and to `server/history.html`.
- **Schema changes to the database:** append a new string to `MIGRATIONS` (never edit
  an old one); `PRAGMA user_version` tracks which have run.
- **MCP tools** write whole documents via `saveObj()`; any shape they produce must
  survive the page's `normalize*()`.
- Don't put literal `</script>` in `sync-client.js` — it is inlined into a script tag.
- Check each with `node --check` (`server/server.js`, `server/sync-client.js`), then run it against
  a scratch database: `TARMAC_DATA=<temp dir> TARMAC_PORT=4799 node server/server.js`.

## Navigating the file for surgical edits

`index.html` is large but greppable. **Prefer `Grep` over reading the whole file.**
Start from the `FILE MAP` comment at the top of the `<script>`, then jump with anchors:

- **Edit an applet** → grep its id, e.g. `id: "deepwork"` (jumps to its
  `registerApplet({...})`). Ids: `clock calendar releases quota todo deepwork tally capacity workday
  standup blockers snippets decisions achievements inprogress bookmarks water walks quotes`.
- **A CSS rule** → grep the class (e.g. `.timer`, `.bm-tile`, `.quota`, `.spark7`).
- **Applet helpers** by name: `computeQuota`, `editQuota`, `moveTodo`, `wireTodoDrag`,
  `timerStart`, `openStandupCopy`, `editSnippet`, `addDecision`, `bookmarkTile`,
  `linkFields`.
- **Core seams**: `const CONFIG`, `normalizeState`, `mutate`, `registerApplet`,
  `renderGrid`, `day(`, `openDialog`, `btn-export`, `file-import`, `Boot + timers`.

Line numbers drift with edits — anchor on these strings, not on line numbers.

## The applet contract

Every card is registered as:

```js
registerApplet({
  id, title, wide?,      // wide:true spans two grid columns
  mount(card) { … },     // build body ONCE + wire delegated events (persistent)
  render(card) { … },    // refresh dynamic region from state (focus-safe, idempotent)
  tick?(card) { … }      // OPTIONAL, ~1×/sec (only clock + deepwork use it)
});
```

`parts(card)` returns `{head, sub, body}`. Delegate events on `head`/`body` (which
persist) so `render()` can replace inner HTML freely without losing listeners.

### Add a new applet

1. If it stores data: add a slice to `CONFIG` and handle it in `normalizeState()`. For
   day-scoped data, add a factory to `DAILY_DEFAULTS` and read it via `day("<id>")`.
2. Call `registerApplet({...})` in the APPLET DEFINITIONS section.
3. Add its id to `CONFIG.applets.order`, and to the applet table in `README.md`.

## Day-scoped state

Standup notes, deep-work counts, and the meeting/focus tally live under
`state.daily["YYYY-MM-DD"].<id>`. Get today's slice with `day("<id>")`. Keys use the
**local** date (`dateKey`, not UTC), roll over at local midnight (checked in the 1s
loop), and are pruned after 30 days.

## Validate before finishing

There's no test suite. At minimum, syntax-check the inline JS (works in the Bash tool):

```bash
node -e 'const fs=require("fs");const m=fs.readFileSync("index.html","utf8").match(/<script>([\s\S]*?)<\/script>/);fs.writeFileSync(process.env.TEMP+"/t.js",m[1])' \
  && node --check "$TEMP/t.js" && echo OK
```

For behavioral changes, also open `index.html` in a browser: confirm the affected card
renders, and that **Export → Import** round-trips cleanly.

## Conventions

- Work on a branch, never commit straight to `main`.
- End commit messages with the `Co-Authored-By:` trailer (see `git log`).
