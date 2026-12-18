// 在 magpie 的 sandbox="allow-scripts" 框架里，补上原界面依赖但被沙箱禁掉的能力。
// 只影响这个页面里的显示，不改 agent-purge 的任何文件。
(() => {
  // 沙箱没有 allow-modals：window.confirm 总会返回 false。原界面的删除、停用等
  // 操作都靠 confirm 确认，这里默认接受，免得点了没反应。
  window.confirm = () => true;
  window.alert = (message) => { try { console.log("[agent-purge]", message); } catch {} };
  window.prompt = (_message, defaultValue) => defaultValue ?? null;

  // 沙箱没有 allow-forms：点击 submit 按钮不会触发 submit 事件（只有 click）。
  // 这里把 submit 按钮的点击转成一次合成的 submit 事件，交给界面原有的处理器。
  document.addEventListener("click", (event) => {
    const target = event.target;
    const button = target && target.closest ? target.closest("button, input") : null;
    if (!button || button.disabled) return;

    const tag = button.tagName;
    const type = (button.getAttribute("type") || "").toLowerCase();
    const isSubmit = type === "submit" || (tag === "BUTTON" && type === "");
    if (!isSubmit) return;

    const form = button.form || (button.getAttribute("form") && document.getElementById(button.getAttribute("form")));
    if (!form) return;

    event.preventDefault();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }, true);
})();
