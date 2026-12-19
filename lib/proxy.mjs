// agent-purge 控制台页面的本地转发服务。
//
// 为什么需要它：magpie 的插件页面跑在 sandbox="allow-scripts" 的 iframe 里，
// 原样的 agent-purge 页面有三处进不去：
//   1. 它的 CSP 带 frame-ancestors 'none'，自己拒绝被嵌入；
//   2. 沙箱里的 origin 是 null，它的 /api 请求要过 CORS；
//   3. <script type="module"> 在沙箱 iframe 里不加载；表单提交和 window.confirm
//      也被沙箱禁用。
// 这里的反向代理只转它的界面：去掉阻止嵌入的响应头、补 CORS 头、把 ES module
// 入口合成为经典脚本、把根绝对路径改成相对路径，并加一小份沙箱兼容补丁。
// agent-purge 自己（它的文件、状态、端口）什么都不改。

import http from "node:http";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(HERE, "..", "page");

const DEFAULT_UPSTREAM_PORT = 7788;
const COMPAT_PATH = "/__agent_purge_compat.js";
const STATUS_PATH = "/__agent_purge_status";
const STATUS_SCRIPT_PATH = "/__agent_purge_status.js";
const CONTROL_PATH = "/__agent_purge_control";
const UPSTREAM_TIMEOUT = 30_000;
const PROBE_TIMEOUT = 800;

function intOption(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

// agent-purge 的 web-instance.json（~/.agent-purge 或 AGENT_PURGE_HOME 下）
// 记着当前控制台的端口；读不到就当作没有。
function instancePort() {
  try {
    const home = process.env.AGENT_PURGE_HOME?.trim() || path.join(os.homedir(), ".agent-purge");
    const rec = JSON.parse(readFileSync(path.join(home, "web-instance.json"), "utf8"));
    if (rec && Number.isInteger(rec.port) && rec.port > 0 && rec.port <= 65535) return rec.port;
  } catch {}
  return 0;
}

// 找到全局安装的 agent-purge 包（package.json），读它的 version。
// 只看安装情况，不启动任何东西：PATH 上的 agent-purge 命令、npm root -g，以及几个常见位置。
function readAgentPurgePackage(file) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (j && j.name === "agent-purge") {
      return { installed: true, version: String(j.version || ""), root: path.dirname(file) };
    }
  } catch {}
  return null;
}

function hasNpx() {
  const names = process.platform === "win32" ? ["npx.cmd", "npx.exe", "npx"] : ["npx"];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      try { readFileSync(path.join(dir, name)); return true; } catch {}
    }
  }
  return false;
}

// 读某进程的命令行，看运行中的 agent-purge 是怎么启动的：
// 命令行里带 npm 的 _npx 缓存目录 → npx；否则算全局安装（或别的启动方式）。
function processCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
    }
    if (process.platform === "darwin") {
      const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
      return (r.stdout || "").trim();
    }
    if (process.platform === "win32") {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8", timeout: 3000, windowsHide: true,
      });
      return (r.stdout || "").trim();
    }
  } catch {}
  return "";
}

function detectLaunchKind(pid) {
  const cmd = processCommandLine(pid);
  if (!cmd) return "";
  return /(^|[\\/])_npx([\\/]|$)/i.test(cmd) ? "npx" : "global";
}

// npx 的 JS 入口（npm 包里的 npx-cli.js）。
// Windows 上直接 spawn npx.cmd 要走 cmd.exe，会弹一个终端窗口；用 node 直接跑这个 JS
// 配 windowsHide 就可以完全看不见窗口。
function findNpxCli() {
  const candidates = [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, "node_modules", "npm", "bin", "npx-cli.js"));
    candidates.push(path.join(dir, "lib", "node_modules", "npm", "bin", "npx-cli.js"));
    candidates.push(path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"));
  }
  candidates.push(path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"));
  for (const file of candidates) {
    try { readFileSync(file); return file; } catch {}
  }
  return "";
}

function findNodeExe() {
  const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      try { readFileSync(path.join(dir, name)); return path.join(dir, name); } catch {}
    }
  }
  return "";
}

