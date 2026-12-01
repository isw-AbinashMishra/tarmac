// Keep the shared "tarmac shell" blocks identical in every page.
//
// The pages are self-contained (no shared .js/.css), so the design tokens + shell CSS,
// the shell markup and the shell script are pasted into each one. index.html is the
// source of truth: edit the blocks there, then run
//
//   node tools/sync-shell.js           copy the three blocks into the other pages
//   node tools/sync-shell.js --check   only report pages that have drifted (exit 1 if any)
//
// Not a build step: nothing is generated, the pages run as they are. Zero dependencies.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SOURCE = "index.html";
const PAGES = ["work.html", "releases.html", "inbox.html", "deployments.html", "server/history.html"];

// Each block runs from its first line to the end marker, both inclusive.
const BLOCKS = [
  { name: "theme boot",
    start: /^[ \t]*<!-- tarmac theme boot:/m,
    end: /\}\)\(\);\s*\n[ \t]*<\/script>/ },
  { name: "tokens + shell css",
    start: /^[ \t]*\/\* =+\n[ \t]*tarmac ui — a vanilla port/m,
    end: /@media \(prefers-reduced-motion: reduce\) \{ \.tm-menu, dialog\.tm-cmdk\[open\] \{ animation: none; \} \}/ },
  { name: "shell markup",
    start: /^[ \t]*<!-- tarmac shell: top bar, avatar menu, command palette\./m,
    end: /<span><kbd class="tm-kbd">Esc<\/kbd> close<\/span>\s*<\/div>\s*<\/dialog>/ },
  { name: "shell script",
    start: /^[ \t]*\/\/ =+\n[ \t]*\/\/  tarmac shell — top bar, avatar menu and command palette/m,
    end: /return \{ refresh, openPalette \};\s*\n[ \t]*\}/ }
];

// Where a block sits in a page's text: { at, text, indent } or null.
function find(html, block) {
  const s = block.start.exec(html);
  if (!s) return null;
  const e = block.end.exec(html.slice(s.index));
  if (!e) return null;
  const text = html.slice(s.index, s.index + e.index + e[0].length);
  return { at: s.index, text, indent: /^[ \t]*/.exec(text)[0].length };
}
// Shift every line from one indentation to another (pages nest their <style>/<script> differently).
function reindent(text, from, to) {
  return text.split("\n").map(line => (line.startsWith(" ".repeat(from)) ? " ".repeat(to) + line.slice(from) : line)).join("\n");
}
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

const check = process.argv.includes("--check");
const source = read(SOURCE).replace(/\r\n/g, "\n");
const master = BLOCKS.map(b => {
  const found = find(source, b);
  if (!found) { console.error(`${SOURCE}: cannot find the "${b.name}" block`); process.exit(2); }
  return found;
});

let drifted = 0;
PAGES.forEach((file) => {
  const raw = read(file);
  const crlf = raw.includes("\r\n");
  let html = raw.replace(/\r\n/g, "\n");
  const notes = [];
  BLOCKS.forEach((b, i) => {
    const found = find(html, b);
    if (!found) { notes.push(`${b.name}: MISSING`); drifted++; return; }
    const next = reindent(master[i].text, master[i].indent, found.indent);
    if (next === found.text) return;
    drifted++;
    notes.push(`${b.name}: ${check ? "differs" : "updated"}`);
    html = html.slice(0, found.at) + next + html.slice(found.at + found.text.length);
  });
  if (!check && notes.length) fs.writeFileSync(path.join(ROOT, file), crlf ? html.replace(/\n/g, "\r\n") : html);
  console.log(`${file}: ${notes.length ? notes.join("; ") : "in sync"}`);
});
process.exit(check && drifted ? 1 : 0);
