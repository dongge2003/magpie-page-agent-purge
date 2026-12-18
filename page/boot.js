// 带路页：把自己（也就是 magpie 页面这个 iframe）导航到本地转发服务，
// 由它转发到 agent-purge 控制台（默认 127.0.0.1:7788）。
//
// magpie 给这个页面的 CSP 是 connect-src 'none'，不能先 fetch 探活；
// 唯一能做的联网动作是把自己的 frame 导航到别处，所以这里直接 location.replace。
// 在浏览器里打开 magpie web 时，127.0.0.1 是看页面那台电脑自己，这时用
// bridge 给出的 magpie.service（magpie web 在它自己的地址上替服务转发的路径）。
(async () => {
  const DEFAULT_PORT = 7797;
  let port = DEFAULT_PORT;
  let service = "";

  try { await window.magpie?.ready; } catch {}
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && s) service = s;
  } catch {}
  try {
    const o = await window.magpie?.options?.get?.();
    const p = Number(o?.port);
    if (Number.isFinite(p) && p > 0) port = p;
  } catch {}

  const said = document.getElementById("said");
  const retry = document.getElementById("retry");
  retry?.addEventListener("click", () => location.reload());
  setTimeout(() => {
    if (!said) return;
    said.firstChild.textContent = `还没有连上本地转发服务（端口 ${port}）。请确认 agent-purge 控制台已在运行：npx agent-purge web --no-open`;
    if (retry) retry.style.display = "inline-block";
  }, 5000);

  if (service) {
    location.replace(service);
    return;
  }
  location.replace(`http://127.0.0.1:${port}/`);
})();
