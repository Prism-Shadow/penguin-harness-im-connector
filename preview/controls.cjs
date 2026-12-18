const { ipcRenderer } = require("electron");
const $ = id => document.getElementById(id);
const act = (cmd, name) => ipcRenderer.send("qq-preview", cmd, name);
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}
let status, confirming = "", copied = "";
function make(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function paint() {
  if (!status) return;
  $("live").textContent = status.online ? "网关在线" : "未连接";
  $("live").className = status.online ? "on" : "";
  $("model").textContent = status.model;
  $("count").textContent = status.rooms.filter(r => status.online && r.state === "ready" && !r.paused).length + " / 3 已启用";
  $("rooms").replaceChildren(...status.rooms.map(r => {
    const card = make("article"), top = make("div", null, "row"), bar = make("div", null, "row");
    const waiting = r.waiting && Date.now() < r.until;
    const button = (text, cmd, cls = "", disabled = false) => {
      const el = make("button", text, cls);
      if (cmd === "code") el.prepend(icon(waiting && copied === r.name ? "ok" : "copy"));
      if (cmd === "open") el.append(icon("go"));
      el.setAttribute("aria-label", r.label + " · " + text);
      el.disabled = disabled;
      el.onclick = () => {
        if (cmd === "ask") { confirming = r.name; return paint() }
        confirming = "";
        if (cmd === "cancel") return paint();
        act(cmd, r.name);
      };
      bar.append(el);
    };
    let title = "未配对", note = r.name === "dm" ? "直接对话，回复仅送回这个私聊" : "仅回应点名，回复留在本群";
    if (r.paired) {
      title = r.paused ? "已暂停" : r.state === "starting" ? "正在配对" : r.state === "checking" ? "检查中" : status.online ? "已配对" : "已离线";
      if (r.state === "ready" && !r.paused && status.online) card.className = "active";
      note = r.hasSession ? "已接收 " + r.received + " 条 · 已回复 " + r.replies + " 条 · 会话 " + r.version :
        r.state === "ready" ? "首次 @ 并发送文字后建立会话" : "正在连接…";
      if (r.changed) note = "已切换，点「会话」查看新对话";
      if (r.queued) note = "有 " + r.queued + " 条等待接入，稍后自动处理";
      if (r.issue) {
        card.classList.add("warn");
        note = r.issue === "unconfirmed" ? "未确认回复成功，未自动重发" :
          r.issue === "queue" ? "等候消息已满，稍后请重发" :
          r.issue === "expired" ? "有消息已过期，请重新发送" : "有消息未完成，请查看会话";
      }
      if (confirming === r.name) {
        note = "解除后不再收件，原会话会保留。";
        button("确认解除", "remove", "primary");
        button("取消", "cancel");
      } else {
        button("会话", "open", "primary", !r.hasSession);
        button(r.paused ? "恢复" : "暂停", r.paused ? "resume" : "pause");
        button("解除", "ask", "small");
      }
    } else {
      if (waiting) {
        card.className = "pending";
        title = "待发送";
        const clock = make("span");
        clock.dataset.expires = String(r.until);
        top.append(clock);
        note = copied === r.name ? "已复制，请在对应会话发送" : "等待口令，重新复制会使旧口令失效";
      }
      if (r.state === "failed") {
        title = "未完成";
        note = "配对未完成，请重新复制口令";
        if (r.issue === "removed") {
          title = "已解除";
          note = "QQ 已移除机器人，重新添加后请重新配对";
        }
      }
      button(waiting ? "换一个口令" : "复制配对口令", "code", "primary", !status.online);
    }
    top.prepend(icon(r.name === "dm" ? "person" : "users"), make("h2", r.label));
    top.append(make("span", title));
    card.append(top, make("p", note), bar);
    return card;
  }));
  tick();
}
function tick() {
  for (const el of document.querySelectorAll("[data-expires]")) {
    const s = Math.ceil((Number(el.dataset.expires) - Date.now()) / 1000);
    if (s <= 0) { copied = ""; return paint() }
    el.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
}
window.addEventListener("DOMContentLoaded", () => {
  $("local").onclick = () => act("local");
  $("fold").onclick = () => {
    const collapsed = document.body.classList.toggle("folded");
    const label = collapsed ? "展开 QQ 面板" : "收起 QQ 面板";
    $("fold").title = label;
    $("fold").setAttribute("aria-label", label);
    act(collapsed ? "fold" : "expand");
  };
  setInterval(tick, 1000);
});
ipcRenderer.on("state", (_, p) => {
  if (p.type === "notice") { $("banner").textContent = p.text; $("banner").hidden = false; return }
  if (p.type === "state") status = p.state;
  if (p.type === "copied") copied = p.name;
  paint();
});
