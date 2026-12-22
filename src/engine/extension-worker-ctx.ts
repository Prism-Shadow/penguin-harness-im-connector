/**
 * World Extension Worker — Decision Normalizer & Flat `ctx` Builder (C13).
 *
 * Exposes flat zero-jargon `ctx` primitives:
 * `reply`, `send`, `history`, `scopes`, `action`, `session`, `config`, `files`,
 * `ask`, `kv` (including atomic `kv.incr`), `waitNextMessage`, `fetch`, `log`.
 * Supports shared ephemeral `dryRunState` across multi-step `dryRunBatch` runs
 * and deterministic `mockSessionText` for dry-run LLM simulation.
 *
 * Leaf module: ZERO imports. Combined by `extension-worker-source.ts`.
 */

export const EXTENSION_WORKER_CTX_PART = `function buildReplyDecision(textOrOpts, replyOpts) {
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
    ...(typeof opts.updateOrigin === "boolean" ? { updateOrigin: opts.updateOrigin } : {}),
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

function extractJsonFromText(raw) {
  if (typeof raw !== "string") return { ok: false, error: "invalid_json_output" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "invalid_json_output" };
  const candidates = [];
  const fenceRe = /\\x60\\x60\\x60(?:json)?\\s*([\\s\\S]*?)\\x60\\x60\\x60/gi;
  let m = fenceRe.exec(trimmed);
  while (m) {
    if (m[1] && m[1].trim()) candidates.push(m[1].trim());
    m = fenceRe.exec(trimmed);
  }
  candidates.push(trimmed);
  const slices = [];
  const objStart = trimmed.indexOf("{");
  const objEnd = trimmed.lastIndexOf("}");
  if (objStart >= 0 && objEnd > objStart) slices.push({ pos: objStart, text: trimmed.slice(objStart, objEnd + 1) });
  const arrStart = trimmed.indexOf("[");
  const arrEnd = trimmed.lastIndexOf("]");
  if (arrStart >= 0 && arrEnd > arrStart) slices.push({ pos: arrStart, text: trimmed.slice(arrStart, arrEnd + 1) });
  slices.sort((a, b) => a.pos - b.pos);
  for (const s of slices) candidates.push(s.text);
  for (const cand of candidates) {
    try {
      return { ok: true, data: JSON.parse(cand) };
    } catch {}
  }
  return { ok: false, error: "invalid_json_output" };
}

function createDryRunState() {
  return {
    ephemeralKv: new Map(),
    ephemeralDeleted: new Set(),
    ephemeralFiles: new Map(),
  };
}

function buildContext(opts) {
  const { extName, scopeKey, mode, dryRun, callId, event, command, payload, dryRunState, mockSessionText } = opts;
  const logs = [];
  const state = { replyDecision: null, handoffDecision: null };
  const ds = dryRunState || createDryRunState();
  const { ephemeralKv, ephemeralDeleted, ephemeralFiles } = ds;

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
    async incr(key, delta = 1, kvScope) {
      const targetScope = kvScope || scopeKey || "*";
      const k = String(key);
      const safeDelta = typeof delta === "number" && Number.isFinite(delta) ? delta : 1;
      const composite = kvKey(k, targetScope);
      if (dryRun) {
        let cur;
        if (ephemeralDeleted.has(composite)) cur = undefined;
        else if (ephemeralKv.has(composite)) cur = ephemeralKv.get(composite);
        else cur = await callHost("kv.get", { extName, scopeKey: targetScope, key: k }, callId);
        const base = typeof cur === "number" && Number.isFinite(cur) ? cur : 0;
        const next = base + safeDelta;
        ephemeralDeleted.delete(composite);
        ephemeralKv.set(composite, next);
        return { extName, scopeKey: targetScope, key: k, value: next, updatedAt: new Date().toISOString() };
      }
      return await callHost("kv.incr", { extName, scopeKey: targetScope, key: k, delta: safeDelta }, callId);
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
      const wantJson = normalized.json === true;
      const originMessageId =
        (typeof normalized.messageId === "string" && normalized.messageId) ||
        (event && (event.targetMessageId || event.eventId)) ||
        (payload && (payload.targetMessageId || payload.eventId)) ||
        undefined;
      if (dryRun) {
        if (mockSessionText !== undefined) {
          logs.push("[dryRun:session.run:mock] " + prompt.slice(0, 120));
          const text = String(mockSessionText);
          if (wantJson) {
            const parsed = extractJsonFromText(text);
            if (!parsed.ok) return { ok: false, dryRun: true, text, error: parsed.error };
            return { ok: true, dryRun: true, text, data: parsed.data };
          }
          return { ok: true, dryRun: true, text };
        }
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
            ...(wantJson ? { json: true } : {}),
            dryRun: true,
          },
          callId,
        ).catch(() => null);
        if (res && res.ok) return res;
        if (wantJson) return { ok: true, dryRun: true, text: "{}", data: {} };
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
          ...(wantJson ? { json: true } : {}),
          ...(originMessageId ? { messageId: String(originMessageId) } : {}),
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
    async template(relPath) {
      return await callHost("templateRead", { extName, relPath: String(relPath ?? "") }, callId);
    },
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
    async scopes(filter) {
      const f = filter && typeof filter === "object" ? filter : undefined;
      return await callHost("scopes.list", { extName, ...(f ? { filter: f } : {}) }, callId);
    },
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
    async downloadAttachment(att) {
      const attObj = att && typeof att === "object" ? att : {};
      if (dryRun) {
        const mockAtt =
          (event && event.rawMeta && event.rawMeta.__mockAttachment) ||
          (payload && payload.rawMeta && payload.rawMeta.__mockAttachment) ||
          null;
        const localPath =
          (typeof attObj.localPath === "string" && attObj.localPath) ||
          (mockAtt && typeof mockAtt.localPath === "string" && mockAtt.localPath) ||
          "/tmp/dryrun-attachment.bin";
        const fileName =
          (typeof attObj.fileName === "string" && attObj.fileName) ||
          (mockAtt && typeof mockAtt.fileName === "string" && mockAtt.fileName) ||
          "dryrun-attachment.bin";
        const mimeType =
          (typeof attObj.mimeType === "string" && attObj.mimeType) ||
          (mockAtt && typeof mockAtt.mimeType === "string" && mockAtt.mimeType) ||
          "application/octet-stream";
        const size =
          typeof attObj.sizeBytes === "number" && Number.isFinite(attObj.sizeBytes)
            ? attObj.sizeBytes
            : typeof attObj.size === "number" && Number.isFinite(attObj.size)
              ? attObj.size
              : mockAtt && typeof mockAtt.content === "string"
                ? Buffer.byteLength(mockAtt.content, "utf8")
                : 0;
        logs.push("[dryRun:downloadAttachment] " + fileName);
        return { ok: true, dryRun: true, localPath, fileName, mimeType, size };
      }
      return await callHost("downloadAttachment", { extName, scopeKey, attachment: attObj }, callId);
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
`;
