const { app, BrowserWindow, WebContentsView, ipcMain, clipboard, screen, session } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

app.setName("Penguin · QQ 试用");
if (!process.send || !app.requestSingleInstanceLock()) app.quit();
else start().catch(() => app.quit());

async function start() {
  const tell = (cmd, name) => { if (process.connected) process.send({ cmd, name }) };
  process.once("disconnect", () => app.quit());
  await app.whenReady();
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  let rail = 306;
  const win = new BrowserWindow({
    width: Math.min(1580, width - 26), height: Math.min(990, height - 26),
    minWidth: Math.min(1024, width - 26), minHeight: Math.min(660, height - 26),
    backgroundColor: "#f6f8fa", title: "Penguin · QQ 试用", show: false,
    autoHideMenuBar: true, webPreferences: { preload: join(__dirname, "controls.cjs"),
      sandbox: true, nodeIntegration: false, contextIsolation: true, partition: "qq-controls" },
  });
  win.setMenu(null);
  const partition = "penguin-trial";
  const view = new WebContentsView({ webPreferences: {
    partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  const appSession = session.fromPartition(partition);
  const contents = view.webContents;
  for (const target of [win.webContents, contents]) {
    target.setWindowOpenHandler(() => ({ action: "deny" }));
    target.session.setPermissionRequestHandler((_, __, callback) => callback(false));
    target.session.setPermissionCheckHandler(() => false);
  }
  let origin;
  win.webContents.on("will-navigate", event => event.preventDefault());
  contents.on("will-navigate", (event, url) => {
    if (URL.parse(url)?.origin !== origin) event.preventDefault();
  });
  win.contentView.addChildView(view);
  const size = () => {
    const [w, h] = win.getContentSize();
    view.setBounds({ x: 0, y: 0, width: Math.max(1, w - rail), height: h });
  };
  size();
  win.on("resize", size);
  win.on("closed", () => {
    if (!contents.isDestroyed()) contents.close();
    tell("quit");
    app.quit();
  });
  app.on("second-instance", () => { win.restore(); win.show(); win.focus() });
  const page = join(__dirname, "panel.html");
  ipcMain.on("qq-preview", (e, cmd, name) => {
    if (e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame ||
        e.senderFrame.url !== pathToFileURL(page).href) return;
    if (cmd === "fold" || cmd === "expand") {
      rail = cmd === "fold" ? 46 : 306;
      return size();
    }
    if (["local", "open", "code", "remove", "pause", "resume"].includes(cmd)) tell(cmd, name);
  });
  const show = (p) => { if (!win.isDestroyed()) win.webContents.send("state", p) };
  const open = async id => {
    if (!origin || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return;
    await contents.loadURL(origin + "/chat/" + encodeURIComponent(id));
  };
  await win.loadFile(page);
  process.on("message", async p => {
    if (win.isDestroyed()) return;
    try {
      if (p.type === "init" && !origin) {
        if (!/^http:\/\/localhost:\d+$/.test(p.origin)) return app.quit();
        origin = p.origin;
        await appSession.cookies.set(p.cookie);
        show({ type: "state", state: p.state });
        await open(p.session);
        win.show();
        tell("mounted");
      } else if (p.type === "code") {
        clipboard.writeText(p.command);
        show({ type: "copied", name: p.name });
      } else if (p.type === "open") await open(p.session);
      else if (p.type === "state" || p.type === "notice") show(p);
    } catch {
      show({ type: "notice", text: "页面没有加载完成。请点「本地试聊」重试。" });
      win.show();
    }
  });
  tell("init");
}
