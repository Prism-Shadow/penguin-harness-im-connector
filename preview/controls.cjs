const { ipcRenderer } = require("electron");
const $ = id => document.getElementById(id);
const act = (cmd, name, ticket) => ipcRenderer.send("qq-preview", cmd, name, ticket);
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}
let status, confirming = "", copied = "", expanded = "", copiedRole = "", dropping = "";
function make(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function permissions(r) {
  const { state, role, ticket, until } = r.role;
  const dm = role === "steward";
  const wrap = make("div", null, "settings");
  const top = make("div", null, "row");
  const name = dm ? "两群会话管理" : "重开本群会话";
  const can = dm ? "仅私聊配对人能申请共享或拆分两个群。每次变更仍要在私聊确认，私聊不会加入共享。" :
    "仅允许配对人在本群 @ 机器人，发 /new 或说“我们重新开个对话吧”。其他群不变。";
  const verified = state === "verified";
  const active = state === "granted";
  const waiting = state === "waiting" && Date.now() < until;
  const actions = make("div", null, "row");
  const run = (cmd, text, primary = false) => {
    const b = make("button", text, primary ? "primary" : "");
    b.setAttribute("aria-label", r.label + " · " + text);
    b.disabled = (!status.online || (r.paused && !active));
    b.onclick = () => {
      if (cmd === "askDrop") { dropping = ticket; return paint() }
      dropping = "";
      if (cmd === "keep") return paint();
      b.disabled = true;
      if (cmd === "begin") copiedRole = "";
      act(cmd, r.name, ticket);
    };
    actions.append(b);
  };
  let note = can;
  top.append(make("b", name), make("span", active ? "已授权" : verified ? "身份已验证" : waiting ? "待验证" : "未授权"));
  if (active) {
    if (dm) note = "私聊说“请让 4 人群和 5 人群共用一个新会话”，或要求拆分。核对预览后在原私聊确认。";
    if (dropping === ticket) {
      note = dm ? "撤销后停止使用旧的共享上下文，私聊仍可使用。" : "撤销后配对人仍可聊天，不能再重开本群。";
      run("keep", "保留");
      run("drop", "确认撤销");
    } else run("askDrop", "撤销权限");
  } else if (verified || waiting) {
    if (waiting) {
      const clock = make("span");
      clock.dataset.expires = String(until);
      top.append(clock);
      note = (copiedRole === r.name ? "已复制验证口令。" : "使用验证口令。") +
        (dm ? "请用原账号发到私聊。" : "请用原账号在本群 @阿卡林酱 后粘贴发送。");
      run("begin", "换一个口令", true);
    } else {
      note = "已核实是配对人。" + can;
      run("grant", "确认授权", true);
    }
    run("cancelRole", "取消");
  } else run("begin", "复制验证口令", true);
  wrap.append(top, make("p", note), actions);
  return wrap;
}
function paint() {
  if (!status) return;
  $("live").textContent = status.online ? "网关在线" : "未连接";
  $("live").className = status.online ? "on" : "";
  $("model").textContent = status.model;
  $("count").textContent = status.rooms.filter(r => status.online && r.state === "ready" && !r.paused).length + " / 3 已启用";
  // A drawer can disappear when its pair is revoked, or a dependency is
  // blocked. Do not reopen a stale confirmation when that source returns.
  if (expanded && !status.rooms.some(r => r.name === expanded && r.paired && r.role &&
      (r.state !== "blocked" || r.role.state === "granted"))) {
    expanded = dropping = copiedRole = "";
  }
  if (confirming && !status.rooms.some(r => r.name === confirming && r.paired)) confirming = "";
  const paired = status.rooms.every(r => r.paired);
  $("tip").textContent = paired ? "对话范围" : "首次配对";
  $("paired").hidden = !paired;
  $("onboarding").hidden = paired;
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
        dropping = "";
        if (cmd === "settings") {
          expanded = expanded === r.name ? "" : r.name;
          paint();
          document.querySelector(".settings")?.scrollIntoView({ block: "nearest" });
          return;
        }
        if (cmd === "ask") { confirming = r.name; return paint() }
        confirming = "";
        if (cmd === "cancel") return paint();
        if (cmd === "fresh") el.disabled = true;
        act(cmd, r.name, cmd === "fresh" ? r.role?.ticket : undefined);
      };
      bar.append(el);
    };
    let title = "未配对", note = r.name === "dm" ? "直接对话，回复仅送回这个私聊" : "仅回应点名，回复留在本群";
    if (r.paired) {
      title = r.paused ? "已暂停" : r.state === "starting" ? "正在配对" : r.state === "checking" ? "检查中" : status.online ? "已配对" : "已离线";
      // A binding version is local to one source. Equal versions do not imply shared history.
      if (title === "已配对" && r.hasSession && r.state === "ready") {
        title = r.shared ? "两群共享" : r.retainedHistory ? "含共享历史" : "独立会话";
        if (r.role?.state === "granted") title += r.name === "dm" ? " · 可管理两群" : " · 可重开";
      }
      if (r.state === "ready" && !r.paused && status.online) card.className = "active";
      note = r.hasSession ? "" : r.state === "ready" ? "首次 @ 并发送文字后建立会话" : "正在连接…";
      if (r.changed) note = "新会话待查看，点「会话」打开。";
      if (r.retainedHistory && !r.paused) note = "保留共享记录，只收本群新消息。";
      if (r.name === "dm" && status.review && status.review.until > Date.now()) {
        const clock = make("span");
        clock.dataset.expires = String(status.review.until);
        top.append(clock);
        title = "待确认";
        note = "请在 QQ 私聊核对" + (status.review.mode === "share" ? "共享" : "拆分") + "预览，确认前维持原会话";
      }
      if (r.running && !r.paused && !r.queued) note = "正在处理这条消息…";
      if (r.queued) note = "有 " + r.queued + " 条等待接入，稍后自动处理";
      if (r.issue) {
        card.classList.add("warn");
        note = r.issue === "unconfirmed" ? "未确认回复成功，未自动重发" :
          r.issue === "timeout" ? "任务超时，未自动重发。请先查看会话。" :
          r.issue === "busy" ? "会话忙，等当前对话结束后请重发。" :
          r.issue === "rotationRefused" ? "本次重开未获准，会话未变。请检查权限。" :
          r.issue === "firstText" ? "请先在本群 @ 机器人发一句文字，建立会话后再发附件。" :
          r.issue === "input" ? "未能读取消息，请重新发送文字或附件。" :
          r.issue === "queue" ? "等候消息已满，稍后请重发" :
          r.issue === "expired" ? "有消息已过期，请重新发送" : "有消息未完成，请查看会话";
      }
      if (r.state === "blocked") {
        card.classList.add("warn");
        title = "共享已停用";
        note = "授权已失效。旧记录保留，开新会话后仅本群可用。";
      }
      if (confirming === r.name) {
        note = "解除后不再收件且重启不会恢复，原会话会保留。";
        button("确认解除", "remove", "primary");
        button("取消", "cancel");
      } else {
        if (r.state === "blocked") button("开新会话", "fresh", "primary", !status.online || r.paused || !r.role);
        else button("会话", "open", "primary", !r.hasSession);
        if (r.role && (r.state !== "blocked" || r.role.state === "granted"))
          button(expanded === r.name ? "收起" : "权限", "settings", "", r.paused && r.role.state !== "granted");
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
    card.append(top);
    // Counters start with the pairing and survive a change of Session.
    if (r.paired && r.hasSession) {
      const totals = "本次配对 · 接收 " + r.received + " 条 · 回复 " + r.replies + " 条";
      card.append(make("p", totals, "totals"));
    }
    if (note) card.append(make("p", note));
    card.append(bar);
    if (r.role && expanded === r.name && confirming !== r.name &&
        (r.state !== "blocked" || r.role.state === "granted")) card.append(permissions(r));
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
  if (p.type === "copied") {
    if (p.role) copiedRole = p.name; else copied = p.name;
  }
  paint();
});