function findInstalledAgentPurge() {
  const candidates = [];

  // 1) PATH 上的 agent-purge 命令，旁边的 node_modules/agent-purge
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const names = process.platform === "win32"
      ? ["agent-purge.cmd", "agent-purge.exe", "agent-purge.ps1", "agent-purge"]
      : ["agent-purge"];
    let hit = false;
    for (const name of names) {
      try { readFileSync(path.join(dir, name)); hit = true; break; } catch {}
    }
    if (!hit) continue;
    candidates.push(path.join(dir, "node_modules", "agent-purge", "package.json"));
  }

  // 2) npm root -g
  try {
    const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
      shell: process.platform === "win32",
    });
    if (r && r.status === 0 && r.stdout) {
      const root = r.stdout.trim().split(/\r?\n/).pop();
      if (root) candidates.push(path.join(root, "agent-purge", "package.json"));
    }
  } catch {}

  // 3) 常见全局位置
  if (process.platform === "win32" && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "agent-purge", "package.json"));
  }
  candidates.push(
    "/usr/local/lib/node_modules/agent-purge/package.json",
    "/opt/homebrew/lib/node_modules/agent-purge/package.json",
  );

  for (const file of candidates) {
    const info = readAgentPurgePackage(file);
    if (info) return { ...info, npx: hasNpx() };
  }
  return { installed: false, version: "", root: "", npx: hasNpx() };
}

// 安装状态（含版本）查得比较贵（要扫 PATH / 跑 npm），缓存 5 秒。
function installInfo(state) {
  const now = Date.now();
  if (state.installInfo && now - state.installAt < 5000) return state.installInfo;
  const info = findInstalledAgentPurge();
  state.installInfo = info;
  state.installAt = now;
  return info;
}

function httpGet(port, requestPath, timeout = PROBE_TIMEOUT) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, method: "GET", timeout }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function isAgentPurge(port) {
  const res = await httpGet(port, "/api/instance");
  if (!res || res.status !== 200) return false;
  try {
    const j = JSON.parse(res.body.toString("utf8"));
    return j && j.app === "agent-purge";
  } catch {
    return false;
  }
}

// 找到正在运行的 agent-purge 控制台端口：选项 > web-instance.json > 默认 7788。
async function resolveUpstream(state) {
  const now = Date.now();
  if (state.upstream && now - state.upstreamAt < 2000) return state.upstream;

  const candidates = [];
  if (state.upstreamPort) candidates.push(state.upstreamPort);
  const inst = instancePort();
  if (inst) candidates.push(inst);
  candidates.push(DEFAULT_UPSTREAM_PORT);

  let found = 0;
  for (const port of [...new Set(candidates)]) {
    if (await isAgentPurge(port)) { found = port; break; }
  }
  state.upstream = found;
  state.upstreamAt = now;
  return found;
}

