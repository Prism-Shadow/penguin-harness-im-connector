const { ipcRenderer } = require("electron");
const $ = id => document.getElementById(id);
const act = (cmd, name) => ipcRenderer.send("qq-preview", cmd, name);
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
  $("model").textContent = "阿卡林酱  ·  " + status.model;
  $("count").textContent = status.rooms.filter(r => r.state === "ready" && !r.paused).length + " / 3";
  $("rooms").replaceChildren(...status.rooms.map(r => {
    const card = make("article"), top = make("div", null, "row"), bar = make("div", null, "row");
    const waiting = r.waiting && Date.now() < r.until;
    const button = (text, cmd, cls = "", disabled = false) => {
      const el = make("button", text, cls);
      el.disabled = disabled;
      el.onclick = () => {
        if (cmd === "ask") { confirming = r.name; return paint() }
        confirming = "";
        if (cmd === "cancel") return paint();
        act(cmd, r.name);
      };
      bar.append(el);
    };
    let title = "未配对", note = r.name === "dm" ? "私聊阿卡林酱，直接粘贴口令" : "群内先 @阿卡林酱，再粘贴口令";
    if (r.paired) {
      title = r.paused ? "已暂停" : r.state === "starting" ? "正在配对" : r.state === "checking" ? "检查中" : status.online ? "已配对" : "已离线";
      if (r.state === "ready" && !r.paused && status.online) card.className = "active";
      note = r.hasSession ? "已接收 " + r.received + " 条 · 已回复 " + r.replies + " 条 · 会话 " + r.version : "正在创建独立会话…";
      if (r.issue) note = r.issue === "unconfirmed" ? "未确认回复成功，未自动重发" : "有消息未完成，请查看会话";
      if (confirming === r.name) {
        note = "解除后不再收件，原会话会保留。";
        button("确认解除", "remove", "primary");
        button("取消", "cancel");
      } else {
        button("查看", "open", "primary", !r.hasSession);
        button(r.paused ? "恢复" : "暂停", r.paused ? "resume" : "pause", "", !r.hasSession);
        button("解除", "ask", "small");
      }
    } else {
      if (waiting) {
        title = "待发送";
        const clock = make("span");
        clock.dataset.expires = String(r.until);
        top.append(clock);
        note = copied === r.name ? "已复制，请在对应会话发送" : "等待口令，重新复制会使旧口令失效";
      }
      if (r.state === "failed") { title = "未完成"; note = "配对未完成，请重新复制口令" }
      button(waiting ? "重新复制口令" : "复制配对口令", "code", "primary", !status.online);
    }
    top.prepend(make("h2", r.label));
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
  setInterval(tick, 1000);
});
ipcRenderer.on("state", (_, p) => {
  if (p.type === "notice") { $("banner").textContent = p.text; $("banner").hidden = false; return }
  if (p.type === "state") status = p.state;
  if (p.type === "copied") copied = p.name;
  paint();
});
