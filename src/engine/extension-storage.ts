/**
 * World Extension Disk Safety, Syntax Validation, Cron Matcher, Dry-Run Builder
 * & 3-Strike Auto-Rollback Helpers (C3).
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./hook-filters.js`, `./filter-source.js`, `./command-registry.js`,
 * `./extension-host.js`, and `./runtime-bridge.js`.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldState } from "../storage/index.js";
import type {
  WorldChatKind,
  WorldEvent,
  WorldExtensionDecision,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionHookName,
  WorldExtensionMode,
  WorldExtensionPackageKind,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionSource,
  WorldExtensionRuntimeLogEntry,
  WorldHistoryAttachment,
  WorldPlatform,
} from "../shared/vocabulary.js";
import { sanitizeFilterChildEnv } from "./hook-filters.js";
import { atomicWriteScriptFile, sha256Text } from "./filter-source.js";
import type { WorldCommandRegistry } from "./command-registry.js";
import type { ExtensionCircuitBreaker, ExtensionInvokeResult } from "./extension-host.js";
import type { WorldExtensionHostLike } from "./extension-restricted-host.js";
import { WorldControllerError, type ActivityRecordInput } from "./runtime-bridge.js";

export const WORLD_EXTENSIONS_DIRNAME = "world-extensions";
export const MAX_EXTENSION_SOURCE_BYTES = 256 * 1024;
export const MAX_RUNTIME_LOGS_PER_EXT = 50;
const VALID_EXT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Sorts extensions by manifest `priority` ascending (default 100), tie-breaking by createdAt & name. */
export function sortExtensionsByPriority(
  exts: readonly WorldExtensionRecord[],
): WorldExtensionRecord[] {
  return [...exts].sort((a, b) => {
    const pa =
      typeof a.manifest.priority === "number" && Number.isFinite(a.manifest.priority)
        ? a.manifest.priority
        : 100;
    const pb =
      typeof b.manifest.priority === "number" && Number.isFinite(b.manifest.priority)
        ? b.manifest.priority
        : 100;
    if (pa !== pb) return pa - pb;
    return a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name);
  });
}

/** Appends a runtime invocation log entry into a per-extension bounded ring buffer (newest first). */
export function appendExtensionRuntimeLog(
  store: Map<string, WorldExtensionRuntimeLogEntry[]>,
  entry: WorldExtensionRuntimeLogEntry,
): void {
  const key = entry.extName.trim();
  const list = store.get(key) ?? [];
  list.unshift(entry);
  if (list.length > MAX_RUNTIME_LOGS_PER_EXT) list.length = MAX_RUNTIME_LOGS_PER_EXT;
  store.set(key, list);
}

/**
 * Enforces strict safe path confinement inside `<extensionsDir>/<safeName>.mjs`.
 * Rejects `..`, path separators, null bytes, absolute path escapes, and non-`.mjs` names.
 */
export function resolveSafeExtensionPath(
  extensionsDir: string,
  rawName: string,
): { safeName: string; filePath: string } {
  const trimmed = typeof rawName === "string" ? rawName.trim() : "";
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed)
  ) {
    throw new WorldControllerError(
      400,
      "invalid_extension_name",
      `非法的扩展名称「${trimmed}」：禁止包含路径分隔符、.. 或绝对路径。`,
    );
  }
  if (trimmed.includes(".") && !trimmed.endsWith(".mjs")) {
    throw new WorldControllerError(
      400,
      "invalid_extension_format",
      `扩展文件仅支持 .mjs 格式（收到「${trimmed}」）。`,
    );
  }
  const baseName = trimmed.endsWith(".mjs") ? trimmed.slice(0, -4) : trimmed;
  if (!VALID_EXT_NAME_RE.test(baseName)) {
    throw new WorldControllerError(
      400,
      "invalid_extension_name",
      `扩展名称「${baseName}」格式非法，仅允许字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头。`,
    );
  }
  const dir = path.resolve(extensionsDir);
  const filePath = path.resolve(dir, `${baseName}.mjs`);
  const rel = path.relative(dir, filePath);
  if (
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    path.dirname(filePath) !== dir ||
    path.extname(filePath) !== ".mjs"
  ) {
    throw new WorldControllerError(
      400,
      "extension_path_escape",
      "扩展路径超出 world-extensions 受控目录范围，已拒绝访问。",
    );
  }
  return { safeName: baseName, filePath };
}

