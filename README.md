# tarmac

A personal developer workstation: a dashboard you open as your Chrome homepage / pinned
tab, plus a Work page (initiatives + tasks) and a release calendar. No backend, no build
step, no framework. Vanilla JS + inline CSS, styled as a hand-written port of shadcn/ui.
Works opened directly via `file://`, fully offline.

> Built to the "baseplate" spec. The app, repo, and localStorage key all use the name
> **tarmac**; treat "baseplate" as the spec codename.

---

## Files

| File                          | What it is                                                        |
| ----------------------------- | ---------------------------------------------------------------- |
| `index.html`                  | **Home**: the dashboard (inline CSS + JS). This is all you need to run. Also holds your profile, theme and accent, which the other pages follow. |
| `work.html`                   | **Work**: initiatives and tasks in one page. Tabs: Whiteboard (initiative stickies in zones, arrows for what feeds what, notes), Board, List, Tree, Waterflow (task views). A task can belong to an initiative; each sticky shows its task progress. Storage keys `tarmac:initiatives` and `tarmac:tasks`. See [Work page](#work-page-workhtml). |
| `releases.html`               | **Releases**: REM release calendar: milestones, sprints, time off and a dev-days calculator. Own storage key (`tarmac:releases`) and own Export/Import. |
| `inbox.html`                  | **Inbox**: your open pull requests, the reviews waiting on you and your open Jira issues, linked to each other and to your initiatives. Needs the local server, which makes one read-only call to GitHub and one to Jira; tokens go in the git-ignored `.env`. See [Inbox page](#inbox-page-inboxhtml). |
| `deployments.html`            | **Deploys**: PR deployments status for the Jenkins job `REM-Scrum-PM-DEPLOY-Test-V2`. Needs the local server, which proxies two read-only Jenkins calls; credentials go in a git-ignored `.env` (copy `.env.example`). |
| `tasks.html`, `initiatives.html` | Redirects to `work.html`, so old bookmarks keep working. |
| `server/`, `tarmac.cmd`       | **Optional** local server: saves to a SQLite file, keeps history forever, adds search, backups, the deployments page and an MCP endpoint. `tarmac.cmd` starts it. See [Local server](#local-server-optional). |
| `migrate.html`                | One-time helper to move your browser data into the local server. |
| `README.md`                   | This file.                                                       |
| `tarmac-config.example.json`  | A filled-in example you can **Import** to see the dashboard populated, or use as a template for your own backup JSON. |

Open `index.html` in Chrome. That's it.

---

## The workstation

Every page has the same top bar:

- **Tabs**: Home, Work, Releases, Inbox, Deploys, History. Inbox, Deploys and History only exist on the
  [local server](#local-server-optional); opened from `file://` they open the server address in a new tab.
- **Command palette**: `Ctrl K` (or the search box). Type to jump to a page or a dashboard card, run a command
  (start the focus timer, add a to-do, new task, new initiative, switch theme, export…), open a bookmark, copy a
  snippet, or find a task or initiative by name. `↑` `↓` to move, `Enter` to run. Typing free text always
  offers **New task: “…”**.
- **Avatar menu** (top right): Profile & settings, theme, and the page's own actions (arrange cards and
  backup on Home, export/import on Work and Releases).

### Profile & settings

Avatar → **Profile & settings** on Home (the other pages link to it):

- **You**: name, role and a picture. The picture is resized to 128 px and kept in this browser only. Your first
  name shows in the greeting; your initials are the avatar when there is no picture.
- **Your numbers**: focus blocks and focus streak, achievements this year, decisions logged, tasks completed,
  initiatives in progress.
- **Appearance**: theme (Light / Dark / System / Glass) and accent colour (zinc, green, blue, violet, rose, orange).
- **Dashboard**: grid columns, which cards are shown, and **Arrange cards**.
- **Backup**: Export / Import.

All of it is saved in `tarmac:state` (`state.profile`, `state.theme`), so it is part of the normal backup.
Nothing here needs a network connection or an AI service.

### Home

Under the greeting sit four tiles: focus blocks today (and your streak), open to-dos (overdue in red), tasks in
flight on the Work board (blocked in amber), and the next release. Click a tile to jump to its card or page.

---

## Quick start

1. Open `index.html`.
2. Fill in your real bookmark URLs and first quota — see **"Edit these lines"** below,
   or just do it in-app (hover a bookmark tile → pencil; **+ Add** on the Quota card).
3. Optionally **Export** a backup once you've set things up.

### Set as your Chrome homepage / startup page

1. Chrome → `⋮` → **Settings** → **On startup** → "Open a specific page or set of pages".
2. **Add a new page** and paste the file address, e.g. `file:///D:/source/tarmac/index.html`.
3. Home button: Settings → **Appearance** → enable **Show home button** → same address.
4. Right-click the tab → **Pin** so it survives restarts.

---

## Local server (optional)

Opening the files directly keeps working exactly as before. Running the small server
in `server/` and opening `http://tarmac.localhost:8765` instead adds:

| You get                    | How                                                                 |
| -------------------------- | ------------------------------------------------------------------- |
| Data that survives Chrome  | Every save also lands in a SQLite file on disk (`%LOCALAPPDATA%\tarmac\tarmac.db`). |
| History past 30 days       | Day-scoped data (standup, focus, tally, water, walks) is archived and never pruned. |
| Search                     | One box across tasks, to-dos, standup notes, decisions, achievements, snippets, bookmarks, milestones, initiatives. |
| Undo for bad days          | A version of each page's data about once an hour; restore any of them. |
| Backups                    | A full copy of the database every day (14 dailies + the first of each month). |
| Claude access              | An MCP endpoint so Claude can list/add/update tasks and initiatives (including which initiative a task belongs to), add achievements and decisions, search, and summarise a date range. Optional: the pages themselves never call an AI service. |
| PR deployments             | `deployments.html`, fed by a read-only Jenkins proxy (needs `.env`). |
| Inbox                      | `inbox.html`: your GitHub pull requests and Jira issues, fed by a read-only proxy (needs `.env`). |
| Claude usage               | The **Claude usage** card on Home: estimated cost and tokens per day, repo and model, read from Claude Code's transcripts on this machine (`~/.claude/projects`). No token, and nothing leaves the machine. The first read takes about a minute. |

The bottom-left pill shows the save status and links to **History & search**
(`/history.html`), where all of the above lives.

Requirements: Node 22.5 or newer. No `npm install`, no build step.

### Start and stop

A browser bookmark cannot start a program, so starting is one click outside the browser:

| To | Do this |
| --- | --- |
| Start and open the dashboard | Double-click the **tarmac** shortcut on the desktop (or `tarmac.cmd`). If the server is already running it only opens the dashboard. |
| Stop | Double-click **tarmac stop** on the desktop (or run `tarmac.cmd stop`). The server closes its database and exits. |
| Restart (after editing `.env`) | `tarmac.cmd restart` |
| Never think about it | Start it at sign-in, see below. Then a normal bookmark to `http://tarmac.localhost:8765` always works. |

The server runs in a minimised window titled "tarmac server"; closing that window also stops it.
The desktop shortcuts are plain shortcuts to `tarmac.cmd` (the second one with the argument `stop`),
so you can recreate or pin them anywhere. Or run the server yourself:

```
node server/server.js
```

Then use `http://tarmac.localhost:8765` as your homepage instead of the `file://` address.
Chrome, Edge and Firefox resolve any `*.localhost` name to your own machine, so nothing
needs adding to the hosts file. The port stays: port 80 belongs to Windows/IIS.

Opening a page as `127.0.0.1:8765` or `localhost:8765` sends you to the same page on
`tarmac.localhost:8765`. On the way, anything that browser stored under the old address
is handed to the server: it becomes the saved copy if the server had none, and is kept
under History → Versions if the server already had a different one.
To start it automatically at sign-in (Windows):

```
powershell -ExecutionPolicy Bypass -File server\install-autostart.ps1
```

(`-Remove` undoes it.)

### Move your existing data across (once)

The `file://` pages and `http://tarmac.localhost:8765` are different sites to Chrome, so
they don't share storage.

1. Open `migrate.html` the way you open `index.html` today and click **Download**.
2. `node server/server.js import <path to tarmac-migration.json>`
3. Open `http://tarmac.localhost:8765`.

`import` also accepts a single page's own Export file. From then on, use the
server address; the `file://` copy keeps its old data and no longer changes.

If this browser already holds data at the server address that differs from what you
imported, the imported copy is shown and the browser's copy is kept under
History → Versions.

### Connect Claude Code

```
claude mcp add --transport http --scope user tarmac http://127.0.0.1:8765/mcp
```

(The numeric address on purpose: Windows and Node do not resolve `tarmac.localhost`,
only browsers do.)

### Good to know

- **If the server is not running**, the page won't load. An already-open
  tab keeps working, holds your changes in the browser, and sends them when the
  server is back.
- **If two places change the same thing**, the copy on the server is kept and the
  other is stored under History → Versions, so nothing is lost.
- The server only listens on your own machine (`127.0.0.1`) and refuses requests
  from other websites.
- Other commands: `node server/server.js export [file]`, `node server/server.js backup`.
  Settings: `TARMAC_PORT`, `TARMAC_DATA` environment variables; tokens for Deploys and Inbox in `.env`.
- Don't point `TARMAC_DATA` at a OneDrive/Dropbox folder — sync tools can corrupt a
  live database. Copy the files in `backups\` there instead.

---

## Applets

Nineteen cards, all pure local state:

| id          | Applet                     | Notes                                                            |
| ----------- | -------------------------- | --------------------------------------------------------------- |
| `clock`     | Clock + date               | Live time, full date, days remaining in the calendar month.     |
| `calendar`  | Calendar                   | Month-view grid with prev/next/Today nav; today highlighted. View is transient (not persisted). |
| `workday`   | Time left today            | Click "Start day" (or type a start time) → live countdown to end of day, using the Capacity applet's day length. |
| `quota`     | Monthly quota burn-down    | `{label, monthlyLimit, used, resetDay}`; pace = used% vs elapsed%.|
| `claude`    | Claude usage               | Read-only; needs the local server. Today and the last 7 or 30 days: estimated cost at API list prices, 7-day bars, split by repo and by model. Prices are `CLAUDE_PRICES` in `server/server.js`. |
| `deepwork`  | Deep-work timer            | Pomodoro (default 50/10). Counts focus blocks + interruptions per day. |
| `tally`     | Meeting / focus tally      | Two ± counters in 0.5 steps, ratio, rolling 7-day sparkline.     |
| `water`     | Water                      | Daily glass target (editable via the settings button); click **+ Glass** to log one, fill bar + toast on hitting the goal. Count resets daily. |
| `walks`     | Walk breaks                | ± counter for short walk breaks taken today, rolling 7-day sparkline. Count resets daily. |
| `capacity`  | Working-day capacity split | `{hours, daysPerWeek, items:[{label, pct}]}`; donut pie + per-slice time **per day and per week** (e.g. 10% of an 8h day = 48m/day → 4h/week); flags over/under-allocation. Set day length + days/week via the “Day length” button. |
| `todo`      | To-do list                 | Add/complete/delete, drag-to-reorder, optional due date, open badge. |
| `standup`   | Standup notes buffer       | Free text per day, day-picker for history, "Copy as standup".    |
| `blockers`  | Waiting-on / blocked       | `{item, who, since}`; shows age in days, sorted oldest first.    |
| `bookmarks` | Bookmarks                  | Grouped links with optional emoji/icon; editable in-app + config.|
| `snippets`  | Snippet / command stash    | `{label, snippet, tag}`; click-to-copy, text filter. A snippet whose tag contains `password` is masked on the card (**Show** reveals it until reload, **Copy** still works) and is not searchable by its value. Masked, not encrypted: backups hold it as text. |
| `decisions` | Decision log (light ADR)   | `{date, decision, why}`; newest first, searchable.              |
| `releases`  | REM releases (summary)     | Read-only: the next 2 releases from **releases.html** with countdowns (amber ≤3 days). Milestone dates also show as dots on the Calendar card (hover for names). **Open** goes to the full page. |
| `achievements` | Achievements (appraisal log) | `{date, title, impact, tag, url}`; grouped by month, one year at a time (arrow buttons), searchable. **Copy** puts the viewed year on the clipboard as Markdown, ready to paste into a self-review. |
| `inprogress`| In progress                | `{title, level, notes}`; long-running items you're validating — click a star to set confidence 1-5, delete when it's done (no separate "retire" state). |
| `quotes`    | Dev quote of the day       | Static offline set of programming quotes; one shown per day (deterministic, no network call). |

### Work page (`work.html`)

Initiatives and tasks in one page. Initiatives are the top level; a task can belong to one.

- **Whiteboard** (default tab): initiative stickies grouped in zones, arrows for what feeds what, and free
  notes. Each sticky holds details, a next step, a status, a Jira epic and links, can be marked Live, and drags
  to reorder or change zone. Chips above the board filter by status or Live. A sticky with tasks shows
  done/total and a progress bar; click it to open the Board filtered to that initiative. The initiative dialog
  lists its tasks and has **Add task**.
- **Board / List / Tree / Waterflow**: the task views. Board is a kanban with WIP limits and a collapsed
  Complete rail; Tree groups by initiative first ("No initiative" last). Filter by text (`/` focuses the box,
  `T-3` jumps to a task), by initiative and by group. Click a task for its detail drawer: stage, due date,
  initiative, progress, subtasks, notes.
- **Linking**: pick the initiative in the task dialog or drawer. Deleting an initiative unlinks its tasks.
- **Storage**: `tarmac:initiatives` and `tarmac:tasks`, two separate documents as before, so nothing was
  migrated. Whiteboard Export / Import is in the avatar menu and the palette.
- **Links from anywhere**: `work.html#whiteboard`, `#board`, `#list`, `#tree`, `#waterflow`,
  `#task=<id>`, `#initiative=<id>`, `#new-task`, `#new-task=<title>`, `#new-initiative`.

### Inbox page (`inbox.html`)

Served by the local server only. One screen for what is waiting on you:

- **Waiting on your review**: open pull requests where your review is requested.
- **Your pull requests**: everything you have open, with the check state (dot), review state, draft flag and
  the Jira key found in the title or branch.
- **Your Jira issues**: open issues assigned to you, grouped In progress / To do. An issue shows the pull
  request that names its key; issues and pull requests show the initiative whose Jira key matches (the
  issue's own key or its parent), linking to the Work page. Status `Merged` counts as done and is left out.
- The four tiles on top count reviews waiting, your pull requests (failing checks in red), approved ones, and
  Jira issues in progress. `Ctrl K` on this page also finds every listed pull request and issue.
- It refreshes every two minutes; **Refresh** asks again now.

Set it up once in `.env` (copy `.env.example`), then `tarmac.cmd restart`:

| Value | What |
| --- | --- |
| `GITHUB_TOKEN` | A classic personal access token with the `repo` scope, authorised for your organisation's SSO. |
| `JIRA_URL`, `JIRA_USER`, `JIRA_TOKEN` | Your Jira site, your email, and an Atlassian API token. |

Either half works without the other. The tokens stay in `.env` on your machine: the server makes one fixed
read-only request to each service and the pages never see the tokens.

### Release calendar page (`releases.html`)

Open with **Releases** in the top bar or **Open** on the REM releases card. Ships pre-loaded with the
2026 and 2027 LA Release Calendar (release milestones + sprints); it saves under `tarmac:releases`, separate
from the dashboard state, so back it up with the page's own **Export**.

- **Dev days calculator**: pick a milestone (defaults to the next REM code freeze). It counts weekdays from
  today (or a chosen date) up to that day, subtracts public holidays and your time off, then multiplies by
  your REM allocation. The allocation and hours/day default to the "REM – Dev" slice of the Capacity card;
  type over them to override. A per-sprint split of the same window sits under **Per-sprint split**.
- **Time off & holidays**: add single days or ranges, tagged as your leave or a public holiday. Every
  working-day count on the page uses them.
- **Releases**: one card per release with its milestones and countdowns. Hover a milestone to edit or delete it,
  or use **+ Milestone** to add one.

---

## Data, backup & safety

- **One source of truth:** a single `state` object, persisted (debounced) to
  `localStorage` under the key **`tarmac:state`**. localStorage is per-browser and
  per-profile, so it is *not* a real backup.
- **Real backup = Export / Import JSON.** Export downloads `tarmac-backup-*.json`.
  Import validates the file's shape, then **replaces** state. A bad file shows an error
  toast and leaves your data untouched (no wipe).
- **Storage-quota guard:** if a save fails (storage full/blocked), you get a
  non-blocking toast and your in-memory state is preserved until you close the tab.
- **No telemetry, no external calls** except opening bookmark links. If offline,
  everything still works (no CDN dependency). The quote-of-the-day is a static bundled
  list, not a live API call, for the same reason.

### Day-scoped data

Standup notes, deep-work counts, the meeting/focus tally, the workday start time, and the
water/walk-break counts are stored per day under `state.daily["YYYY-MM-DD"].<applet>`.
Today's key is computed on load and every second, so buffers **roll over automatically at
local midnight**. Past days are kept for history and pruned after **30 days**.

---

## Configuration

All defaults live in the `CONFIG` object at the top of the `<script>` in `index.html`.
**CONFIG only seeds a fresh install** (empty storage). Once you have saved state, change
things in-app, or Export → edit the JSON → Import.

### Enable / disable / reorder applets

**In-app:** avatar → **Profile & settings** → **Dashboard** has a checkbox per card and the grid
column count. **Arrange cards** (also in the avatar menu and the palette) lets you drag cards into
the order you want (or focus a card and use the arrow keys); click **Done arranging** in the top
bar when finished. The ↔ button that appears on a card when you hover it cycles its width. On a
narrow window the grid drops columns instead of squeezing cards.

Also config-driven via `state.applets`:

```js
applets: {
  order:    ["clock", "calendar", "releases", "workday", "quota", "claude", "deepwork", "tally", "water", "walks", "capacity",
             "todo", "standup", "blockers", "bookmarks", "snippets", "decisions", "achievements", "inprogress", "quotes"],
  disabled: []            // e.g. ["decisions"] to hide the decision log
}
```

Edit `CONFIG.applets` for a fresh install, or edit the exported JSON and re-import.

### Add a bookmark group

- **In-app:** **+ Group**, then **+ Link** inside it. Hover a tile → pencil to edit;
  clear a link's label to delete it.
- **In code:** add to `CONFIG.bookmarkGroups`. Each group is
  `{ label, links: [{ label, url, icon }] }`.

### Add a quota instance

- **In-app:** **+ Add** on the Quota card.
- **In code:** add to `CONFIG.quotas`:
  ```js
  { label: "OpenAI", unit: "$", monthlyLimit: 120, used: 0, resetDay: 1, source: "manual" }
  ```
  The **pace** badge compares your usage against a straight-line expectation for how far
  you are into the reset cycle (`over pace` = used% > elapsed%).

  *Future live data:* `computeQuota(q)` is pure — it derives everything from
  `{monthlyLimit, used, resetDay}`. To wire a real source later, add an adapter keyed on
  `q.source` (e.g. `"github"`) that sets `q.used` from a `fetch()` before render. Nothing
  else needs to change. (Live fetching is intentionally out of scope for a `file://` app —
  it needs external APIs + secrets.)

### Add a new applet

No need to touch unrelated code:

1. If it stores data, add a slice to `CONFIG` + `normalizeState()` (or, for a day-scoped
   applet, add a factory to `DAILY_DEFAULTS` and use `day("myid")`).
2. Call `registerApplet({ id, title, wide?, mount(card), render(card), tick? })` in the
   **APPLET DEFINITIONS** section.
3. Add its id to `CONFIG.applets.order`.

The framework builds the card, mounts it once, and renders it from `state`.
See the big header comment in `index.html` for the full contract.

---

## Edit these lines (in `index.html`)

Your real bookmark URLs and first quota, by line number:

| Line | Change                                                                     |
| ---- | ------------------------------------------------------------------------- |
| 626  | `{ label: "Jira",   url: "#REPLACE-ME", ... }` → your Jira URL            |
| 627  | `{ label: "GitHub", url: "#REPLACE-ME", ... }` → your GitHub URL          |
| 628  | Google (already `https://www.google.com`) — change if you like            |
| 629  | Claude (already `https://claude.ai`) — change if you like                 |
| 642  | `label: "GitHub credits"` — rename your first quota                       |
| 644  | `monthlyLimit: 1000` — your allowance                                     |
| 646  | `resetDay: 1` — the day-of-month it resets (1–28)                         |

> Line numbers drift as the file changes. If they're off, just search `index.html`
> for `#REPLACE-ME` (the two bookmarks to fill in) and `GitHub credits` (your first
> quota). See `CLAUDE.md` for the full grep-anchor map.

> ⚠️ Editing `CONFIG` only affects a **fresh install**. If you've already opened the app
> (state is saved), either run `tarmac.reset()` in the console first, or just edit those
> bookmarks/quotas in-app.

---

## Keyboard & debugging

- **`Ctrl K`** opens the command palette on every page.
- Press **`/`** on Home to jump to the add-to-do field (on Work it focuses the task search).
- Theme: avatar menu or palette; **System** follows `prefers-color-scheme`.
- Console: `tarmac.state` (inspect), `tarmac.export()`, `tarmac.reset()`.