// 页面状态：是否安装、是否正在运行、当前版本、是否 npx 启动（launch = "npx" | "global" | ""）。
async function statusSnapshot(state, upstream) {
  const port = upstream === undefined ? await resolveUpstream(state) : upstream;
  const install = installInfo(state);
  let runningVersion = "";
  let launch = "";
  if (port) {
    const res = await httpGet(port, "/api/instance");
    try {
      const j = JSON.parse(res.body.toString("utf8"));
      if (j && j.app === "agent-purge") {
        runningVersion = String(j.version || "");
        const pid = Number(j.pid) || 0;
        const probe = state.launchProbe;
        if (probe && probe.pid === pid && Date.now() - probe.at < 30_000) launch = probe.kind;
        else {
          launch = detectLaunchKind(pid);
          state.launchProbe = { pid, kind: launch, at: Date.now() };
        }
      }
    } catch {}
  }
  return {
    installed: install.installed,
    version: install.version,
    running: !!port,
    runningVersion,
    port: port || 0,
    autoStart: !!state.autoStart,
    npx: !!install.npx,
    launch,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function agentPurgeCli(state) {
  const info = installInfo(state);
  if (!info.root) return "";
  const cli = path.join(info.root, "bin", "agent-purge.mjs");
  try { readFileSync(cli); return cli; } catch { return ""; }
}

// 等 agent-purge 的 /api/instance 应答（resolveUpstream 会强制重新探测）。
async function waitForUpstream(state, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    state.upstream = 0;
    state.upstreamAt = 0;
    const p = await resolveUpstream(state);
    if (p) return p;
    await sleep(300);
  }
  return 0;
}

// 页面上点「启动」：用安装好的 agent-purge 起它的 web 控制台（--no-open，不弹桌面窗口）。
function startAgentPurge(state) {
  if (state.starting) return state.starting;
  state.starting = (async () => {
    if (await resolveUpstream(state)) return;
    const port = intOption(state.upstreamPort, DEFAULT_UPSTREAM_PORT);
    const cli = agentPurgeCli(state);
    let child;
    if (cli) {
      child = spawn(process.execPath, [cli, "web", "--no-open", "--port", String(port)], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env },
      });
    } else if (installInfo(state).npx) {
      // 没装全局包时用 npx 代跑（第一次会下载 agent-purge）。
      // 优先直接 node 跑 npx-cli.js：不经过 cmd.exe，Windows 上不会留终端窗口。
      const args = ["--yes", "agent-purge", "web", "--no-open", "--port", String(port)];
      const npxCli = findNpxCli();
      if (npxCli) {
        // node 执行 npx-cli.js，并用 --require 预加载 npx-hide.cjs 把内层 cmd 的窗口隐藏。
        const nodeExe = findNodeExe() || process.execPath;
        const preload = path.join(HERE, "npx-hide.cjs");
        child = spawn(nodeExe, ["--require", preload, npxCli, ...args], {
          detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env },
        });
      } else if (process.platform === "win32") {
        child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `npx ${args.join(" ")}`], {
          detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env },
        });
      } else {
        child = spawn("npx", args, { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env } });
      }
    } else {
      throw new Error("agent-purge 未安装，也没找到 npx，无法启动");
    }
    child.unref();
    state.child = child;
    const waitMs = cli ? 15_000 : 60_000;
    const ready = await waitForUpstream(state, waitMs);
    if (!ready) throw new Error(`启动超时：agent-purge 控制台 ${waitMs / 1000} 秒内没有响应`);
  })().finally(() => { state.starting = null; });
  return state.starting;
}

function httpPost(port, requestPath) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port, path: requestPath, method: "POST",
      headers: { "content-length": 0 },
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode || 0)); });
    req.on("error", () => resolve(0));
    req.end();
  });
}

// 页面上点「停止」：请运行中的 agent-purge 自己优雅退出（它自己的 /api/exit）。
async function stopAgentPurge(state) {
  const port = await resolveUpstream(state);
  if (!port) return;
  await httpPost(port, "/api/exit");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    state.upstream = 0;
    state.upstreamAt = 0;
    if (!(await resolveUpstream(state))) return;
    await sleep(200);
  }
  throw new Error("停止超时：agent-purge 控制台还在应答");
}

// 把 agent-purge 的 ESM 模块拼成一个经典脚本：去掉 import/export，补齐 import 的别名。
function stripModuleSyntax(code) {
  const aliases = [];
  code = code.replace(/^import\s+([\s\S]*?)\s+from\s+['"][^'"]+['"];?[ \t]*\r?$/gm, (whole, spec) => {
    const inner = spec.trim();
    if (inner.startsWith("{")) {
      for (const part of inner.slice(1, -1).split(",")) {
        const m = part.trim().split(/\s+as\s+/);
        if (m.length === 2) aliases.push(`const ${m[1]} = ${m[0]};`);
      }
    }
    return "";
  });
  code = code.replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
  return { code, aliases };
}

