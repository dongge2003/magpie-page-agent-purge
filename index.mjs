// magpie 的页面插件宿主入口（OpenCode v1 插件形状）。
//
// 这个插件只做一件事：把 agent-purge 的 Web 控制台（npx agent-purge web）
// 显示在 magpie 的一个页面里。它不改 agent-purge 的任何代码、数据或行为。
//
// magpie 的页面 iframe 是 sandbox="allow-scripts"，原样的 agent-purge 页面
// 进不来（CSP 有 frame-ancestors 'none' 等），所以在宿主这一侧起一个只监听
// 127.0.0.1 的本地转发服务，由 lib/proxy.mjs 负责把它的界面适配到沙箱里。

import { startProxyServer } from "./lib/proxy.mjs";

const DEFAULT_PORT = 7797;
const DEFAULT_UPSTREAM_PORT = 7788;

function intOption(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

function boolOption(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

let started = null;

function start(options) {
  if (started) return started;
  const opts = options && typeof options === "object" ? options : {};
  const port = intOption(opts.port, DEFAULT_PORT);
  const upstreamPort = intOption(opts.upstreamPort, DEFAULT_UPSTREAM_PORT);
  const autoStart = boolOption(opts.autoStart);
  started = startProxyServer({ port, upstreamPort, autoStart }).catch((error) => {
    console.error(`[agent-purge 控制台] 本地转发服务没有起来: ${error?.message || error}`);
    started = null;
    return null;
  });
  return started;
}

// magpie 会把模块导出的每个函数当成插件调用；只导出 OpenCode v1 形状的 server。
export default {
  id: "agent-purge-console",
  server: async (input, options) => {
    await start(options);
    return {};
  },
};