/** Runs synchronous `node --check <tempPath>` with zero-secret env BEFORE writing to disk. */
export function validateExtensionSyntax(
  extensionsDir: string,
  sourceCode: string,
  label = "extension.mjs",
): void {
  if (typeof sourceCode !== "string" || !sourceCode.trim()) {
    throw new WorldControllerError(400, "invalid_extension_source", "扩展源码不能为空。");
  }
  if (Buffer.byteLength(sourceCode, "utf8") > MAX_EXTENSION_SOURCE_BYTES) {
    throw new WorldControllerError(
      400,
      "extension_source_too_large",
      `扩展源码体积超过 ${Math.floor(MAX_EXTENSION_SOURCE_BYTES / 1024)} KB 上限。`,
    );
  }
  const runtimeDir = path.join(extensionsDir, ".runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const tempPath = path.join(
    runtimeDir,
    `.syntax-check-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.mjs`,
  );
  try {
    fs.writeFileSync(tempPath, sourceCode, "utf8");
    const res = spawnSync(process.execPath, ["--check", tempPath], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      env: sanitizeFilterChildEnv(process.env),
    });
    if (res.error) {
      throw new WorldControllerError(
        400,
        "extension_syntax_error",
        `扩展语法校验进程启动失败：${res.error.message}`,
      );
    }
    if (res.status !== 0) {
      const rawErr = (res.stderr || res.stdout || `exit ${res.status ?? "null"}`).trim();
      const cleaned = rawErr.split(tempPath).join(label).slice(0, 600);
      throw new WorldControllerError(
        400,
        "extension_syntax_error",
        `扩展源码语法检查未通过，已拒绝写入：${cleaned}`,
      );
    }
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/** Builds a synthetic dry-run event + hook invocation payload for `dryRunExtension`. */
export function buildDryRunContext(
  ext: WorldExtensionRecord,
  input: WorldExtensionDryRunInput,
  commandRegistry: WorldCommandRegistry,
  nowMs: number,
): { scopeKey: string; hook: WorldExtensionHookName; payload: unknown } {
  const scopeKey =
    input.scopeKey?.trim() ||
    (ext.scopeKey !== "*" && !ext.scopeKey.includes("*")
      ? ext.scopeKey
      : "telegram/dryrun-bot/group/-1001");
  const platform: WorldPlatform = input.platform ?? "telegram";
  const chatKind: WorldChatKind = input.chatKind === "private" ? "private" : "group";
  const mergedRawMeta: Record<string, unknown> | undefined =
    input.rawMeta || input.buttonId || input.mockAttachment
      ? {
          ...(input.rawMeta ?? {}),
          ...(input.buttonId ? { buttonId: input.buttonId } : {}),
          ...(input.mockAttachment ? { __mockAttachment: input.mockAttachment } : {}),
        }
      : undefined;
  let dryRunAttachments: WorldHistoryAttachment[] | undefined;
  if (input.mockAttachment) {
    const mockMime = input.mockAttachment.mimeType?.trim() || "application/octet-stream";
    const mockName = input.mockAttachment.fileName?.trim() || "dryrun-attachment.bin";
    const mockKind: WorldHistoryAttachment["kind"] = mockMime.startsWith("image/")
      ? "image"
      : mockMime.startsWith("audio/")
        ? "voice"
        : "file";
    const mockSize =
      typeof input.mockAttachment.content === "string"
        ? Buffer.byteLength(input.mockAttachment.content, "utf8")
        : undefined;
    dryRunAttachments = [
      {
        kind: mockKind,
        label: mockName,
        fileName: mockName,
        mimeType: mockMime,
        ...(mockSize !== undefined ? { sizeBytes: mockSize } : {}),
        ...(input.mockAttachment.localPath ? { localPath: input.mockAttachment.localPath } : {}),
        mediaId: "dryrun_mock_att_1",
      },
    ];
  }
  const event: WorldEvent = {
    kind: input.kind ?? (input.buttonId ? "interaction" : input.scheduleId ? "schedule" : "message"),
    subType: input.subType ?? (input.buttonId ? "button" : "text"),
    eventId: input.eventId?.trim() || `dryrun_${nowMs}`,
    platform,
    botId: scopeKey.split("/")[1] || "dryrun-bot",
    scopeKey,
    chatId: scopeKey.split("/")[3] || "chat-dryrun",
    chatKind,
    senderId: input.senderId?.trim() || "u-dryrun",
    senderLabel: input.senderLabel?.trim() || "DryRunUser",
    senderTrustTier: input.senderTrustTier ?? "trusted_controller",
    mentioned: input.mentioned ?? false,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(dryRunAttachments ? { attachments: dryRunAttachments } : {}),
    ...(input.targetMessageId ? { targetMessageId: input.targetMessageId } : {}),
    ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
    ...(mergedRawMeta ? { rawMeta: mergedRawMeta } : {}),
    timestamp: new Date(nowMs).toISOString(),
  };

  if (input.outboundText !== undefined) {
    return {
      scopeKey,
      hook: "onBeforeSend",
      payload: {
        scopeKey: event.scopeKey,
        platform: event.platform,
        sessionId: "sess-dryrun",
        bindingName: "dryrun-binding",
        source: "inbound_reply",
        text: input.outboundText,
        markdown: true,
        origin: { scopeKey: event.scopeKey, chatId: event.chatId },
      },
    };
  }
  if (input.scheduleId) {
    return {
      scopeKey,
      hook: "onSchedule",
      payload: {
        id: input.scheduleId,
        scheduleId: input.scheduleId,
        scopeKey: event.scopeKey,
        triggeredAt: event.timestamp,
      },
    };
  }
  if (input.text) {
    const resolved = commandRegistry.resolveCommand(input.text, event.scopeKey);
    if (resolved?.kind === "extension" && resolved.spec.extensionName === ext.name) {
      return { scopeKey, hook: "onCommand", payload: { command: resolved.call, event } };
    }
  }
  if (ext.manifest.hooks.includes("onEvent")) {
    return { scopeKey, hook: "onEvent", payload: event };
  }
  if (ext.manifest.hooks.includes("onCommand") && input.text) {
    const verb = input.text.replace(/^\/+/, "").split(/\s+/)[0] ?? "";
    return {
      scopeKey,
      hook: "onCommand",
      payload: { command: { name: verb, rawVerb: input.text, rawArgs: "", args: [] }, event },
    };
  }
  return { scopeKey, hook: ext.manifest.hooks[0] ?? "onEvent", payload: event };
}

/**
 * Records a runtime failure for `ext` and executes 3-strike circuit breaker auto-rollback
 * to the last healthy revision (or auto-disables if none exists).
 */
export async function handleExtensionCircuitBreakerFailure(args: {
  worldState: WorldState;
  host: WorldExtensionHostLike;
  circuitBreaker: ExtensionCircuitBreaker;
  syncRegistries: () => void;
  recordActivity?: (input: ActivityRecordInput) => void;
  log: (line: string) => void;
  ext: WorldExtensionRecord;
  hook: WorldExtensionHookName;
  errMsg: string;
}): Promise<void> {
  const { worldState, host, circuitBreaker, syncRegistries, recordActivity, log, ext, hook, errMsg } = args;
  const trip = circuitBreaker.recordFailure(ext.name);
  if (!trip.tripped) {
    worldState.patchExtension(ext.name, {
      consecutiveFailures: trip.count,
      lastError: errMsg.slice(0, 500),
    });
    recordActivity?.({
      kind: "extension",
      status: "warning",
      ...(ext.scopeKey !== "*" ? { scopeKey: ext.scopeKey } : {}),
      summary: `扩展「${ext.title}」执行 ${hook} 失败（${trip.count}/${trip.threshold}）`,
      detail: errMsg.slice(0, 300),
    });
    return;
  }

  const latestExt = worldState.findExtension(ext.name) ?? ext;
  const trippedRev = latestExt.activeRevision;
  worldState.markExtensionRevisionStatus(ext.name, trippedRev, "tripped");
  const healthy = worldState.findLastHealthyExtensionRevision(ext.name, trippedRev);

  if (healthy) {
    try {
      atomicWriteScriptFile(latestExt.filePath, healthy.sourceCode);
      const reloaded = await host.loadExtension(ext.name, latestExt.filePath);
      worldState.markExtensionRevisionStatus(ext.name, healthy.revision, "active");
      worldState.patchExtension(ext.name, {
        activeRevision: healthy.revision,
        consecutiveFailures: 0,
        status: "active",
        manifest: reloaded.manifest,
        lastError: `tripped rev #${trippedRev}: ${errMsg.slice(0, 300)}`,
      });
      syncRegistries();
      recordActivity?.({
        kind: "extension",
        status: "warning",
        ...(latestExt.scopeKey !== "*" ? { scopeKey: latestExt.scopeKey } : {}),
        summary: `扩展「${latestExt.title}」连续异常 ${trip.count} 次触发熔断，已自动回滚至健康版本 rev #${healthy.revision}`,
        detail: errMsg.slice(0, 300),
      });
      return;
    } catch (rbErr) {
      log(
        `[world:ext] auto-rollback reload failed for ${ext.name}: ${
          rbErr instanceof Error ? rbErr.message : String(rbErr)
        }`,
      );
    }
  }

  await host.unloadExtension(ext.name);
  worldState.patchExtension(ext.name, {
    enabled: false,
    status: "tripped",
    consecutiveFailures: trip.count,
    lastError: errMsg.slice(0, 500),
  });
  syncRegistries();
  recordActivity?.({
    kind: "extension",
    status: "warning",
    ...(latestExt.scopeKey !== "*" ? { scopeKey: latestExt.scopeKey } : {}),
    summary: `扩展「${latestExt.title}」连续异常 ${trip.count} 次触发熔断，已自动停用（暂无可回滚健康版本）`,
    detail: errMsg.slice(0, 300),
  });
}

/** Executes an approved `extension_write` local approval request safely via `saveSource`. */
export async function applyExtensionWriteApproval(
  approval: { id: string; payload: Record<string, unknown> },
  saveSource: (input: {
    name: string;
    sourceCode: string;
    scopeKey?: string;
    title?: string;
    description?: string;
    mode?: "standard" | "restricted";
    enabled?: boolean;
    note?: string;
    source?: "ai";
  }) => Promise<{ extension: WorldExtensionRecord; revision: { revision: number } }>,
): Promise<{ applied: boolean; kind: "extension_write"; summary: string }> {
  const name = typeof approval.payload.name === "string" ? approval.payload.name.trim() : "";
  const sourceCode = typeof approval.payload.sourceCode === "string" ? approval.payload.sourceCode : "";
  if (!name || !sourceCode.trim()) {
    return { applied: false, kind: "extension_write", summary: "审批载荷缺少有效的扩展名称或源码内容，未写入扩展。" };
  }
  try {
    const saved = await saveSource({
      name,
      sourceCode,
      ...(typeof approval.payload.scopeKey === "string" ? { scopeKey: approval.payload.scopeKey } : {}),
      ...(typeof approval.payload.title === "string" ? { title: approval.payload.title } : {}),
      ...(typeof approval.payload.description === "string" ? { description: approval.payload.description } : {}),
      ...(approval.payload.mode === "restricted" || approval.payload.mode === "standard"
        ? { mode: approval.payload.mode }
        : {}),
      ...(typeof approval.payload.enabled === "boolean" ? { enabled: approval.payload.enabled } : {}),
      note:
        typeof approval.payload.note === "string" && approval.payload.note.trim()
          ? approval.payload.note.trim()
          : `approval:${approval.id}`,
      source: "ai",
    });
    return {
      applied: true,
      kind: "extension_write",
      summary: `已批准并热加载扩展「${saved.extension.title}」（${saved.extension.name} rev #${saved.revision.revision}）。`,
    };
  } catch (err) {
    return {
      applied: false,
      kind: "extension_write",
      summary: `扩展写入失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Commits a loaded extension + revision snapshot to SQLite and syncs runtime registries. */
export async function commitLoadedExtensionRecord(args: {
  worldState: WorldState;
  host: WorldExtensionHostLike;
  circuitBreaker: ExtensionCircuitBreaker;
  syncRegistries: () => void;
  safeName: string;
  filePath: string;
  sourceCode: string;
  manifest: WorldExtensionRecord["manifest"];
  packageKind: WorldExtensionPackageKind;
  existing: WorldExtensionRecord | null;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  source?: WorldExtensionRevisionSource;
}): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
  const { safeName, filePath, sourceCode, manifest, packageKind, existing } = args;
  const enabled = args.enabled ?? existing?.enabled ?? true;
  const mode: WorldExtensionMode = args.mode ?? existing?.mode ?? "standard";
  const scopeKey = (args.scopeKey ?? existing?.scopeKey ?? "*").trim() || "*";
  const title = (args.title?.trim() || manifest.title || existing?.title || safeName).trim();
  const description =
    args.description !== undefined ? args.description : manifest.description || existing?.description || "";
  const revision = args.worldState.recordExtensionRevision({
    extName: safeName,
    contentSha256: sha256Text(sourceCode),
    sourceCode,
    note: args.note?.trim() || (existing ? "update" : "create"),
    source: args.source ?? "local",
    status: "active",
  });
  const extension = args.worldState.upsertExtension({
    name: safeName,
    title,
    description,
    filePath,
    scopeKey,
    enabled,
    mode,
    status: enabled ? "active" : "disabled",
    consecutiveFailures: 0,
    activeRevision: revision.revision,
    manifest: { ...manifest, packageKind },
    packageKind,
    lastError: null,
  });
  args.circuitBreaker.reset(safeName);
  if (!enabled) await args.host.unloadExtension(safeName);
  args.syncRegistries();
  return { extension, revision };
}

/** Syntax-checks, atomically writes, hot-loads, and commits a single-file `.mjs` extension. */
export async function executeSaveExtensionSource(args: {
  worldState: WorldState;
  host: WorldExtensionHostLike;
  circuitBreaker: ExtensionCircuitBreaker;
  extensionsDir: string;
  syncRegistries: () => void;
  recordActivity?: (input: ActivityRecordInput) => void;
  input: {
    name: string;
    sourceCode: string;
    scopeKey?: string;
    title?: string;
    description?: string;
    mode?: WorldExtensionMode;
    enabled?: boolean;
    note?: string;
    source?: WorldExtensionRevisionSource;
  };
}): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
  const { input } = args;
  const { safeName, filePath } = resolveSafeExtensionPath(args.extensionsDir, input.name);
  validateExtensionSyntax(args.extensionsDir, input.sourceCode, `${safeName}.mjs`);

  const existing = args.worldState.findExtension(safeName);
  const prevDiskContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteScriptFile(filePath, input.sourceCode);

  let loadedManifest: WorldExtensionRecord["manifest"];
  try {
    loadedManifest = (await args.host.loadExtension(safeName, filePath)).manifest;
  } catch (err) {
    try {
      if (prevDiskContent !== null) atomicWriteScriptFile(filePath, prevDiskContent);
      else if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // best-effort disk restore
    }
    throw new WorldControllerError(
      400,
      "extension_load_failed",
      `扩展「${safeName}」加载校验失败，已放弃保存：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const saved = await commitLoadedExtensionRecord({
    worldState: args.worldState,
    host: args.host,
    circuitBreaker: args.circuitBreaker,
    syncRegistries: args.syncRegistries,
    safeName,
    filePath,
    sourceCode: input.sourceCode,
    manifest: loadedManifest,
    packageKind: "single_file",
    existing,
    ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
  });

  args.recordActivity?.({
    kind: "extension",
    status: "ok",
    ...(saved.extension.scopeKey !== "*" ? { scopeKey: saved.extension.scopeKey } : {}),
    summary: `已保存并热加载扩展「${saved.extension.title}」（${safeName} rev #${saved.revision.revision}）`,
    detail: `hooks=${loadedManifest.hooks.join(",") || "none"}; commands=${(loadedManifest.commands ?? []).map((c) => "/" + c.name).join(",") || "none"}`,
  });
  return saved;
}

/** Reloads an extension from disk, records a new revision if changed, and syncs registries. */
export async function executeReloadExtension(args: {
  worldState: WorldState;
  host: WorldExtensionHostLike;
  circuitBreaker: ExtensionCircuitBreaker;
  extensionsDir: string;
  extension: WorldExtensionRecord;
  sourceCode: string;
  sha256: string;
  syncRegistries: () => void;
}): Promise<WorldExtensionRecord> {
  const { worldState, host, circuitBreaker, extensionsDir, extension, sourceCode, sha256, syncRegistries } = args;
  const isDir = extension.packageKind === "directory" && Boolean(extension.packageDir);
  const filePath = isDir ? extension.filePath : resolveSafeExtensionPath(extensionsDir, extension.name).filePath;
  validateExtensionSyntax(extensionsDir, sourceCode, path.basename(filePath));
  if (isDir) await host.restartWorker();
  const loaded = await host.loadExtension(extension.name, filePath);

  const activeRev = worldState.getActiveExtensionRevision(extension.name);
  let revNum = extension.activeRevision;
  if (!activeRev || activeRev.contentSha256 !== sha256) {
    revNum = worldState.recordExtensionRevision({
      extName: extension.name,
      contentSha256: sha256,
      sourceCode,
      note: "reload",
      source: "local",
      status: "active",
    }).revision;
  }

  const updated = worldState.patchExtension(extension.name, {
    filePath,
    title: loaded.manifest.title || extension.title,
    description: loaded.manifest.description || extension.description,
    activeRevision: revNum,
    status: extension.enabled ? "active" : "disabled",
    consecutiveFailures: 0,
    manifest: loaded.manifest,
    packageKind: isDir ? "directory" : "single_file",
    lastError: null,
  })!;
  circuitBreaker.reset(extension.name);
  if (!updated.enabled) await host.unloadExtension(extension.name);
  syncRegistries();
  return updated;
}

/** Rolls an extension back to a recorded healthy revision, reloads it, and syncs registries. */
export async function executeRollbackExtension(args: {
  worldState: WorldState;
  host: WorldExtensionHostLike;
  circuitBreaker: ExtensionCircuitBreaker;
  extensionsDir: string;
  ext: WorldExtensionRecord;
  revisionNumber: number;
  syncRegistries: () => void;
  recordActivity?: (input: ActivityRecordInput) => void;
}): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
  const { worldState, host, circuitBreaker, extensionsDir, ext, revisionNumber, syncRegistries, recordActivity } = args;
  const targetRev = worldState.getExtensionRevision(ext.name, revisionNumber);
  if (!targetRev) {
    throw new WorldControllerError(404, "extension_revision_not_found", `未找到扩展「${ext.name}」的历史版本 rev #${revisionNumber}。`);
  }
  const filePath =
    ext.packageKind === "directory" && ext.filePath
      ? ext.filePath
      : resolveSafeExtensionPath(extensionsDir, ext.name).filePath;
  validateExtensionSyntax(extensionsDir, targetRev.sourceCode, path.basename(filePath));
  atomicWriteScriptFile(filePath, targetRev.sourceCode);
  if (ext.packageKind === "directory") await host.restartWorker();
  const loaded = await host.loadExtension(ext.name, filePath);

  const marked = worldState.markExtensionRevisionStatus(ext.name, targetRev.revision, "active") ?? targetRev;
  const updated = worldState.patchExtension(ext.name, {
    filePath,
    activeRevision: marked.revision,
    status: ext.enabled ? "active" : "disabled",
    consecutiveFailures: 0,
    manifest: loaded.manifest,
    lastError: null,
  })!;
  circuitBreaker.reset(ext.name);
  if (!updated.enabled) await host.unloadExtension(ext.name);
  syncRegistries();

  recordActivity?.({
    kind: "extension",
    status: "ok",
    ...(updated.scopeKey !== "*" ? { scopeKey: updated.scopeKey } : {}),
    summary: `已将扩展「${updated.title}」回滚至版本 rev #${marked.revision}`,
  });
  return { extension: updated, revision: marked };
}

/** Runs an extension in zero-side-effect dry-run sandbox mode (single-step or stateful multi-step batch). */
export async function executeDryRunExtension(args: {
  host: WorldExtensionHostLike;
  commandRegistry: WorldCommandRegistry;
  nowMs: number;
  ext: WorldExtensionRecord;
  input: WorldExtensionDryRunInput;
}): Promise<WorldExtensionDryRunResult> {
  const { host, commandRegistry, nowMs, ext, input } = args;
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    const built = input.steps.map((step, idx) => {
      const mergedStep: WorldExtensionDryRunInput = {
        ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.chatKind ? { chatKind: input.chatKind } : {}),
        ...(input.senderId ? { senderId: input.senderId } : {}),
        ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
        ...(input.senderTrustTier ? { senderTrustTier: input.senderTrustTier } : {}),
        ...(input.mockSessionText !== undefined ? { mockSessionText: input.mockSessionText } : {}),
        ...(input.mockAttachment ? { mockAttachment: input.mockAttachment } : {}),
        ...step,
      };
      const ctx = buildDryRunContext(ext, mergedStep, commandRegistry, nowMs + idx);
      return {
        hook: ctx.hook,
        payload: ctx.payload,
        scopeKey: ctx.scopeKey,
        ...(mergedStep.mockSessionText !== undefined ? { mockSessionText: mergedStep.mockSessionText } : {}),
      };
    });
    const lastHook = built[built.length - 1]?.hook ?? "onEvent";
    try {
      const batch = await host.dryRunBatch({
        name: ext.name,
        mode: ext.mode,
        steps: built,
        filePath: ext.filePath,
      });
      const last = batch.steps[batch.steps.length - 1];
      const failed = batch.steps.find((s) => Boolean(s.error));
      const allLogs = batch.steps.flatMap((s) => s.logs);
      return {
        ok: !failed,
        extName: ext.name,
        hook: last?.hook ?? lastHook,
        decision: last?.decision ?? { action: "next" },
        durationMs: batch.durationMs,
        logs: allLogs,
        ...(last?.repliedText !== undefined ? { repliedText: last.repliedText } : {}),
        ...(last?.handoffPrompt !== undefined ? { handoffPrompt: last.handoffPrompt } : {}),
        ...(failed?.error ? { error: failed.error } : {}),
        steps: batch.steps,
        sideEffects: false,
      };
    } catch (err) {
      return {
        ok: false,
        extName: ext.name,
        hook: lastHook,
        decision: { action: "next" },
        durationMs: 0,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
        steps: [],
        sideEffects: false,
      };
    }
  }

  const { scopeKey, hook, payload } = buildDryRunContext(ext, input, commandRegistry, nowMs);
  try {
    const res = await host.dryRun({
      name: ext.name,
      hook,
      payload,
      mode: ext.mode,
      scopeKey,
      filePath: ext.filePath,
      ...(input.mockSessionText !== undefined ? { mockSessionText: input.mockSessionText } : {}),
    });
    return {
      ok: true,
      extName: ext.name,
      hook,
      decision: res.decision,
      durationMs: res.durationMs,
      logs: res.logs,
      ...(res.repliedText !== undefined ? { repliedText: res.repliedText } : {}),
      ...(res.handoffPrompt !== undefined ? { handoffPrompt: res.handoffPrompt } : {}),
      sideEffects: false,
    };
  } catch (err) {
    return {
      ok: false,
      extName: ext.name,
      hook,
      decision: { action: "next" },
      durationMs: 0,
      logs: [],
      error: err instanceof Error ? err.message : String(err),
      sideEffects: false,
    };
  }
}

