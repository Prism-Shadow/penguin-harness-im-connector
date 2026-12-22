/**
 * Self-contained Node ESM Extension Worker Bootstrap Script (C3).
 *
 * Runs inside ONE persistent Node child process per WorldLiveController:
 * - Pure NDJSON RPC over `process.stdin` / `process.stdout`
 * - Redirects `console.log`/`info`/`warn`/`error`/`debug` to RPC log events so stdout stays pure NDJSON
 * - Supports `ping`, `load` (with `?gen=` ESM cache busting), `unload`, `invoke`, and zero-side-effect `dryRun`
 * - Proxies `ctx.kv.*`, `ctx.readHistory`, `ctx.send`, `ctx.waitNextMessage`, `ctx.log`, and `ctx.fetch`
 * - Enforces `"restricted"` network isolation (`EXTENSION_RESTRICTED_NETWORK`)
 *
 * Leaf module: ZERO imports.
 */

export const EXTENSION_WORKER_SOURCE = `// Auto-generated World ExtensionHost persistent worker bootstrap (ESM, zero deps).
import { pathToFileURL } from "node:url";
import readline from "node:readline";

const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const HOOK_NAMES = [
  "onEvent",
  "onCommand",
  "onBeforeAgent",
  "onBeforeSend",
  "onAfterSend",
  "onSchedule",
];
const VALID_ACTIONS = new Set(["next", "modify", "reply", "handoff", "drop", "defer"]);

function sendMessage(msg) {
  try {
    rawStdoutWrite(JSON.stringify(msg) + "\\n");
  } catch {
    // ignore broken pipe on shutdown
  }
}

function formatArgs(args) {
  return args
    .map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
}

function emitLog(level, extName, message) {
  sendMessage({ type: "event", event: "log", data: { level, extName, message } });
}

// Redirect console methods so user extension logs NEVER corrupt the NDJSON stdout stream.
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...args) => {
    emitLog(level, undefined, formatArgs(args));
  };
}

process.on("uncaughtException", (err) => {
  emitLog("error", undefined, "uncaughtException: " + (err && err.stack ? err.stack : String(err)));
});
process.on("unhandledRejection", (reason) => {
  emitLog("error", undefined, "unhandledRejection: " + (reason && reason.stack ? reason.stack : String(reason)));
});

const loadedModules = new Map();
const pendingHostCalls = new Map();
let hostReqSeq = 0;

function callHost(method, params, callId) {
  return new Promise((resolve, reject) => {
    hostReqSeq += 1;
    const id = "h_" + hostReqSeq;
    pendingHostCalls.set(id, { resolve, reject });
    sendMessage({
      type: "host_req",
      id,
      ...(callId ? { callId } : {}),
      method,
      params,
    });
  });
}

function sanitizeCommands(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name) continue;
    const spec = {
      name,
      description: typeof item.description === "string" ? item.description : "",
    };
    if (Array.isArray(item.aliases)) {
      spec.aliases = item.aliases.filter((a) => typeof a === "string" && a.trim() !== "");
    }
    if (typeof item.usage === "string" && item.usage.trim() !== "") {
      spec.usage = item.usage.trim();
    }
    if (item.permission === "anyone" || item.permission === "trusted_owner" || item.permission === "private_only") {
      spec.permission = item.permission;
    }
    out.push(spec);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeSchedules(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id) continue;
    const spec = { id };
    if (typeof item.intervalMs === "number" && Number.isFinite(item.intervalMs) && item.intervalMs > 0) {
      spec.intervalMs = Math.floor(item.intervalMs);
    }
    if (typeof item.cron === "string" && item.cron.trim() !== "") {
      spec.cron = item.cron.trim();
    }
    if (typeof item.description === "string" && item.description.trim() !== "") {
      spec.description = item.description.trim();
    }
    out.push(spec);
  }
  return out.length > 0 ? out : undefined;
}

function extractManifest(fallbackName, ext) {
  const hooks = [];
  for (const h of HOOK_NAMES) {
    if (typeof ext[h] === "function") hooks.push(h);
  }
  const commands = sanitizeCommands(ext.commands);
  const hasCommandHandler =
    Array.isArray(ext.commands) && ext.commands.some((c) => c && typeof c.handler === "function");
  if (hasCommandHandler && !hooks.includes("onCommand")) {
    hooks.push("onCommand");
  }
  const schedules = sanitizeSchedules(ext.schedules);
  const name = typeof ext.name === "string" && ext.name.trim() ? ext.name.trim() : fallbackName;
  const title = typeof ext.title === "string" && ext.title.trim() ? ext.title.trim() : name;
  const version = typeof ext.version === "string" && ext.version.trim() ? ext.version.trim() : "1.0.0";
  const description = typeof ext.description === "string" ? ext.description : "";
  return {
    name,
    title,
    version,
    description,
    hooks,
    ...(commands ? { commands } : {}),
    ...(schedules ? { schedules } : {}),
  };
}

function normalizeDecision(raw, state) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && VALID_ACTIONS.has(raw.action)) {
    if (raw.action === "reply") {
      return {
        action: "reply",
        text: typeof raw.text === "string" ? raw.text : String(raw.text ?? ""),
        ...(typeof raw.markdown === "boolean" ? { markdown: raw.markdown } : {}),
        ...(typeof raw.replyToOrigin === "boolean" ? { replyToOrigin: raw.replyToOrigin } : {}),
        ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
      };
    }
    if (raw.action === "handoff") {
      return {
        action: "handoff",
        prompt: typeof raw.prompt === "string" ? raw.prompt : String(raw.prompt ?? ""),
        ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
      };
    }
    if (raw.action === "modify") {
      return {
        action: "modify",
        textOverride: typeof raw.textOverride === "string" ? raw.textOverride : String(raw.textOverride ?? ""),
        ...(typeof raw.markdown === "boolean" ? { markdown: raw.markdown } : {}),
        ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
      };
    }
    if (raw.action === "drop") {
      return {
        action: "drop",
        ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
      };
    }
    if (raw.action === "defer") {
      const delayMs =
        typeof raw.delayMs === "number" && Number.isFinite(raw.delayMs) && raw.delayMs > 0
          ? Math.floor(raw.delayMs)
          : 1000;
      return {
        action: "defer",
        delayMs,
        ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
      };
    }
    return { action: "next" };
  }
  if (state.handoffDecision) return state.handoffDecision;
  if (state.replyDecision) return state.replyDecision;
  return { action: "next" };
}

function buildContext(opts) {
  const { extName, scopeKey, mode, dryRun, callId, event, command, payload } = opts;
  const logs = [];
  const state = { replyDecision: null, handoffDecision: null };
  const ephemeralKv = new Map();
  const ephemeralDeleted = new Set();

  const kvKey = (k, s) => (s || scopeKey || "*") + "::" + String(k);

  const kv = {
    async get(key, kvScope) {
      const targetScope = kvScope || scopeKey || "*";
      const k = String(key);
      const composite = kvKey(k, targetScope);
      if (dryRun) {
        if (ephemeralDeleted.has(composite)) return undefined;
        if (ephemeralKv.has(composite)) return ephemeralKv.get(composite);
      }
      return await callHost("kv.get", { extName, scopeKey: targetScope, key: k }, callId);
    },
    async set(key, value, kvScope) {
      const targetScope = kvScope || scopeKey || "*";
      const k = String(key);
      const composite = kvKey(k, targetScope);
      if (dryRun) {
        ephemeralDeleted.delete(composite);
        ephemeralKv.set(composite, value);
        return { extName, scopeKey: targetScope, key: k, value, updatedAt: new Date().toISOString() };
      }
      return await callHost("kv.set", { extName, scopeKey: targetScope, key: k, value }, callId);
    },
    async del(key, kvScope) {
      const targetScope = kvScope || scopeKey || "*";
      const k = String(key);
      const composite = kvKey(k, targetScope);
      if (dryRun) {
        const existed = ephemeralKv.delete(composite);
        ephemeralDeleted.add(composite);
        return existed;
      }
      return await callHost("kv.del", { extName, scopeKey: targetScope, key: k }, callId);
    },
    async list(prefix, kvScope) {
      const targetScope = kvScope || scopeKey || "*";
      const pfx = prefix != null ? String(prefix) : undefined;
      const live = (await callHost("kv.list", { extName, scopeKey: targetScope, prefix: pfx }, callId)) || [];
      if (!dryRun) return live;
      const byKey = new Map();
      for (const entry of live) {
        const composite = kvKey(entry.key, entry.scopeKey || targetScope);
        if (!ephemeralDeleted.has(composite)) byKey.set(entry.key, entry);
      }
      const prefixKey = targetScope + "::";
      for (const [composite, value] of ephemeralKv.entries()) {
        if (!composite.startsWith(prefixKey)) continue;
        const k = composite.slice(prefixKey.length);
        if (pfx && !k.startsWith(pfx)) continue;
        byKey.set(k, { extName, scopeKey: targetScope, key: k, value, updatedAt: new Date().toISOString() });
      }
      return [...byKey.values()];
    },
  };

  const restrictedFetch = async () => {
    throw new Error("EXTENSION_RESTRICTED_NETWORK: 当前扩展处于受限模式，已禁止外网请求");
  };

  const ctx = {
    extName,
    scopeKey,
    mode,
    dryRun,
    ...(event ? { event } : {}),
    ...(command ? { command } : {}),
    kv,
    reply(text, replyOpts) {
      const decision = {
        action: "reply",
        text: typeof text === "string" ? text : String(text ?? ""),
        ...(replyOpts && typeof replyOpts.markdown === "boolean" ? { markdown: replyOpts.markdown } : {}),
        ...(replyOpts && typeof replyOpts.replyToOrigin === "boolean" ? { replyToOrigin: replyOpts.replyToOrigin } : {}),
        ...(replyOpts && typeof replyOpts.reason === "string" && replyOpts.reason ? { reason: replyOpts.reason } : {}),
      };
      state.replyDecision = decision;
      return decision;
    },
    handoffToAgent(prompt, handoffOpts) {
      const decision = {
        action: "handoff",
        prompt: typeof prompt === "string" ? prompt : String(prompt ?? ""),
        ...(handoffOpts && typeof handoffOpts.reason === "string" && handoffOpts.reason ? { reason: handoffOpts.reason } : {}),
      };
      state.handoffDecision = decision;
      return decision;
    },
    async send(targetScopeKey, text, sendOpts) {
      const target = targetScopeKey || scopeKey;
      const body = typeof text === "string" ? text : String(text ?? "");
      if (dryRun) {
        logs.push("[dryRun:send] " + target + ": " + body);
        return { ok: true, dryRun: true, scopeKey: target, text: body };
      }
      return await callHost("send", { extName, scopeKey: target, text: body, opts: sendOpts }, callId);
    },
    async readHistory(targetScopeKey, histOpts) {
      const target = targetScopeKey || scopeKey;
      return await callHost("readHistory", { extName, scopeKey: target, opts: histOpts }, callId);
    },
    async waitNextMessage(waitOpts) {
      if (dryRun) {
        logs.push("[dryRun:waitNextMessage] skipped");
        return null;
      }
      const targetScope = (waitOpts && waitOpts.scopeKey) || scopeKey;
      const senderId =
        (waitOpts && waitOpts.senderId) ||
        (event && event.senderId) ||
        (payload && payload.senderId) ||
        undefined;
      const timeoutMs = waitOpts && typeof waitOpts.timeoutMs === "number" ? waitOpts.timeoutMs : undefined;
      return await callHost("waitNextMessage", { extName, scopeKey: targetScope, senderId, timeoutMs }, callId);
    },
    fetch: mode === "restricted" ? restrictedFetch : (...args) => globalThis.fetch(...args),
    log(...args) {
      const line = formatArgs(args);
      logs.push(line);
      emitLog("info", extName, line);
    },
  };

  return { ctx, logs, state };
}

async function runExtensionHook(params, dryRun) {
  const { callId, name, hook, payload, mode = "standard", scopeKey = "*" } = params;
  const entry = loadedModules.get(name);
  if (!entry) {
    throw new Error('Extension "' + name + '" is not loaded in worker');
  }
  const { ext } = entry;
  const eventObj = hook === "onCommand" ? (payload && payload.event ? payload.event : undefined) : payload;
  const commandObj = hook === "onCommand" ? (payload && payload.command ? payload.command : payload) : undefined;
  const effectiveScope =
    scopeKey ||
    (eventObj && eventObj.scopeKey) ||
    (payload && payload.scopeKey) ||
    "*";

  const { ctx, logs, state } = buildContext({
    extName: name,
    scopeKey: effectiveScope,
    mode,
    dryRun,
    callId,
    event: eventObj,
    command: commandObj,
    payload,
  });

  let rawResult;
  if (hook === "onCommand") {
    const cmdArg = {
      ...(commandObj || {}),
      ...(eventObj
        ? {
            event: eventObj,
            scopeKey: eventObj.scopeKey,
            platform: eventObj.platform,
            chatKind: eventObj.chatKind,
            chatId: eventObj.chatId,
            senderId: eventObj.senderId,
            senderLabel: eventObj.senderLabel,
            text: eventObj.text,
          }
        : {}),
    };
    if (typeof ext.onCommand === "function") {
      rawResult = await ext.onCommand(cmdArg, ctx, eventObj);
    } else if (Array.isArray(ext.commands)) {
      const verb = commandObj && commandObj.name ? String(commandObj.name).toLowerCase() : "";
      const matched = ext.commands.find((c) => {
        if (!c || typeof c.handler !== "function") return false;
        const primary = String(c.name || "").replace(/^\\/+/, "").toLowerCase();
        if (primary === verb) return true;
        return Array.isArray(c.aliases) && c.aliases.some((a) => String(a).replace(/^\\/+/, "").toLowerCase() === verb);
      });
      if (matched) {
        rawResult = await matched.handler(cmdArg, ctx, eventObj);
      }
    }
  } else if (typeof ext[hook] === "function") {
    rawResult = await ext[hook](payload, ctx);
  }

  const decision = normalizeDecision(rawResult, state);
  return {
    decision,
    logs,
    ...(decision.action === "reply" ? { repliedText: decision.text } : {}),
    ...(decision.action === "handoff" ? { handoffPrompt: decision.prompt } : {}),
  };
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    if (method === "ping") {
      sendMessage({
        type: "res",
        id,
        ok: true,
        result: { pong: true, pid: process.pid, loaded: [...loadedModules.keys()] },
      });
      return;
    }
    if (method === "load") {
      const { name, filePath, gen = Date.now() } = params;
      if (!name || !filePath) throw new Error("load requires name and filePath");
      const url = pathToFileURL(filePath).href + "?gen=" + encodeURIComponent(String(gen));
      const mod = await import(url);
      const ext = mod && mod.default && typeof mod.default === "object" ? mod.default : null;
      if (!ext) {
        throw new Error('Extension "' + name + '" must export a default object');
      }
      const manifest = extractManifest(name, ext);
      loadedModules.set(name, { ext, manifest, filePath, gen });
      sendMessage({ type: "res", id, ok: true, result: { manifest, pid: process.pid } });
      return;
    }
    if (method === "unload") {
      const { name } = params;
      loadedModules.delete(name);
      sendMessage({ type: "res", id, ok: true, result: { unloaded: true } });
      return;
    }
    if (method === "invoke") {
      const result = await runExtensionHook({ ...params, callId: id }, false);
      sendMessage({ type: "res", id, ok: true, result });
      return;
    }
    if (method === "dryRun") {
      const result = await runExtensionHook({ ...params, callId: id }, true);
      sendMessage({ type: "res", id, ok: true, result });
      return;
    }
    throw new Error("Unknown RPC method: " + String(method));
  } catch (err) {
    sendMessage({
      type: "res",
      id,
      ok: false,
      error: {
        message: err && err.message ? String(err.message) : String(err),
        ...(err && err.code ? { code: String(err.code) } : {}),
      },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "req") {
    void handleRequest(msg);
  } else if (msg.type === "host_res") {
    const pending = pendingHostCalls.get(msg.id);
    if (!pending) return;
    pendingHostCalls.delete(msg.id);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error((msg.error && msg.error.message) || "Host RPC failed"));
  }
});

rl.on("close", () => {
  process.exit(0);
});

sendMessage({ type: "event", event: "ready", data: { pid: process.pid } });
`;
