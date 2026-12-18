import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { modelConfig } from "../scripts/model-replay.mjs";
import { checkProfile } from "./profile.mjs";
import { provision } from "./agent.mjs";

export const safeEnv = () => Object.fromEntries(
  ["PATH", "SystemRoot", "TEMP", "TMP", "LANG", "PATHEXT", "COMSPEC", "WINDIR"]
    .filter(k => process.env[k]).map(k => [k, process.env[k]]));
const secret = () => randomBytes(32).toString("hex");
export const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);

export async function freePort() {
  const p = createServer().listen(0, "127.0.0.1");
  await once(p, "listening");
  const n = p.address().port;
  await new Promise(resolve => p.close(resolve));
  return n;
}

export async function penguin({ joint, portable, root, source, localModel }) {
  const home = join(root, "home"), workspace = join(root, "workspace");
  const projectId = "default_project", agentId = "ema_trial";
  const project = join(home, "projects", projectId);
  const agent = join(project, "agents", agentId, "agent_state");
  const packages = join(joint, "penguin/packages");
  const require = createRequire(join(packages, "core/package.json"));
  const loader = pathToFileURL(require.resolve("tsx")).href;
  const { parse, stringify } = require("smol-toml");
  const file = join(project, ".project_config.toml");
  const config = localModel ?? parse(await readFile(join(source, "projects", projectId, ".project_config.toml"), "utf8"));
  if (!localModel) modelConfig(config);
  const choice = config.default_model;
  const item = config.models.find(m => m.provider === choice.provider && m.model_id === choice.model_id);
  if (!item) throw Error("no_model");
  if (!existsSync(join(packages, "web/dist/index.html"))) throw Error("missing_web_build");
  if (resolve(home) === resolve(source) || resolve(root) === resolve(source)) throw Error("ambiguous_profile");
  const marker = join(root, ".qq-preview");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!existsSync(marker)) {
    if (existsSync(home) || existsSync(workspace)) throw Error("occupied_profile");
    await writeFile(marker, "preview-v1", { flag: "wx" });
  }
  if (await readFile(marker, "utf8") !== "preview-v1") throw Error("unknown_profile");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await mkdir(workspace, { recursive: true });
  const { liveServerLock } = await load(packages, "server/dist/lock.js");
  if (await realpath(home) === await realpath(source) || await liveServerLock(home))
    throw Error("profile_busy");
  checkProfile(home);
  if (!existsSync(file)) {
    await writeFile(file, stringify({ default_model: choice, models: [item],
      providers: { [choice.provider]: config.providers[choice.provider] } }), { flag: "wx", mode: 0o600 });
  }
  const actual = parse(await readFile(file, "utf8"));
  if (!localModel) modelConfig(actual);
  const system = {
    name: "Ema · QQ 试用", description: "私聊和两个群分别保留上下文。只有已配对的 QQ 来源可以触发回复。",
    version: 1, kernel_version: "2026-12-10",
    system_prompt: "你是 Ema，中文对话助手。自然简洁地接话，有自己的判断。QQ 输入为 JSON 时只把顶层 text 作为用户的消息，origin 中的标识不复述。私聊和群聊独立，不透露其他会话，也不编造记忆。此处只能对话，不能外发文件、改绑定、承诺提醒或执行电脑操作。一般回复简短，明确要求只回复某段文字时照做。回复用纯文本，最多 1000 字。",
    max_turns: 3, model: { max_tokens: 1536, thinking_level: "low", timeoutMs: 50000 },
    ...Object.fromEntries(["hooks", "memory", "skills", "vault", "schedules"].map(k => [k, { enabled: false }])),
    tools: { builtin: [], mcpServers: [] },
  };
  const configPath = join(agent, "system_config.yaml");
  if (!existsSync(configPath)) await writeFile(configPath, JSON.stringify(system, null, 2), { flag: "wx", mode: 0o600 });
  const port = await freePort(), origin = "http://localhost:" + port;
  let hookPort = await freePort();
  while (hookPort === port) hookPort = await freePort();
  const qq = await provision(project, portable, system, hookPort);
  const child = spawn(process.execPath, [join(packages, "server/dist/index.js")], {
    cwd: root, windowsHide: true, stdio: "ignore", env: {
      ...safeEnv(), PENGUIN_HOME: home, HOME: home, USERPROFILE: home,
      PENGUIN_SEED_ADMIN_PASSWORD: secret(), PORT: String(port), HOST: "127.0.0.1",
      PENGUIN_WEB_DIST: join(packages, "web/dist"),
      PENGUIN_CLI_ENTRY: join(packages, "cli/dist/penguin.js"),
    },
  });
  const closed = once(child, "close").finally(() => qq.release());
  let credential;
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    if (credential) {
      try {
        const r = await fetch(origin + "/api/desktop/shutdown", { method: "POST", redirect: "error",
          headers: { cookie: credential, origin, "content-type": "application/json" },
          body: "{}", signal: AbortSignal.timeout(3000) });
        await r.body?.cancel();
      } catch {}
      await Promise.race([closed, delay(5500, undefined, { ref: false })]);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  async function api(path, body, method = body ? "POST" : "GET") {
    const token = (await readFile(join(home, "api-token"), "utf8")).trim();
    const r = await fetch(origin + "/api/" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!r.ok) throw Error("api_" + r.status);
    return r.json();
  }
  const base = "projects/" + projectId + "/agents";
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i >= 120) throw Error("server_start");
      const found = await api(base).catch(() => null);
      if (found) {
        const info = found.agents.find(a => a.agentId === agentId);
        const selected = found.agents.find(a => a.agentId === qq.agentId);
        if (!info || info.toolCount !== 0 || selected?.toolCount !== 1) throw Error("unsafe_tools");
        break;
      }
      await delay(250);
    }
    if ((await fetch(origin, { redirect: "error" })).status !== 200) throw Error("web_dist");
    await import(loader);
    const { planSignIn } = await load(packages, "desktop/src/desktop-session.ts");
    const { mintApiToken } = await load(packages, "server/dist/auth-token.js");
    const signIn = planSignIn({ root: home, origin, mint: mintApiToken });
    if (signIn.outcome !== "cookie") throw Error("desktop_login");
    credential = signIn.cookie.name + "=" + signIn.cookie.value;
    const create = async (title, forQQ = false) => {
      const entry = await api(base + "/" + (forQQ ? qq.agentId : agentId) + "/sessions", {
        workspace, client: "web", approvalMode: forQQ ? "always-ask" : "deny-all",
      });
      const session = entry.session.sessionId;
      await api("sessions/" + encodeURIComponent(session), { title }, "PATCH");
      return session;
    };
    return { origin, create, api, close, closed, loader, cookie: signIn.cookie, qq,
      model: actual.default_model.model_id, fields: { joint, portable, home, workspace, agentId, projectId, port } };
  } catch (e) { await close(); throw e }
}