/** Executes Stage 4 `onBeforeSend` hooks in strict fail-closed mode. */
export async function runBeforeSendStage(args: {
  candidates: readonly WorldExtensionRecord[];
  payload: { scopeKey: string; platform: WorldPlatform; sessionId: string; text: string; markdown: boolean; [k: string]: unknown };
  invoke: (ext: WorldExtensionRecord, hook: WorldExtensionHookName, scopeKey: string, payload: unknown) => Promise<ExtensionInvokeResult>;
  recordActivity?: (input: ActivityRecordInput) => void;
}): Promise<WorldExtensionDecision> {
  const { candidates, payload, invoke, recordActivity } = args;
  if (candidates.length === 0) return { action: "next" };
  let currentText = payload.text;
  let currentMarkdown = payload.markdown;
  let modified = false;
  let lastReason: string | undefined;

  for (const ext of candidates) {
    try {
      const res = await invoke(ext, "onBeforeSend", payload.scopeKey, { ...payload, text: currentText, markdown: currentMarkdown });
      if (res.decision.action === "drop") {
        return { action: "drop", reason: res.decision.reason ?? `extension_before_send_drop:${ext.name}` };
      }
      if (res.decision.action === "modify") {
        currentText = res.decision.textOverride;
        if (res.decision.markdown !== undefined) currentMarkdown = res.decision.markdown;
        modified = true;
        if (res.decision.reason) lastReason = res.decision.reason;
      }
    } catch (err) {
      recordActivity?.({
        kind: "extension",
        status: "warning",
        platform: payload.platform,
        scopeKey: payload.scopeKey,
        sessionId: payload.sessionId,
        summary: `扩展「${ext.title}」onBeforeSend 执行异常，已按 fail-closed 严格拦截外发`,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return { action: "drop", reason: `extension_before_send_error:${ext.name}` };
    }
  }
  if (modified) {
    return { action: "modify", textOverride: currentText, markdown: currentMarkdown, ...(lastReason ? { reason: lastReason } : {}) };
  }
  return { action: "next" };
}

/** Executes ordered `onEvent` / `onBeforeAgent` extension hooks with priority ordering, observer mode, and chained `modify` support. */
export async function runOrderedEventStage(args: {
  hook: "onEvent" | "onBeforeAgent";
  candidates: readonly WorldExtensionRecord[];
  baseEvent: WorldEvent;
  invoke: (ext: WorldExtensionRecord, hook: WorldExtensionHookName, scopeKey: string, payload: unknown) => Promise<ExtensionInvokeResult>;
  log: (line: string) => void;
}): Promise<{ handled: boolean; decision: WorldExtensionDecision; extName?: string }> {
  const { hook, candidates, baseEvent, invoke, log } = args;
  if (candidates.length === 0) return { handled: false, decision: { action: "next" } };
  const ordered = sortExtensionsByPriority(candidates);
  let currentEvent = baseEvent;
  let modified = false;
  let lastExtName: string | undefined;
  let lastReason: string | undefined;

  for (const ext of ordered) {
    try {
      const res = await invoke(ext, hook, currentEvent.scopeKey, currentEvent);
      if (ext.manifest.observe === true) {
        if (res.decision.action !== "next") {
          log(`[world:ext] observe-mode ${ext.name} returned ${res.decision.action} on ${hook}; continuing pipeline`);
        }
        continue;
      }
      if (res.decision.action === "modify") {
        currentEvent = { ...currentEvent, text: res.decision.textOverride };
        modified = true;
        lastExtName = ext.name;
        if (res.decision.reason) lastReason = res.decision.reason;
        continue;
      }
      if (res.decision.action !== "next") {
        return { handled: true, decision: res.decision, extName: ext.name };
      }
    } catch (err) {
      log(`[world:ext] ${hook} failed for ${ext.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (modified) {
    return {
      handled: true,
      decision: { action: "modify", textOverride: currentEvent.text ?? "", ...(lastReason ? { reason: lastReason } : {}) },
      ...(lastExtName ? { extName: lastExtName } : {}),
    };
  }
  return { handled: false, decision: { action: "next" } };
}
