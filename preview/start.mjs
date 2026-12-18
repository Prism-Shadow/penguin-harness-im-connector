import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve, join, dirname } from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { penguin, load, safeEnv } from "./penguin.mjs";
import { switchboard } from "./switchboard.mjs";
import { places } from "./admission.mjs";
import { localSession } from "./profile.mjs";
import { singleAccount } from "./instance.mjs";
import { inspect } from "../scripts/doctor.mjs";

const [build, plugin, dir, electron, flag, data, ...extra] = process.argv.slice(2);
if (!(build && plugin && dir && electron && flag === "--allow-qq-and-model" && data && !extra.length))
  throw Error("explicit_qq_and_model_required");
const joint = resolve(build), source = resolve(data), root = resolve(dir);
const packages = join(joint, "penguin/packages");
const desktop = join(dirname(fileURLToPath(import.meta.url)), "desktop.cjs");
let pg, board, connection, ui, timer, finish, release;
const ended = new Promise(resolve => { finish = resolve });
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => finish());
function post(p) { if (ui?.connected) ui.send(p, () => {}) }
function log(code) { console.log(new Date().toISOString(), code) }
async function run() {
  const { liveServerLock } = await load(packages, "server/dist/lock.js");
  if (await liveServerLock(source)) throw Error("daily_server_active");
  const db = new DatabaseSync(join(source, "web.db"), { readOnly: true });
  let account;
  try {
    const rows = db.prepare("SELECT config_json FROM messaging_bindings WHERE channel='qq' AND enabled=1").all();
    if (rows.length !== 1) throw Error("expected_one_account");
    const { appId, appSecret } = JSON.parse(rows[0].config_json);
    if (typeof appId !== "string" || !appId || typeof appSecret !== "string" || !appSecret)
      throw Error("account_missing");
    account = { appId, appSecret };
  } finally { db.close() }
  release = await singleAccount(account.appId, () => post({ type: "focus" }));
  if (!release) return log("already_running");
  const portable = resolve(plugin);
  inspect(portable, join(packages, "server/src/ifaces.json"));
  const stamp = JSON.parse(await readFile(join(portable, "connector.json"), "utf8"));
  const installed = JSON.parse(await readFile(join(joint, "connector.json"), "utf8"));
  if (stamp.build.commit !== installed.commit || stamp.build.tree !== installed.tree) throw Error("build_mismatch");
  pg = await penguin({ joint, portable, source, root });
  pg.closed.then(finish);
  const session = await localSession(root, pg);
  const { createQQTransport } = await load(joint, "penguin/library/messaging/dist/qq-api.js");
  const transport = createQQTransport();
  board = await switchboard({ pg, transport, appId: account.appId, client: transport.createClient(account),
    update: state => post({ type: "state", state }) });
  ui = spawn(resolve(electron), [desktop, "--user-data-dir=" + join(root, "ui"), "--lang=zh-CN"], {
    windowsHide: false, stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...safeEnv(), ...Object.fromEntries(["LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOMEDRIVE",
      "HOMEPATH", "PROGRAMFILES", "ProgramFiles(x86)"].filter(k => process.env[k]).map(k => [k, process.env[k]])) },
    cwd: root,
  });
  ui.once("disconnect", finish);
  ui.once("exit", finish);
  ui.once("error", finish);
  ui.on("message", m => {
    if (m.cmd === "init") return post({ type: "init", origin: pg.origin, cookie: pg.cookie, session, state: board.snapshot() });
    if (m.cmd === "mounted") { log("window_ready"); return }
    if (m.cmd === "local") return post({ type: "open", session });
    if (m.cmd === "quit") return finish();
    if (!Object.hasOwn(places, m.name)) return;
    if (m.cmd === "open") {
      const roomSession = board.session(m.name);
      if (roomSession && board.snapshot().rooms.find(r => r.name === m.name)?.state !== "blocked") {
        post({ type: "open", session: roomSession });
        board.act("viewed", m.name);
      }
      return;
    }
    if (["begin", "cancelRole", "grant", "drop", "fresh"].includes(m.cmd)) {
      board.manage(m.cmd, m.name, m.ticket).then(command => {
        if (command) post({ type: "code", name: m.name, command });
      }).catch(() => post({ type: "notice", text: "权限状态已变化，请查看当前来源再操作。" }));
      return;
    }
    try {
      const command = board.act(m.cmd, m.name);
      if (command) post({ type: "code", name: m.name, command });
    } catch { post({ type: "notice", text: "状态已变化，请重新选择。" }) }
  });
  if (await liveServerLock(source)) throw Error("daily_server_active");
  connection = await transport.openGateway(account, {
    ...board.handlers,
    onReady() { log("gateway_ready"); board.handlers.onReady() },
    onError() { log("gateway_interrupted"); board.handlers.onError() },
  });
  let conflict = false;
  timer = setInterval(async () => {
    if (conflict || !(await liveServerLock(source).catch(() => true))) return;
    conflict = true;
    connection.close();
    board.handlers.onError();
    log("daily_server_active");
    post({ type: "notice", text: "日用版已启动，这里已断开 QQ。关闭日用版后重新打开试用窗口。" });
  }, 3500);
  await ended;
}
try { await run() } catch (e) {
  log(/^[a-z0-9_]{2,46}$/.test(e.message) ? e.message : "launch_failed");
  process.exitCode = 1;
} finally {
  clearInterval(timer);
  connection?.close();
  if (ui?.connected) ui.disconnect();
  await board?.close();
  await pg?.close();
  await release?.();
  log("stopped");
}
