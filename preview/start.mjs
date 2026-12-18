import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve, join, dirname } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { penguin, load, safeEnv } from "./penguin.mjs";
import { switchboard } from "./switchboard.mjs";
import { places } from "./admission.mjs";
import { inspect } from "../scripts/doctor.mjs";

const [build, plugin, dir, electron, flag, data, ...extra] = process.argv.slice(2);
if (!(build && plugin && dir && electron && flag === "--allow-qq-and-model" && data && !extra.length))
  throw Error("explicit_qq_and_model_required");
const joint = resolve(build), source = resolve(data), root = resolve(dir);
const packages = join(joint, "penguin/packages");
const desktop = join(dirname(fileURLToPath(import.meta.url)), "desktop.cjs");
let pg, board, connection, ui, timer, finish;
const ended = new Promise(resolve => { finish = resolve });
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => finish());
function post(p) { if (ui?.connected) ui.send(p, () => {}) }
function log(code) { console.log(new Date().toISOString(), code) }
async function localSession() {
  const file = join(root, "local-session");
  const saved = (await readFile(file, "utf8").catch(() => "")).trim();
  if (/^[a-zA-Z0-9_-]{1,128}$/.test(saved)) {
    const row = (await pg.api("sessions/" + encodeURIComponent(saved)).catch(() => null))?.session;
    if (row && !row.archived && row.agentId === pg.fields.agentId &&
        row.projectId === pg.fields.projectId && row.approvalMode === "deny-all" &&
        resolve(row.workspace) === pg.fields.workspace && !row.messagingChannel) return saved;
  }
  const result = await pg.create("Ema · 本地试聊");
  await writeFile(file, result, { mode: 0o600 });
  return result;
}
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
  const portable = resolve(plugin);
  inspect(portable, join(packages, "server/src/ifaces.json"));
  const stamp = JSON.parse(await readFile(join(portable, "connector.json"), "utf8"));
  const installed = JSON.parse(await readFile(join(joint, "connector.json"), "utf8"));
  if (stamp.build.commit !== installed.commit || stamp.build.tree !== installed.tree) throw Error("build_mismatch");
  pg = await penguin({ joint, portable, source, root });
  pg.closed.then(finish);
  const session = await localSession();
  const { createQQTransport } = await load(joint, "penguin/library/messaging/dist/qq-api.js");
  const transport = createQQTransport();
  board = await switchboard({ pg, appId: account.appId, client: transport.createClient(account),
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
      if (roomSession) post({ type: "open", session: roomSession });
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
  log("stopped");
}
