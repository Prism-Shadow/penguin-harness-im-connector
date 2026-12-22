/**
 * Self-contained Node ESM Extension Worker Bootstrap Script (C3 + C8).
 *
 * Runs inside ONE persistent Node child process per WorldLiveController:
 * - Pure NDJSON RPC over `process.stdin` / `process.stdout`
 * - Redirects `console.log`/`info`/`warn`/`error`/`debug` to RPC log events so stdout stays pure NDJSON
 * - Supports Level 1 single-file `.mjs` AND Level 2 directory packages (`manifest.json` + `index.mjs` + `lib/*`)
 * - Supports BOTH default manifest object export AND `setup(api)` (`api.on`, `api.command`, `api.schedule`)
 * - Exposes flat zero-jargon `ctx` (`reply`, `send`, `history`, `action`, `session`, `config`, `files`, `ask`, `kv`, `waitNextMessage`, `fetch`, `log`)
 *   with 100% backwards compatibility (`readHistory`, `handoffToAgent`)
 * - Enforces `"restricted"` isolation for network (`fetch`) and platform actions (`action`)
 *
 * Leaf module: ZERO imports.
 */

export const EXTENSION_WORKER_SOURCE = `// Auto-generated World ExtensionHost persistent worker bootstrap (ESM, zero deps).
import fs from "node:fs";
import path from "node:path";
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
const HOOK_ALIAS_MAP = {
  event: "onEvent",
  onEvent: "onEvent",
  command: "onCommand",
  onCommand: "onCommand",
  beforeAgent: "onBeforeAgent",
  onBeforeAgent: "onBeforeAgent",
  beforeSend: "onBeforeSend",
  onBeforeSend: "onBeforeSend",
  afterSend: "onAfterSend",
  onAfterSend: "onAfterSend",
  schedule: "onSchedule",
  onSchedule: "onSchedule",
};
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
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
    const name = item.name.trim().replace(/^\\/+/, "");
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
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
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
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

function sanitizeSingleConfigField(key, field, validTypes) {
  const rawOpts = Array.isArray(field.options)
    ? field.options
    : Array.isArray(field.enum)
      ? field.enum
      : undefined;
  const options = rawOpts
    ? rawOpts.filter((o) => o !== null && o !== undefined).map((o) => String(o))
    : undefined;
  const rawType = typeof field.type === "string" ? field.type.trim().toLowerCase() : "";
  let type = "string";
  if (options && options.length > 0) type = "select";
  else if (validTypes.has(rawType)) type = rawType;
  else if (rawType === "integer") type = "number";
  else if (rawType === "array") type = "string_list";
  const label =
    typeof field.label === "string" && field.label.trim()
      ? field.label.trim()
      : typeof field.title === "string" && field.title.trim()
        ? field.title.trim()
        : key;
  const entry = { key, label, type };
  if (typeof field.description === "string" && field.description.trim()) entry.description = field.description.trim();
  if (field.default !== undefined) entry.default = field.default;
  if (options && options.length > 0) entry.options = options;
  const minVal = typeof field.min === "number" ? field.min : field.minimum;
  const maxVal = typeof field.max === "number" ? field.max : field.maximum;
  if (typeof minVal === "number" && Number.isFinite(minVal)) entry.min = minVal;
  if (typeof maxVal === "number" && Number.isFinite(maxVal)) entry.max = maxVal;
  return entry;
}

function sanitizeConfigSchema(raw) {
  const validTypes = new Set(["string", "number", "boolean", "select", "string_list"]);
  const out = [];
  if (Array.isArray(raw)) {
    for (const field of raw) {
      if (!field || typeof field !== "object" || typeof field.key !== "string" || !field.key.trim()) continue;
      out.push(sanitizeSingleConfigField(field.key.trim(), field, validTypes));
    }
    return out.length > 0 ? out : undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const props = raw.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  for (const [k, v] of Object.entries(props)) {
    const key = String(k || "").trim();
    if (!key || !v || typeof v !== "object" || Array.isArray(v)) continue;
    out.push(sanitizeSingleConfigField(key, v, validTypes));
  }
  return out.length > 0 ? out : undefined;
}

function readSiblingManifestJson(filePath) {
  try {
    const manifestPath = path.join(path.dirname(filePath), "manifest.json");
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function resolveLoadedExtension(fallbackName, filePath, mod) {
  const diskManifest = readSiblingManifestJson(filePath);
  const rawDefault = mod && mod.default !== undefined ? mod.default : null;
  const baseObj = rawDefault && typeof rawDefault === "object" && !Array.isArray(rawDefault) ? rawDefault : {};
  const setupFn =
    typeof rawDefault === "function"
      ? rawDefault
      : typeof mod.setup === "function"
        ? mod.setup
        : typeof baseObj.setup === "function"
          ? baseObj.setup
          : null;

  if (!setupFn && (!rawDefault || typeof rawDefault !== "object")) {
    throw new Error('Extension "' + fallbackName + '" must export a default object or setup(api) function');
  }

  const setupHooks = {};
  const setupCommands = [];
  const setupSchedules = [];
  const scheduleHandlers = new Map();

  if (setupFn) {
    const api = {
      on(eventName, fn) {
        const hookName = HOOK_ALIAS_MAP[String(eventName || "")];
        if (!hookName || typeof fn !== "function") return;
        if (!setupHooks[hookName]) setupHooks[hookName] = [];
        setupHooks[hookName].push(fn);
      },
      command(specOrName, handler) {
        const spec =
          typeof specOrName === "string"
            ? { name: specOrName, description: "" }
            : specOrName && typeof specOrName === "object"
              ? { ...specOrName }
              : null;
        if (!spec || typeof spec.name !== "string" || !spec.name.trim()) return;
        const fn = typeof handler === "function" ? handler : typeof spec.handler === "function" ? spec.handler : null;
        setupCommands.push({ ...spec, ...(fn ? { handler: fn } : {}) });
      },
      schedule(specOrId, handler) {
        const spec =
          typeof specOrId === "string"
            ? { id: specOrId }
            : specOrId && typeof specOrId === "object"
              ? { ...specOrId }
              : null;
        if (!spec || typeof spec.id !== "string" || !spec.id.trim()) return;
        const fn = typeof handler === "function" ? handler : typeof spec.handler === "function" ? spec.handler : null;
        setupSchedules.push(spec);
        if (fn) scheduleHandlers.set(spec.id.trim(), fn);
      },
    };
    await setupFn(api);
  }

  const mergedCommandsRaw = [
    ...(Array.isArray(baseObj.commands) ? baseObj.commands : []),
    ...setupCommands,
    ...(Array.isArray(diskManifest && diskManifest.commands) ? diskManifest.commands : []),
  ];
  const mergedSchedulesRaw = [
    ...(Array.isArray(baseObj.schedules) ? baseObj.schedules : []),
    ...setupSchedules,
    ...(Array.isArray(diskManifest && diskManifest.schedules) ? diskManifest.schedules : []),
  ];

  const hooksSet = new Set();
  for (const h of HOOK_NAMES) {
    if (typeof baseObj[h] === "function") hooksSet.add(h);
    if (Array.isArray(setupHooks[h]) && setupHooks[h].length > 0) hooksSet.add(h);
  }
  if (mergedCommandsRaw.some((c) => c && typeof c.handler === "function")) {
    hooksSet.add("onCommand");
  }
  if (scheduleHandlers.size > 0) {
    hooksSet.add("onSchedule");
  }

  const pickStr = (a, b, fb) =>
    typeof a === "string" && a.trim() ? a.trim() : typeof b === "string" && b.trim() ? b.trim() : fb;
  const commands = sanitizeCommands(mergedCommandsRaw);
  const schedules = sanitizeSchedules(mergedSchedulesRaw);
  const configSchema = sanitizeConfigSchema(
    (diskManifest && diskManifest.configSchema) || baseObj.configSchema,
  );
  const name = pickStr(diskManifest && diskManifest.name, baseObj.name, fallbackName);
  const title = pickStr(diskManifest && diskManifest.title, baseObj.title, name);
  const version = pickStr(diskManifest && diskManifest.version, baseObj.version, "1.0.0");
  const description =
    typeof (diskManifest && diskManifest.description) === "string"
      ? diskManifest.description
      : typeof baseObj.description === "string"
        ? baseObj.description
        : "";
  const entryField =
    typeof (diskManifest && diskManifest.entry) === "string" && diskManifest.entry.trim()
      ? diskManifest.entry.trim()
      : undefined;

  const manifest = {
    name,
    title,
    version,
    description,
    hooks: HOOK_NAMES.filter((h) => hooksSet.has(h)),
    ...(commands ? { commands } : {}),
    ...(schedules ? { schedules } : {}),
    ...(entryField ? { entry: entryField } : {}),
    packageKind: diskManifest ? "directory" : "single_file",
    ...(configSchema ? { configSchema } : {}),
  };

  return {
    ext: baseObj,
    setupHooks,
    commandEntries: mergedCommandsRaw.filter((c) => c && typeof c.handler === "function"),
    scheduleHandlers,
    manifest,
  };
}

function buildReplyDecision(textOrOpts, replyOpts) {
  const isObj = textOrOpts !== null && typeof textOrOpts === "object" && !Array.isArray(textOrOpts);
  const opts = isObj ? textOrOpts : (replyOpts || {});
  const text = isObj
    ? typeof textOrOpts.text === "string"
      ? textOrOpts.text
      : String(textOrOpts.text ?? "")
    : typeof textOrOpts === "string"
      ? textOrOpts
      : String(textOrOpts ?? "");
  return {
    action: "reply",
    text,
    ...(typeof opts.markdown === "boolean" ? { markdown: opts.markdown } : {}),
    ...(typeof opts.replyToOrigin === "boolean" ? { replyToOrigin: opts.replyToOrigin } : {}),
    ...(typeof opts.reason === "string" && opts.reason ? { reason: opts.reason } : {}),
    ...(Array.isArray(opts.files) && opts.files.length > 0 ? { files: opts.files } : {}),
    ...(Array.isArray(opts.buttons) && opts.buttons.length > 0 ? { buttons: opts.buttons } : {}),
  };
}

function normalizeDecision(raw, state) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && VALID_ACTIONS.has(raw.action)) {
    if (raw.action === "reply") return buildReplyDecision(raw);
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

function encodeDataFileUrl(extName, relPath) {
  const norm = String(relPath || "").replace(/\\\\/g, "/").replace(/^\\/+/, "");
  const encoded = norm.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return "/api/world/extensions/" + encodeURIComponent(extName) + "/files/" + encoded;
}

function buildContext(opts) {
  const { extName, scopeKey, mode, dryRun, callId, event, command, payload } = opts;
  const logs = [];
  const state = { replyDecision: null, handoffDecision: null };
  const ephemeralKv = new Map();
  const ephemeralDeleted = new Set();
  const ephemeralFiles = new Map();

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

  const config = {
    async get(key) {
      return await callHost(
        "configGet",
        { extName, scopeKey, ...(key !== undefined ? { key: String(key) } : {}) },
        callId,
      );
    },
  };

  const files = {
    async read(relPath) {
      const rel = String(relPath || "").replace(/\\\\/g, "/");
      if (dryRun && ephemeralFiles.has(rel)) {
        return ephemeralFiles.get(rel).data;
      }
      return await callHost("filesRead", { extName, relPath: String(relPath ?? "") }, callId);
    },
    async write(relPath, data) {
      const strData = typeof data === "string" ? data : String(data ?? "");
      if (dryRun) {
        const checked = await callHost(
          "filesWrite",
          { extName, relPath: String(relPath ?? ""), data: strData, dryRun: true },
          callId,
        );
        const normRel = (checked && checked.relPath) || String(relPath || "").replace(/\\\\/g, "/");
        const meta = {
          relPath: normRel,
          size: Buffer.byteLength(strData, "utf8"),
          mimeType: (checked && checked.mimeType) || "text/plain; charset=utf-8",
          url: (checked && checked.url) || encodeDataFileUrl(extName, normRel),
          updatedAt: new Date().toISOString(),
        };
        ephemeralFiles.set(normRel, { data: strData, meta });
        logs.push("[dryRun:files.write] " + normRel);
        return meta;
      }
      return await callHost(
        "filesWrite",
        { extName, relPath: String(relPath ?? ""), data: strData, dryRun: false },
        callId,
      );
    },
    async list(prefix) {
      const pfx = prefix != null ? String(prefix) : undefined;
      const live = (await callHost("filesList", { extName, ...(pfx ? { prefix: pfx } : {}) }, callId)) || [];
      if (!dryRun || ephemeralFiles.size === 0) return live;
      const byPath = new Map();
      for (const item of live) byPath.set(item.relPath, item);
      for (const [rel, entry] of ephemeralFiles.entries()) {
        if (pfx && !rel.startsWith(pfx)) continue;
        byPath.set(rel, entry.meta);
      }
      return [...byPath.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
    },
    url(relPath) {
      return encodeDataFileUrl(extName, relPath);
    },
  };

  const handoffFn = (prompt, handoffOpts) => {
    const decision = {
      action: "handoff",
      prompt: typeof prompt === "string" ? prompt : String(prompt ?? ""),
      ...(handoffOpts && typeof handoffOpts.reason === "string" && handoffOpts.reason
        ? { reason: handoffOpts.reason }
        : {}),
    };
    state.handoffDecision = decision;
    return decision;
  };

  const session = {
    async run(runOpts) {
      const normalized =
        typeof runOpts === "string" ? { prompt: runOpts } : (runOpts && typeof runOpts === "object" ? runOpts : {});
      const prompt = typeof normalized.prompt === "string" ? normalized.prompt : String(normalized.prompt ?? "");
      if (dryRun) {
        logs.push("[dryRun:session.run] " + prompt.slice(0, 120));
        const res = await callHost(
          "sessionRun",
          {
            extName,
            scopeKey,
            prompt,
            ...(normalized.skill !== undefined ? { skill: normalized.skill } : {}),
            ...(normalized.isolate !== undefined ? { isolate: normalized.isolate } : {}),
            ...(normalized.timeoutMs !== undefined ? { timeoutMs: normalized.timeoutMs } : {}),
            dryRun: true,
          },
          callId,
        ).catch(() => null);
        if (res && res.ok) return res;
        return { ok: true, dryRun: true, text: "[dryRun:session.run] " + prompt.slice(0, 120) };
      }
      return await callHost(
        "sessionRun",
        {
          extName,
          scopeKey,
          prompt,
          ...(normalized.skill !== undefined ? { skill: normalized.skill } : {}),
          ...(normalized.isolate !== undefined ? { isolate: normalized.isolate } : {}),
          ...(normalized.timeoutMs !== undefined ? { timeoutMs: normalized.timeoutMs } : {}),
        },
        callId,
      );
    },
    handoff: handoffFn,
  };

  const historyFn = async (targetScopeOrOpts, histOpts) => {
    const isOptsOnly =
      targetScopeOrOpts !== null && typeof targetScopeOrOpts === "object" && !Array.isArray(targetScopeOrOpts);
    const target = isOptsOnly ? scopeKey : (targetScopeOrOpts || scopeKey);
    const mergedOpts = isOptsOnly ? targetScopeOrOpts : histOpts;
    return await callHost("readHistory", { extName, scopeKey: target, opts: mergedOpts }, callId);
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
    config,
    files,
    session,
    reply(textOrOpts, replyOpts) {
      const decision = buildReplyDecision(textOrOpts, replyOpts);
      state.replyDecision = decision;
      return decision;
    },
    handoffToAgent: handoffFn,
    async send(targetScopeKey, textOrOpts, sendOpts) {
      const target = targetScopeKey || scopeKey;
      const isObj = textOrOpts !== null && typeof textOrOpts === "object" && !Array.isArray(textOrOpts);
      const body = isObj
        ? typeof textOrOpts.text === "string"
          ? textOrOpts.text
          : String(textOrOpts.text ?? "")
        : typeof textOrOpts === "string"
          ? textOrOpts
          : String(textOrOpts ?? "");
      const mergedOpts = isObj ? textOrOpts : sendOpts;
      if (dryRun) {
        logs.push("[dryRun:send] " + target + ": " + body);
        return { ok: true, dryRun: true, scopeKey: target, text: body };
      }
      return await callHost("send", { extName, scopeKey: target, text: body, opts: mergedOpts }, callId);
    },
    history: historyFn,
    readHistory: historyFn,
    async action(targetScopeKey, actionName, actionArgs) {
      if (mode === "restricted") {
        throw new Error("EXTENSION_RESTRICTED_ACTION: 当前扩展处于受限模式，已禁止执行平台动作");
      }
      const target = targetScopeKey || scopeKey;
      if (dryRun) {
        logs.push("[dryRun:action] " + target + " " + String(actionName));
        return { ok: true, dryRun: true, scopeKey: target, action: String(actionName) };
      }
      return await callHost(
        "action",
        { extName, scopeKey: target, action: String(actionName ?? ""), args: actionArgs },
        callId,
      );
    },
    async ask(askOptsOrQuestion, rawOptions) {
      const isObj =
        askOptsOrQuestion !== null && typeof askOptsOrQuestion === "object" && !Array.isArray(askOptsOrQuestion);
      const targetScope = (isObj && askOptsOrQuestion.scopeKey) || scopeKey;
      const question = isObj ? String(askOptsOrQuestion.question ?? "") : String(askOptsOrQuestion ?? "");
      const options = isObj
        ? (Array.isArray(askOptsOrQuestion.options) ? askOptsOrQuestion.options : [])
        : (Array.isArray(rawOptions) ? rawOptions : []);
      if (dryRun) {
        logs.push("[dryRun:ask] " + targetScope + ": " + question);
        return { ok: true, dryRun: true, scopeKey: targetScope, question };
      }
      return await callHost("ask", { extName, scopeKey: targetScope, question, options }, callId);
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

async function runHookListeners(fns, initialPayload, ctx, state) {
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

async function runExtensionHook(params, dryRun) {
  const { callId, name, hook, payload, mode = "standard", scopeKey = "*" } = params;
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
