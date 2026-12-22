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
  WorldExtensionDryRunInput,
  WorldExtensionHookName,
  WorldExtensionRecord,
  WorldPlatform,
} from "../shared/vocabulary.js";
import { sanitizeFilterChildEnv } from "./hook-filters.js";
import { atomicWriteScriptFile } from "./filter-source.js";
import type { WorldCommandRegistry } from "./command-registry.js";
import type { ExtensionCircuitBreaker, WorldExtensionHost } from "./extension-host.js";
import { WorldControllerError, type ActivityRecordInput } from "./runtime-bridge.js";

export const WORLD_EXTENSIONS_DIRNAME = "world-extensions";
export const MAX_EXTENSION_SOURCE_BYTES = 256 * 1024;
const VALID_EXT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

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
  const event: WorldEvent = {
    kind: input.kind ?? (input.scheduleId ? "schedule" : "message"),
    subType: input.subType ?? "text",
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
    ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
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
  host: WorldExtensionHost;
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
