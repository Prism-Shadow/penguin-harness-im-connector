/**
 * World Extension Worker — Bootstrap, RPC Transport & Manifest Resolution (C13).
 *
 * Leaf module: ZERO imports. Combined by `extension-worker-source.ts`.
 */

export const EXTENSION_WORKER_BOOTSTRAP_PART = `// Auto-generated World ExtensionHost persistent worker bootstrap (ESM, zero deps).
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
    if (typeof item.timezone === "string" && item.timezone.trim() !== "") {
      spec.timezone = item.timezone.trim();
    }
    if (typeof item.catchUpWindowMs === "number" && Number.isFinite(item.catchUpWindowMs) && item.catchUpWindowMs >= 0) {
      spec.catchUpWindowMs = Math.floor(item.catchUpWindowMs);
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
  const priority =
    diskManifest && typeof diskManifest.priority === "number" && Number.isFinite(diskManifest.priority)
      ? diskManifest.priority
      : typeof baseObj.priority === "number" && Number.isFinite(baseObj.priority)
        ? baseObj.priority
        : undefined;
  const observe =
    diskManifest && typeof diskManifest.observe === "boolean"
      ? diskManifest.observe
      : typeof baseObj.observe === "boolean"
        ? baseObj.observe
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
    ...(priority !== undefined ? { priority } : {}),
    ...(observe === true ? { observe: true } : {}),
  };

  return {
    ext: baseObj,
    setupHooks,
    commandEntries: mergedCommandsRaw.filter((c) => c && typeof c.handler === "function"),
    scheduleHandlers,
    manifest,
  };
}
`;
