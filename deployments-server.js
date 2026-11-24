// Local server: serves the tarmac dashboard and deployments page (static files from this
// folder, safe extensions only) and proxies two read-only Jenkins JSON calls. Credentials come from env vars or a git-ignored .env file.
// Run: tarmac.cmd (or node deployments-server.js), then open http://127.0.0.1:8765/
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const JOB = "REM-Scrum-PM-DEPLOY-Test-V2";
const PORT = Number(process.env.TARMAC_PORT) || 8765;
const HOST = "127.0.0.1";

// Fixed upstream paths: the only things this proxy will ever request.
const BUILDS_PATH = `/job/${JOB}/api/json?tree=` + encodeURIComponent(
  "builds[number,result,building,timestamp,duration,estimatedDuration,url,actions[parameters[name,value]]]{0,25}");
const QUEUE_PATH = "/queue/api/json?tree=" + encodeURIComponent(
  "items[id,why,inQueueSince,task[name],actions[parameters[name,value]]]");

// Minimal KEY=VALUE parser; existing environment variables win.
function loadEnvFile() {
  try {
    const text = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith("#")) continue;
      const v = m[2].replace(/^(['"])(.*)\1$/, "$2");
      if (v && !process.env[m[1]]) process.env[m[1]] = v;
    }
  } catch (e) { /* no .env file: rely on the environment */ }
}
loadEnvFile();

function missingKeys() {
  return ["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"].filter(k => !process.env[k]);
}

async function jenkinsGet(upstreamPath) {
  const base = process.env.JENKINS_URL.replace(/\/+$/, "");
  const auth = Buffer.from(`${process.env.JENKINS_USER}:${process.env.JENKINS_TOKEN}`).toString("base64");
  const res = await fetch(base + upstreamPath, {
    method: "GET",
    headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Object.assign(new Error(`Jenkins answered HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function send(res, code, body, type) {
  res.writeHead(code, { "Content-Type": type || "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function proxy(res, upstreamPath, shape) {
  const missing = missingKeys();
  if (missing.length) return send(res, 200, { ok: false, missing });
  try {
    send(res, 200, { ok: true, data: shape(await jenkinsGet(upstreamPath)) });
  } catch (e) {
    // Message only: never echo headers or the request URL.
    send(res, 200, { ok: false, error: e.status ? e.message : "Could not reach Jenkins (" + (e.cause && e.cause.code || e.name) + ")" });
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};

// Static files from this folder only: safe extensions, no dotfiles, no traversal.
function serveStatic(res, url) {
  let rel;
  try { rel = decodeURIComponent(url); } catch (e) { return send(res, 400, { error: "bad request" }); }
  if (rel === "/") rel = "/index.html";
  const file = path.resolve(__dirname, "." + rel);
  const inside = path.relative(__dirname, file);
  const type = TYPES[path.extname(file).toLowerCase()];
  if (rel.includes("\0") || !inside || inside.startsWith("..") || path.isAbsolute(inside)
      || inside.split(path.sep).some(p => p.startsWith(".")) || !type) {
    return send(res, 403, { error: "forbidden" });
  }
  fs.readFile(file, (err, buf) => err ? send(res, 404, { error: "not found" }) : send(res, 200, buf, type));
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET") return send(res, 405, { error: "GET only" });
  const url = req.url.split("?")[0];
  if (!url.startsWith("/api/")) return serveStatic(res, url);
  if (url === "/api/builds") return proxy(res, BUILDS_PATH, d => ({ job: JOB, base: process.env.JENKINS_URL.replace(/\/+$/, ""), builds: d.builds || [] }));
  if (url === "/api/queue") {
    return proxy(res, QUEUE_PATH, d => ({ items: (d.items || []).filter(i => i.task && i.task.name === JOB) }));
  }
  send(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => {
  const miss = missingKeys();
  console.log(`tarmac deployments: http://${HOST}:${PORT}/`);
  if (miss.length) console.log(`Missing: ${miss.join(", ")} (set in .env or the environment)`);
});
