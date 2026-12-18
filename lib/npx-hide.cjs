// 给 node 的 --require 预加载：让 npx 在 Windows 上内部 spawn 的子进程也带 windowsHide。
//
// npx 跑包里的 .cmd 包装器时，会经 @npmcli/promise-spawn 再 spawn 一个 cmd.exe。
// 我们最开始只给最外层 spawn 设了 windowsHide，那个内层 cmd.exe 仍会弹一个
// WindowsTerminal 窗口。这里把 child_process.spawn 改一下，把 windowsHide 补到
// 每一次 npx 内部的 spawn 上，窗口就不会出现了。
try {
  const cp = require("node:child_process");
  const originalSpawn = cp.spawn;
  if (typeof originalSpawn === "function" && !originalSpawn.__agentPurgeHidden) {
    const wrapped = function (...args) {
      const last = args[args.length - 1];
      if (last && typeof last === "object" && !Array.isArray(last)) {
        args[args.length - 1] = { ...last, windowsHide: true };
      }
      return originalSpawn.apply(this, args);
    };
    wrapped.__agentPurgeHidden = true;
    cp.spawn = wrapped;
  }
} catch {}
