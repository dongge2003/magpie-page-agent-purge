// 控制台页面 / 状态卡片上的状态条：每 3 秒向本地转发服务要一次状态并更新。
// 显示 agent-purge 是否安装、是否正在运行、当前版本；并负责「启动 / 停止」按钮。
(() => {
  const installEl = document.getElementById("__ap_status_install");
  const installSepEl = document.getElementById("__ap_status_install_sep");
  const launchEl = document.getElementById("__ap_status_launch");
  const launchSepEl = document.getElementById("__ap_status_launch_sep");
  const runEl = document.getElementById("__ap_status_run");
  const versionEl = document.getElementById("__ap_status_version");
  const actionEl = document.getElementById("__ap_status_action");
  const msgEl = document.getElementById("__ap_status_msg");
  if (!installEl || !runEl || !versionEl) return;

  let current = null;
  let busy = false;

  function setText(el, text, on) {
    el.textContent = text;
    el.className = on ? "__ap_on" : "__ap_off";
  }

  function show(el, visible) {
    if (el) el.hidden = !visible;
  }

  function paint(s) {
    if (!s || typeof s !== "object") return;
    current = s;
    const running = !!s.running;
    // 运行时不再显示安装状态那一格；只有确实是 npx 启动的，才显示「通过 npx 启动」。
    if (running) {
      show(installEl, false);
      show(installSepEl, false);
    } else {
      show(installEl, true);
      show(installSepEl, true);
      setText(installEl, s.installed ? "已安装" : (s.npx ? "未安装（可用 npx）" : "未安装"), !!(s.installed || s.npx));
    }
    const viaNpx = running && s.launch === "npx";
    show(launchEl, viaNpx);
    show(launchSepEl, viaNpx);
    setText(runEl, running ? "正在运行" : "未运行", running);
    const v = s.version || s.runningVersion || "";
    versionEl.textContent = v ? "v" + v : "—";
    if (actionEl) {
      actionEl.textContent = running ? "停止" : "启动";
      actionEl.disabled = busy || (!s.installed && !s.npx && !s.running);
    }
  }

  let refreshing = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const res = await fetch("./__agent_purge_status", { cache: "no-store" });
      if (res.ok) {
        const s = await res.json();
        paint(s);
        // 控制台式页面（有 #__ap_status）与状态卡片（没有）互相切换
        const onConsole = !!document.getElementById("__ap_status");
        if ((s.running && !onConsole) || (!s.running && onConsole)) location.reload();
      }
    } catch {}
    refreshing = false;
  }

  async function act() {
    if (busy || !current) return;
    const action = current.running ? "stop" : "start";
    if (action === "start" && !current.installed && !current.npx) {
      if (msgEl) msgEl.textContent = "未安装 agent-purge，也没有 npx，无法启动";
      return;
    }
    busy = true;
    if (actionEl) { actionEl.disabled = true; actionEl.textContent = action === "start" ? "启动中…" : "停止中…"; }
    if (msgEl) msgEl.textContent = "";
    try {
      const res = await fetch("./__agent_purge_control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
      location.reload();
      return;
    } catch (error) {
      if (msgEl) msgEl.textContent = String((error && error.message) || error);
      if (actionEl) actionEl.textContent = action === "start" ? "启动" : "停止";
      busy = false;
    }
  }

  if (actionEl) actionEl.addEventListener("click", act);
  setInterval(refresh, 3000);
  refresh();
})();
