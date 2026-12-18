// Visual fixture for the actual sandboxed preload. No QQ, clipboard, host or
// model. Clicking "copy" advances the example as if the paired user responded.
const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron");
const { join } = require("node:path");
const preview = join(__dirname, "../preview");
const labels = ["私聊", "4 人群", "5 人群"];
const rooms = ["dm", "four", "five"].map((name, i) => ({
  name, label: labels[i], paired: true, online: true, state: "ready",
  version: i ? 2 : 1, hasSession: true, received: 15, replies: 14,
  role: { role: i ? "operator" : "steward", state: i === 2 ? "granted" : "none", ticket: "test" },
}));
if (process.argv.includes("--changed")) rooms[1].changed = true;
if (process.argv.includes("--refused")) rooms[1].issue = "rotationRefused";
if (process.argv.includes("--shared")) rooms[1].shared = rooms[2].shared = true;
if (process.argv.includes("--retained")) rooms[2].retainedHistory = true;
if (process.argv.includes("--blocked")) {
  delete rooms[0].role;
  rooms[2].state = "blocked";
}
app.whenReady().then(async () => {
  if (process.argv.includes("--light")) nativeTheme.themeSource = "light";
  const win = new BrowserWindow({
    title: "QQ 权限面板 · 离线演示", width: 306, height: process.argv.includes("--short") ? 650 : 884,
    resizable: false, useContentSize: true, autoHideMenuBar: true, show: false,
    webPreferences: { preload: join(preview, "controls.cjs"), sandbox: true, contextIsolation: true },
  });
  win.on("page-title-updated", e => e.preventDefault());
  win.setMenu(null);
  const render = () => {
    if (!win.isDestroyed()) win.webContents.send("state", { type: "state",
      state: { model: "本地演示 · 无外发", online: true, rooms } });
  };
  ipcMain.on("qq-preview", (e, cmd, name) => {
    if (e.sender !== win.webContents) return;
    const r = rooms.find(room => room.name === name);
    if (!r) return;
    if (cmd === "open") r.changed = false;
    if (cmd === "pause" || cmd === "resume") r.paused = cmd === "pause";
    if (cmd === "begin") {
      r.role.state = "waiting";
      r.role.until = Date.now() + 300000;
      win.webContents.send("state", { type: "copied", name, role: true });
      setTimeout(() => {
        if (r.role.state === "waiting") r.role.state = "verified";
        render();
      }, 2000);
    }
    if (cmd === "cancelRole" || cmd === "drop") r.role.state = "none";
    if (cmd === "grant") r.role.state = "granted";
    if (cmd === "fresh" && r.state === "blocked") {
      r.state = "ready";
      r.version++;
      r.changed = true;
    }
    render();
  });
  await win.loadFile(join(preview, "panel.html"));
  render();
  win.show();
});
app.on("window-all-closed", () => app.quit());