function buildClassicBundle(parts) {
  const chunks = ["'use strict';"];
  const aliases = [];
  for (const [name, text] of parts) {
    const r = stripModuleSyntax(text);
    chunks.push(`\n// ---- ${name} ----\n`, r.code);
    aliases.push(...r.aliases);
  }
  chunks.push("\n// ---- import 别名 ----\n", aliases.join("\n"));
  // 原页面的 fetch('/api/…') 是根绝对路径：在 magpie web 的 /_magpie/service/ 前缀下
  // 会跑到 magpie 自己的根上去。这里改成相对路径，两种打开方式都能用。
  return `(() => {\n${chunks.join("")}\n})();\n`.replace(/(["'`])\/api\//g, "$1./api/");
}

let bundleCache = null;

async function getBundle(state) {
  if (bundleCache && bundleCache.upstream === state.upstream) return bundleCache.text;
  const port = state.upstream;
  const files = [
    ["i18n.mjs", "/i18n.mjs"],
    ["model.mjs", "/model.mjs"],
    ["evidence.mjs", "/evidence.mjs"],
    ["app.js", "/app.js"],
  ];
  const parts = [];
  for (const [name, p] of files) {
    const res = await httpGet(port, p, UPSTREAM_TIMEOUT);
    if (!res || res.status !== 200) throw new Error(`取不到 ${p}（${res ? res.status : "没有应答"}）`);
    parts.push([name, res.body.toString("utf8")]);
  }
  const text = buildClassicBundle(parts);
  bundleCache = { upstream: port, text };
  return text;
}

function rewriteHtml(html, status) {
  // 根绝对路径改成相对路径，这样在 magpie web 的 /_magpie/service/ 前缀下也对
  html = html.replace(/(href|src)="\/(?!\/)/g, '$1="./');
  // agent-purge 的入口是 <script type="module" src="/app.js">，沙箱里 module 不加载。
  // 改成经典 script：先加载沙箱兼容补丁，再加载由代理合成好的经典版 app.js。
  html = html.replace(
    /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["'][^"']*app\.js["'][^>]*>\s*<\/script>/i,
    `<script defer src="./${COMPAT_PATH.slice(1)}"></script>\n<script defer src="./app.js"></script>`
  );
  return injectStatus(html, status);
}

function escHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// 在 agent-purge 的控制台页面里塞一条小状态条（左下角），显示：是否安装 / 正在运行 / 当前版本。
// 运行时不再显示「未安装（可用 npx）」；只有确实是 npx 启动的，才额外显示「通过 npx 启动」。
function injectStatus(html, status) {
  if (!status || typeof html !== "string") return html;
  const running = !!status.running;
  const viaNpx = running && status.launch === "npx";
  const installText = status.installed ? "已安装" : (status.npx ? "未安装（可用 npx）" : "未安装");
  const runningText = running ? "正在运行" : "未运行";
  const versionText = status.version || status.runningVersion ? "v" + (status.version || status.runningVersion) : "—";
  const block = `
<style>
#__ap_status{position:fixed;left:12px;bottom:12px;z-index:2147483647;display:flex;gap:8px;align-items:center;padding:7px 16px;border:1px solid rgba(127,127,127,.5);border-radius:12px;background:rgba(255,255,255,.97);color:#1f2328;font:15px/1.6 system-ui,sans-serif;white-space:nowrap;box-shadow:0 4px 18px rgba(0,0,0,.22)}
#__ap_status .__ap_name{font-weight:700}
#__ap_status .__ap_on{color:#16a34a;font-weight:700}
#__ap_status .__ap_off{color:#dc2626;font-weight:700}
#__ap_status .__ap_npx{color:#2563eb;font-weight:700}
#__ap_status .__ap_sep{opacity:.45}
#__ap_status button{font:inherit;font-weight:600;padding:3px 14px;border:1px solid rgba(127,127,127,.5);border-radius:8px;background:rgba(127,127,127,.12);color:inherit;cursor:pointer}
#__ap_status button:hover{background:rgba(127,127,127,.25)}
#__ap_status button:disabled{opacity:.45;cursor:default}
#__ap_status_msg{color:#dc2626;max-width:30em;overflow:hidden;text-overflow:ellipsis}
@media(prefers-color-scheme:dark){#__ap_status{background:rgba(17,24,39,.96);color:#e5e7eb}}
</style>
<div id="__ap_status" title="agent-purge 插件状态">
  <span class="__ap_name">agent-purge</span><span class="__ap_sep">·</span>
  <span id="__ap_status_install" class="${status.installed || status.npx ? "__ap_on" : "__ap_off"}"${running ? " hidden" : ""}>${escHtml(installText)}</span><span id="__ap_status_install_sep" class="__ap_sep"${running ? " hidden" : ""}>·</span>
  <span id="__ap_status_run" class="${running ? "__ap_on" : "__ap_off"}">${escHtml(runningText)}</span>
  <span id="__ap_status_launch_sep" class="__ap_sep"${viaNpx ? "" : " hidden"}>·</span><span id="__ap_status_launch" class="__ap_npx"${viaNpx ? "" : " hidden"}>通过 npx 启动</span>
  <span class="__ap_sep">·</span>
  <span id="__ap_status_version">${escHtml(versionText)}</span>
  <span id="__ap_status_msg"></span>
  <button id="__ap_status_action" type="button">${running ? "停止" : "启动"}</button>
</div>
<script defer src="./${STATUS_SCRIPT_PATH.slice(1)}"></script>`;
  return html.replace(/<body\b[^>]*>/i, (m) => m + block);
}

function statusPage(s) {
  const installText = s.installed ? "已安装" : (s.npx ? "未安装（可用 npx）" : "未安装");
  const runningText = s.running ? "正在运行" : "未运行";
  const versionText = s.version || s.runningVersion ? "v" + (s.version || s.runningVersion) : "—";
  const help = s.installed
    ? `<p>agent-purge 已安装，但控制台还没在运行。点下方「启动」按钮即可，不用手动敲命令：</p>
  <p>也可以在终端运行 <code>npx agent-purge web --no-open</code>；它默认监听 <code>http://127.0.0.1:${escHtml(s.port || 7788)}</code>。</p>`
    : s.npx
    ? `<p>没有检测到全局安装的 agent-purge，但找到了 npx。点下方「启动」会用 <code>npx agent-purge</code> 临时下载并启动控制台（第一次会慢一点）。</p>
  <p>想装全局包：<code>npm install -g agent-purge</code>。</p>`
    : `<p>没有检测到已安装的 agent-purge，也没找到 npx。可以安装后重新打开本页，再点「启动」：</p>
  <p><code>npm install -g agent-purge</code></p>
  <p>或者直接用终端运行 <code>npx agent-purge web --no-open</code>（页面也会自动发现它）。</p>`;
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<title>agent-purge 控制台</title>
<style>body{font:15px/1.8 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:90vh;color:#57606a}main{max-width:46em;padding:1.5em}h1{font-size:20px}dl{display:grid;grid-template-columns:auto 1fr;gap:.2em .8em;margin:1em 0}dt{color:#8b949e}dd{margin:0;font-weight:600}dd.__ap_on{color:#16a34a}dd.__ap_off{color:#dc2626}code{font-family:ui-monospace,Consolas,monospace;background:rgba(127,127,127,.15);padding:2px 5px;border-radius:4px}button{font:inherit;padding:4px 16px;cursor:pointer}button:disabled{opacity:.45;cursor:default}#__ap_status_msg{color:#dc2626;min-height:1.5em;margin:0}</style>
<main>
  <h1>agent-purge 控制台</h1>
  <dl>
    <dt>安装状态</dt><dd id="__ap_status_install" class="${s.installed || s.npx ? "__ap_on" : "__ap_off"}">${escHtml(installText)}</dd>
    <dt>运行状态</dt><dd id="__ap_status_run" class="${s.running ? "__ap_on" : "__ap_off"}">${escHtml(runningText)}</dd>
    <dt>当前版本</dt><dd id="__ap_status_version">${escHtml(versionText)}</dd>
    <dt>随 magpie 启动</dt><dd>${s.autoStart ? "已开启" : "未开启"}</dd>
  </dl>
  ${help}
  <p id="__ap_status_msg" role="status"></p>
  <p>
    <button id="__ap_status_action" type="button" ${s.installed || s.npx || s.running ? "" : "disabled"}>${s.running ? "停止" : "启动"}</button>
    <button type="button" onclick="location.reload()">刷新</button>
  </p>
</main>
<script defer src="./${STATUS_SCRIPT_PATH.slice(1)}"></script>
</html>`;
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function sendWaiting(res, state, method) {
  if (method === "GET" || method === "HEAD") {
    const body = Buffer.from(statusPage(await statusSnapshot(state)));
    res.writeHead(503, {
      "content-type": "text/html; charset=utf-8",
      "content-length": body.length,
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(method === "HEAD" ? undefined : body);
  } else {
    sendJson(res, 503, { error: `agent-purge 控制台没有在运行（127.0.0.1:${state.upstreamPort}）` });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function upstreamRequest(port, method, requestPath, headers, body) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    delete h.host;
    delete h.origin;
    delete h["sec-fetch-site"];
    delete h["accept-encoding"];
    h.host = `127.0.0.1:${port}`;
    h["accept-encoding"] = "identity";
    const req = http.request({ host: "127.0.0.1", port, method, path: requestPath, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

export async function startProxyServer({ port, upstreamPort, autoStart = false } = {}) {
  const p = intOption(port, 7797);
  const u = intOption(upstreamPort, DEFAULT_UPSTREAM_PORT);
  const state = { upstream: 0, upstreamAt: 0, upstreamPort: u, installInfo: null, installAt: 0, starting: null, child: null, autoStart: !!autoStart };

  const server = http.createServer((req, res) => {
    handle(req, res, state).catch((error) => {
      console.error(`[agent-purge 控制台] ${req.method} ${req.url}: ${error?.message || error}`);
      try {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
        }
        res.end("agent-purge console proxy error");
      } catch {}
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(p, "127.0.0.1", () => {
      server.removeListener("error", reject);
      console.log(`[agent-purge 控制台] 本地转发服务 http://127.0.0.1:${p} → agent-purge 127.0.0.1:${u}`);
      resolve();
    });
  });

  // 配置了 autoStart：插件宿主随 magpie 启动时，也把 agent-purge 控制台拉起来。
  if (state.autoStart) {
    startAgentPurge(state).catch((error) => {
      console.error(`[agent-purge 控制台] 随 magpie 自启动失败: ${error?.message || error}`);
    });
  }

  return { server, port: p };
}

async function handle(req, res, state) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": req.headers["access-control-request-headers"] || "content-type",
      "access-control-max-age": "600",
    });
    res.end();
    return;
  }

  // 小补丁：sandbox 里 window.confirm 被禁用（返回 false）、submit 事件不触发。
  if (pathname === COMPAT_PATH) {
    const body = readFileSync(path.join(PAGE_DIR, "sandbox-compat.js"));
    res.writeHead(200, {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": body.length,
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(body);
    return;
  }

  // 状态接口（状态条每 3 秒来问一次）：是否安装、是否正在运行、当前版本。
  if (pathname === STATUS_PATH) {
    sendJson(res, 200, await statusSnapshot(state));
    return;
  }
  if (pathname === STATUS_SCRIPT_PATH) {
    const body = readFileSync(path.join(PAGE_DIR, "status.js"));
    res.writeHead(200, {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": body.length,
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(body);
    return;
  }

  // 页面上的「启动 / 停止」按钮（POST {action:"start"|"stop"}）：
  // 启动时用装好的 agent-purge 起它的 web 控制台（--no-open），停止时请它自己退出。
  if (pathname === CONTROL_PATH && req.method === "POST") {
    let action = "";
    try {
      const b = await readBody(req);
      action = String(JSON.parse(b.toString("utf8") || "{}").action || "");
    } catch {}
    try {
      if (action === "start") await startAgentPurge(state);
      else if (action === "stop") await stopAgentPurge(state);
      else {
        sendJson(res, 400, { error: "action 应为 start 或 stop" });
        return;
      }
      state.upstream = 0;
      state.upstreamAt = 0;
      sendJson(res, 200, await statusSnapshot(state));
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message || error), ...(await statusSnapshot(state)) });
    }
    return;
  }

  const upstream = await resolveUpstream(state);
  if (!upstream) {
    await sendWaiting(res, state, req.method);
    return;
  }

  try {
    const body = req.method === "GET" || req.method === "HEAD" ? null : await readBody(req);

    // 沙箱里 <script type="module"> 不加载：这里把 agent-purge 的 ESM 入口合成经典脚本。
    if (pathname === "/app.js") {
      const text = await getBundle(state);
      const buf = Buffer.from(text);
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "content-length": buf.length,
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(buf);
      return;
    }

    let up;
    try {
      up = await upstreamRequest(upstream, req.method, req.url || "/", req.headers, body);
    } catch (error) {
      // 刚退出/刚改端口：清掉缓存，下一轮重新找
      state.upstream = 0;
      await sendWaiting(res, state, req.method);
      return;
    }

    const type = String(up.headers["content-type"] || "");
    let outBody = up.body;
    if (type.includes("text/html")) {
      outBody = Buffer.from(rewriteHtml(up.body.toString("utf8"), await statusSnapshot(state, upstream)));
    }

    const h = { ...up.headers };
    delete h["content-security-policy"];
    delete h["content-length"];
    delete h["content-encoding"];
    delete h["transfer-encoding"];
    h["access-control-allow-origin"] = "*";
    h["content-length"] = String(outBody.length);
    res.writeHead(up.status, h);
    res.end(req.method === "HEAD" ? undefined : outBody);
  } catch (error) {
    sendJson(res, 502, { error: `agent-purge 控制台转发失败：${error?.message || error}` });
  }
}
