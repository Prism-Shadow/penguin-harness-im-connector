/**
 * Self-contained Node ESM Extension Worker Bootstrap Script (C3 + C8 + C13).
 *
 * Assembles the persistent worker source from modular zero-dep leaf parts:
 * - `extension-worker-bootstrap.ts` (NDJSON RPC, console redirect, manifest sanitizers)
 * - `extension-worker-ctx.ts` (decision normalizer, flat `ctx`, shared `dryRunState`)
 * - Runtime hook dispatcher & `dryRunBatch` handler (this file)
 */

import { EXTENSION_WORKER_BOOTSTRAP_PART } from "./extension-worker-bootstrap.js";
import { EXTENSION_WORKER_CTX_PART } from "./extension-worker-ctx.js";

const EXTENSION_WORKER_RUNTIME_PART = `async function runHookListeners(fns, initialPayload, ctx, state) {
  let current = initialPayload;
  let lastRaw;
  for (const fn of fns) {
    lastRaw = await fn(current, ctx);
    const dec = normalizeDecision(lastRaw, state);
    if (dec.action === "modify" && current && typeof current === "object") {
      current = { ...current, text: dec.textOverride };
      continue;
    }
    if (dec.action !== "next") return dec;
  }
  return normalizeDecision(lastRaw, state);
}

async function runExtensionHook(params, dryRun, sharedDryRunState) {
  const { callId, name, hook, payload, mode = "standard", scopeKey = "*", mockSessionText } = params;
  const entry = loadedModules.get(name);
  if (!entry) {
    throw new Error('Extension "' + name + '" is not loaded in worker');
  }
  const { ext, setupHooks, commandEntries, scheduleHandlers } = entry;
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
    dryRunState: sharedDryRunState,
    mockSessionText,
  });

  let decision = { action: "next" };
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
    let rawResult;
    if (typeof ext.onCommand === "function") {
      rawResult = await ext.onCommand(cmdArg, ctx, eventObj);
    } else if (Array.isArray(setupHooks.onCommand) && setupHooks.onCommand.length > 0) {
      rawResult = await setupHooks.onCommand[0](cmdArg, ctx, eventObj);
    } else {
      const verb = commandObj && commandObj.name ? String(commandObj.name).toLowerCase() : "";
      const matched = commandEntries.find((c) => {
        const primary = String(c.name || "").replace(/^\\/+/, "").toLowerCase();
        if (primary === verb) return true;
        return Array.isArray(c.aliases) && c.aliases.some((a) => String(a).replace(/^\\/+/, "").toLowerCase() === verb);
      });
      if (matched) rawResult = await matched.handler(cmdArg, ctx, eventObj);
    }
    decision = normalizeDecision(rawResult, state);
  } else if (hook === "onSchedule") {
    const sid = payload && (payload.scheduleId || payload.id) ? String(payload.scheduleId || payload.id) : "";
    const specificFn = sid ? scheduleHandlers.get(sid) : undefined;
    const fns = [
      ...(specificFn ? [specificFn] : []),
      ...(typeof ext.onSchedule === "function" ? [ext.onSchedule] : []),
      ...(Array.isArray(setupHooks.onSchedule) ? setupHooks.onSchedule : []),
    ];
    decision = await runHookListeners(fns, payload, ctx, state);
  } else {
    const fns = [
      ...(typeof ext[hook] === "function" ? [ext[hook]] : []),
      ...(Array.isArray(setupHooks[hook]) ? setupHooks[hook] : []),
    ];
    decision = await runHookListeners(fns, payload, ctx, state);
  }

  return {
    decision,
    logs,
    ...(decision.action === "reply" ? { repliedText: decision.text } : {}),
    ...(decision.action === "handoff" ? { handoffPrompt: decision.prompt } : {}),
  };
}

async function runDryRunBatch(params) {
  const { callId, name, mode = "standard", steps = [] } = params;
  const sharedState = createDryRunState();
  const results = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    const stepHook = step.hook || "onEvent";
    const stepStart = Date.now();
    try {
      const res = await runExtensionHook(
        {
          callId,
          name,
          hook: stepHook,
          payload: step.payload,
          mode,
          scopeKey: step.scopeKey || "*",
          mockSessionText: step.mockSessionText,
        },
        true,
        sharedState,
      );
      results.push({
        index: i,
        hook: stepHook,
        decision: res.decision,
        durationMs: Math.max(0, Date.now() - stepStart),
        logs: res.logs,
        ...(res.repliedText !== undefined ? { repliedText: res.repliedText } : {}),
        ...(res.handoffPrompt !== undefined ? { handoffPrompt: res.handoffPrompt } : {}),
      });
    } catch (err) {
      results.push({
        index: i,
        hook: stepHook,
        decision: { action: "next" },
        durationMs: Math.max(0, Date.now() - stepStart),
        logs: [],
        error: err && err.message ? String(err.message) : String(err),
      });
      break;
    }
  }
  return { steps: results };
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
      const resolved = await resolveLoadedExtension(name, filePath, mod);
      loadedModules.set(name, { ...resolved, filePath, gen });
      sendMessage({ type: "res", id, ok: true, result: { manifest: resolved.manifest, pid: process.pid } });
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
    if (method === "dryRunBatch") {
      const result = await runDryRunBatch({ ...params, callId: id });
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

const EXTENSION_WORKER_RESTRICTED_LOCKDOWN_PART = `(function applyRestrictedWorkerLockdown() {
  if (process.env.WORLD_EXT_RESTRICTED_LOCKDOWN !== "1") return;
  try {
    delete process.env.WORLD_EXT_RESTRICTED_LOCKDOWN;
  } catch {
    // ignore if env property is non-configurable
  }
  function createLockedErrorApi(code, message) {
    return function restrictedApiBlocked() {
      const err = new Error(message);
      err.code = code;
      throw err;
    };
  }
  for (const apiName of ["fetch", "WebSocket", "EventSource"]) {
    const blockedFn = createLockedErrorApi(
      "ERR_RESTRICTED_NETWORK_DENIED",
      "受限模式已禁用网络访问（" + apiName + "）",
    );
    Object.defineProperty(globalThis, apiName, {
      value: blockedFn,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  }
  for (const nativeName of ["dlopen", "binding"]) {
    try {
      const blockedNative = createLockedErrorApi(
        "ERR_RESTRICTED_NATIVE_DENIED",
        "受限模式已禁用原生扩展接口（process." + nativeName + "）",
      );
      Object.defineProperty(process, nativeName, {
        value: blockedNative,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // best-effort when already non-configurable
    }
  }
})();
`;

export const EXTENSION_WORKER_SOURCE = [
  EXTENSION_WORKER_BOOTSTRAP_PART,
  EXTENSION_WORKER_RESTRICTED_LOCKDOWN_PART,
  EXTENSION_WORKER_CTX_PART,
  EXTENSION_WORKER_RUNTIME_PART,
].join("\n");
