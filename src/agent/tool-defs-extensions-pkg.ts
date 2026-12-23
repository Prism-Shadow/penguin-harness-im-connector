/**
 * Helper module for `world_extension` L5 tool:
 * - Dry-run input parsing & candidate single-file / multi-file package dry-run
 * - Level 2 package actions (`save_package`, `list_files`, `read_file`, `write_file`)
 * - Per-scope config actions (`get_config`, `set_config`)
 * - Extension runtime data-file inspection (`data_files`)
 *
 * Strict DAG rule: imports only `node:*`, `@prismshadow/penguin-core`,
 * L0 (`../shared/`), L4 (`../engine/`), and `./tool-guard.js`.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import type { WorldExtensionManager } from "../engine/extension-manager.js";
import {
  exportExtensionBundle,
  exportExtensionBundleZip,
  importExtensionBundle,
  inspectExtensionBundle,
  parseExtensionBundleInput,
  type ParseExtensionBundleInput,
} from "../engine/extension-bundle.js";
import { resolveSafePackageFilePath, validateExtPackageName } from "../engine/extension-packages.js";
import { collectNonAsciiCommandWarnings } from "../engine/extension-security.js";
import { buildDryRunContext } from "../engine/extension-storage.js";
import type {
  WorldApprovalRecord,
  WorldChatKind,
  WorldEventKind,
  WorldEventSubType,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionHookName,
  WorldExtensionMode,
  WorldExtensionRecord,
  WorldExtensionScopePolicy,
  WorldExtensionScopePolicyMode,
  WorldPlatform,
  WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  emitJsonResult,
  failFatal,
  isWorldPlatform,
  resolveRequestedBy,
  stripUndefined,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

const VALID_EVENT_KINDS = new Set<WorldEventKind>(["message", "notice", "reaction", "interaction", "schedule"]);
const VALID_EVENT_SUBTYPES = new Set<WorldEventSubType>([
  "text", "member_join", "member_leave", "message_recall", "reaction_add",
  "reaction_remove", "cron", "interval", "button", "slash",
]);
const VALID_TRUST_TIERS = new Set<WorldSenderTrustTier>([
  "local_desktop", "trusted_controller", "untrusted_member",
]);

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  val !== null && typeof val === "object" && !Array.isArray(val);

export function parseMode(raw: unknown): WorldExtensionMode | undefined {
  const s = asNonEmptyString(raw);
  return s === "standard" || s === "restricted" ? s : undefined;
}

function parseMockAttachment(
  raw: unknown,
): WorldExtensionDryRunInput["mockAttachment"] | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out = stripUndefined({
    fileName: asNonEmptyString(raw["fileName"]),
    mimeType: asNonEmptyString(raw["mimeType"]),
    content: typeof raw["content"] === "string" ? raw["content"] : undefined,
    localPath: asNonEmptyString(raw["localPath"]),
  });
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSingleDryRunStep(
  raw: Record<string, unknown>,
  overrideScope?: string,
  overrideText?: string,
): WorldExtensionDryRunInput {
  const rawKind = asNonEmptyString(raw["kind"]);
  const rawSub = asNonEmptyString(raw["subType"]);
  const rawPlatform = asNonEmptyString(raw["platform"]);
  const rawChatKind = asNonEmptyString(raw["chatKind"]);
  const rawTier = asNonEmptyString(raw["senderTrustTier"]);
  const text =
    overrideText !== undefined
      ? overrideText
      : typeof raw["text"] === "string"
        ? raw["text"]
        : undefined;

  return stripUndefined({
    kind: rawKind && VALID_EVENT_KINDS.has(rawKind as WorldEventKind) ? (rawKind as WorldEventKind) : undefined,
    subType: rawSub && VALID_EVENT_SUBTYPES.has(rawSub as WorldEventSubType) ? (rawSub as WorldEventSubType) : undefined,
    scopeKey: overrideScope ?? asNonEmptyString(raw["scopeKey"]),
    platform: rawPlatform && isWorldPlatform(rawPlatform) ? (rawPlatform as WorldPlatform) : undefined,
    chatKind: rawChatKind === "private" || rawChatKind === "group" ? (rawChatKind as WorldChatKind) : undefined,
    senderId: asNonEmptyString(raw["senderId"]),
    senderLabel: asNonEmptyString(raw["senderLabel"]),
    senderTrustTier: rawTier && VALID_TRUST_TIERS.has(rawTier as WorldSenderTrustTier) ? (rawTier as WorldSenderTrustTier) : undefined,
    mentioned: asOptBool(raw["mentioned"]),
    text,
    scheduleId: asNonEmptyString(raw["scheduleId"]),
    outboundText: typeof raw["outboundText"] === "string" ? raw["outboundText"] : undefined,
    eventId: asNonEmptyString(raw["eventId"]),
    mockSessionText: typeof raw["mockSessionText"] === "string" ? raw["mockSessionText"] : undefined,
    buttonId: asNonEmptyString(raw["buttonId"]),
    targetMessageId: asNonEmptyString(raw["targetMessageId"]),
    rawMeta: isPlainRecord(raw["rawMeta"]) ? raw["rawMeta"] : undefined,
    mockAttachment: parseMockAttachment(raw["mockAttachment"]),
  });
}

export function parseDryRunInput(args: Record<string, unknown>): WorldExtensionDryRunInput {
  const rawTest = isPlainRecord(args["testEvent"]) ? args["testEvent"] : {};
  const merged = { ...rawTest, ...args };
  const resolvedScope =
    asNonEmptyString(merged["dryRunScopeKey"]) ??
    asNonEmptyString(rawTest["scopeKey"]) ??
    asNonEmptyString(args["scopeKey"]);
  const resolvedText =
    typeof args["dryRunText"] === "string"
      ? args["dryRunText"]
      : typeof merged["text"] === "string"
        ? merged["text"]
        : undefined;
  const base = parseSingleDryRunStep(merged, resolvedScope, resolvedText);
  const rawSteps = Array.isArray(args["steps"])
    ? args["steps"]
    : Array.isArray(rawTest["steps"])
      ? rawTest["steps"]
      : undefined;
  if (rawSteps && rawSteps.length > 0) {
    const steps = rawSteps
      .filter((item): item is Record<string, unknown> => isPlainRecord(item))
      .map((item) => parseSingleDryRunStep(item));
    if (steps.length > 0) base.steps = steps;
  }
  return base;
}

function hasExplicitDryRunInput(args: Record<string, unknown>): boolean {
  return Boolean(
    args["testEvent"] !== undefined ||
      args["dryRunText"] !== undefined ||
      args["text"] !== undefined ||
      args["outboundText"] !== undefined ||
      args["scheduleId"] !== undefined ||
      args["buttonId"] !== undefined ||
      args["mockAttachment"] !== undefined ||
      args["steps"] !== undefined,
  );
}

export function buildAutoDryRunInput(
  ext: WorldExtensionRecord,
  args: Record<string, unknown>,
  fallbackSampleTrigger?: string,
): WorldExtensionDryRunInput | null {
  const explicit = parseDryRunInput(args);
  if (hasExplicitDryRunInput(args)) return explicit;
  const firstCmd = ext.manifest.commands?.[0];
  if (firstCmd) return { ...explicit, text: `/${firstCmd.name}` };
  if (!fallbackSampleTrigger) return null;
  if (fallbackSampleTrigger.startsWith("[notice:")) {
    return { ...explicit, kind: "notice", subType: fallbackSampleTrigger.slice(8, -1) as WorldEventSubType };
  }
  if (fallbackSampleTrigger.startsWith("[schedule:")) {
    return { ...explicit, kind: "schedule", scheduleId: fallbackSampleTrigger.slice(10, -1) };
  }
  return { ...explicit, text: fallbackSampleTrigger };
}

export function buildApprovalPreview(approval: WorldApprovalRecord) {
  return stripUndefined({
    approvalId: approval.id,
    kind: approval.kind,
    status: approval.status,
    viewVersion: approval.viewVersion ?? 1,
    title: approval.title,
    summary: approval.summary,
  });
}

function matchCandidateCommand(
  ext: WorldExtensionRecord,
  inputText: string,
): { name: string; rawVerb: string; rawArgs: string; args: string[] } | null {
  const trimmed = inputText.trim();
  if (!trimmed.startsWith("/")) return null;
  const firstSpace = trimmed.search(/\s/);
  const rawVerb = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  const rawArgs = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();
  const verb = rawVerb.slice(1).split("@")[0]?.toLowerCase() ?? "";
  if (!verb) return null;
  const matched = (ext.manifest.commands ?? []).find((c) => {
    const primary = c.name.replace(/^\/+/, "").toLowerCase();
    return primary === verb || (c.aliases ?? []).some((a) => a.replace(/^\/+/, "").toLowerCase() === verb);
  });
  if (!matched) return null;
  return {
    name: matched.name.replace(/^\/+/, ""),
    rawVerb,
    rawArgs,
    args: rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [],
  };
}

async function runEphemeralEntryDryRun(
  extMgr: WorldExtensionManager,
  opts: {
    ephemeralName: string;
    safeName: string;
    entryPath: string;
    mode: WorldExtensionMode;
    scopeKey: string;
    args: Record<string, unknown>;
    fallbackSampleTrigger?: string;
    cleanupPath: string;
  },
): Promise<WorldExtensionDryRunResult> {
  const host = extMgr.getHost();
  try {
    const loaded = await host.loadExtension(opts.ephemeralName, opts.entryPath);
    const nowIso = new Date().toISOString();
    const syntheticExt: WorldExtensionRecord = {
      name: opts.ephemeralName,
      title: loaded.manifest.title || opts.safeName,
      description: loaded.manifest.description || "",
      filePath: opts.entryPath,
      scopeKey: opts.scopeKey,
      enabled: true,
      mode: opts.mode,
      status: "active",
      consecutiveFailures: 0,
      activeRevision: 0,
      manifest: loaded.manifest,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const dryInput =
      buildAutoDryRunInput(syntheticExt, opts.args, opts.fallbackSampleTrigger) ??
      parseDryRunInput(opts.args);
    const baseCtx = buildDryRunContext(syntheticExt, dryInput, extMgr.getCommandRegistry(), Date.now());
    let hook: WorldExtensionHookName = baseCtx.hook;
    let payload: unknown = baseCtx.payload;

    if (dryInput.text && loaded.manifest.hooks.includes("onCommand")) {
      const cmdMatch = matchCandidateCommand(syntheticExt, dryInput.text);
      if (cmdMatch) {
        hook = "onCommand";
        const baseEvent =
          baseCtx.payload && typeof baseCtx.payload === "object" && "event" in baseCtx.payload
            ? (baseCtx.payload as { event: unknown }).event
            : baseCtx.payload;
        payload = { command: cmdMatch, event: baseEvent };
      }
    }

    const res = await host.dryRun({
      name: opts.ephemeralName,
      hook,
      payload,
      mode: opts.mode,
      scopeKey: baseCtx.scopeKey,
      filePath: opts.entryPath,
    });
    return {
      ok: true,
      extName: opts.safeName,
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
      extName: opts.safeName,
      hook: "onEvent",
      decision: { action: "next" },
      durationMs: 0,
      logs: [],
      error: err instanceof Error ? err.message : String(err),
      sideEffects: false,
    };
  } finally {
    await host.unloadExtension(opts.ephemeralName).catch(() => {});
    try {
      if (fs.existsSync(opts.cleanupPath)) fs.rmSync(opts.cleanupPath, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/** Dry-runs candidate single-file extension source in `.runtime/.candidate-*.mjs`. */
export async function dryRunCandidateSource(
  extMgr: WorldExtensionManager,
  opts: {
    safeName: string;
    sourceCode: string;
    mode: WorldExtensionMode;
    scopeKey: string;
    args: Record<string, unknown>;
    fallbackSampleTrigger?: string;
  },
): Promise<WorldExtensionDryRunResult> {
  const runtimeDir = path.join(extMgr.getExtensionsDir(), ".runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const token = randomUUID().slice(0, 8);
  const tempPath = path.join(runtimeDir, `.candidate-${opts.safeName}-${token}.mjs`);
  fs.writeFileSync(tempPath, opts.sourceCode, "utf8");
  return await runEphemeralEntryDryRun(extMgr, {
    ephemeralName: `__candidate_${opts.safeName}_${token}`,
    safeName: opts.safeName,
    entryPath: tempPath,
    mode: opts.mode,
    scopeKey: opts.scopeKey,
    args: opts.args,
    cleanupPath: tempPath,
    ...(opts.fallbackSampleTrigger ? { fallbackSampleTrigger: opts.fallbackSampleTrigger } : {}),
  });
}

async function dryRunCandidatePackage(
  extMgr: WorldExtensionManager,
  opts: {
    safeName: string;
    entryRel: string;
    stagedFiles: Map<string, string>;
    mode: WorldExtensionMode;
    scopeKey: string;
    args: Record<string, unknown>;
  },
): Promise<WorldExtensionDryRunResult> {
  const runtimeDir = path.join(extMgr.getExtensionsDir(), ".runtime");
  const token = randomUUID().slice(0, 8);
  const tempDir = path.join(runtimeDir, `.candidate-pkg-${opts.safeName}-${token}`);
  fs.mkdirSync(tempDir, { recursive: true });
  for (const [rel, content] of opts.stagedFiles.entries()) {
    const { fullPath } = resolveSafePackageFilePath(tempDir, rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  const { fullPath: entryPath } = resolveSafePackageFilePath(tempDir, opts.entryRel);
  return await runEphemeralEntryDryRun(extMgr, {
    ephemeralName: `__candidate_pkg_${opts.safeName}_${token}`,
    safeName: opts.safeName,
    entryPath,
    mode: opts.mode,
    scopeKey: opts.scopeKey,
    args: opts.args,
    cleanupPath: tempDir,
  });
}

/** Handles C9 read-only actions: `list_files`, `read_file`, `get_config`, `data_files`. */
export async function* executeExtensionPkgReadAction(
  deps: WorldAgentToolsDeps,
  extMgr: WorldExtensionManager,
  action: "list_files" | "read_file" | "get_config" | "data_files",
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", `操作 ${action} 缺少必填参数 name。`, { action });
  const ext = extMgr.findExtension(name);
  if (!ext) return yield* failFatal(execCtx, "extension_not_found", `未找到名为「${name}」的扩展插件。`, { action, name });
  const packageKind = ext.packageKind ?? "single_file";

  if (action === "list_files") {
    const files = extMgr.listPackageFiles(ext.name);
    return yield* emitJsonResult(execCtx, { ok: true, action, name: ext.name, packageKind, count: files.length, files });
  }
  if (action === "read_file") {
    const relPath = asNonEmptyString(args["relPath"]) ?? asNonEmptyString(args["path"]);
    if (!relPath) return yield* failFatal(execCtx, "missing_rel_path", "操作 read_file 缺少必填参数 relPath。", { action, name: ext.name });
    if (packageKind === "single_file") {
      const entryBase = ext.filePath ? path.basename(ext.filePath) : `${ext.name}.mjs`;
      if (relPath === entryBase || relPath === `${ext.name}.mjs`) {
        const src = extMgr.readExtensionSource(ext.name);
        return yield* emitJsonResult(execCtx, {
          ok: true, action, name: ext.name, packageKind, relPath: entryBase,
          content: src.sourceCode, sha256: src.sha256, size: Buffer.byteLength(src.sourceCode, "utf8"), updatedAt: ext.updatedAt,
        });
      }
    }
    const file = extMgr.readPackageFile(ext.name, relPath);
    return yield* emitJsonResult(execCtx, {
      ok: true, action, name: ext.name, packageKind, relPath: file.relPath,
      content: file.content, sha256: sha256Hex(file.content), size: file.size, updatedAt: file.updatedAt,
    });
  }
  if (action === "get_config") {
    const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*";
    const schema = ext.manifest.configSchema ?? [];
    const effective = extMgr.getExtensionConfig(ext.name, scopeKey);
    const persisted = deps.worldState.getExtensionConfig(ext.name, scopeKey);
    const scopes = deps.worldState.listExtensionConfigs(ext.name).map((r) => r.scopeKey);
    return yield* emitJsonResult(execCtx, { ok: true, action, name: ext.name, scopeKey, schema, effective, persisted, scopes });
  }

  const relPath = asNonEmptyString(args["relPath"]) ?? asNonEmptyString(args["path"]);
  if (relPath) {
    const content = extMgr.readDataFile(ext.name, relPath);
    if (content === null) {
      return yield* emitJsonResult(execCtx, {
        ok: false, action, name: ext.name, relPath, code: "data_file_not_found", reason: `扩展数据文件「${relPath}」不存在。`,
      });
    }
    const meta = extMgr.getDataFileDownload(ext.name, relPath);
    return yield* emitJsonResult(execCtx, {
      ok: true, action, name: ext.name, relPath: meta.relPath, size: meta.size,
      mimeType: meta.mimeType, url: meta.url, updatedAt: meta.updatedAt, content,
    });
  }
  const files = extMgr.listDataFiles(ext.name, asNonEmptyString(args["prefix"]));
  return yield* emitJsonResult(execCtx, { ok: true, action, name: ext.name, count: files.length, files });
}

function validateStagedPackageFiles(
  extMgr: WorldExtensionManager,
  safeName: string,
  stagedFiles: Map<string, string>,
): { ok: true } | { ok: false; code: string; reason: string } {
  const fakePkgDir = path.resolve(extMgr.getExtensionsDir(), safeName);
  for (const [rel, content] of stagedFiles.entries()) {
    const { relPath: norm } = resolveSafePackageFilePath(fakePkgDir, rel);
    if (norm.endsWith(".mjs") || norm.endsWith(".js")) {
      extMgr.validateExtensionSyntax(content, norm);
    } else if (norm.endsWith(".json")) {
      try {
        JSON.parse(content);
      } catch (err) {
        return {
          ok: false,
          code: "invalid_json_file",
          reason: `JSON 文件「${norm}」语法错误：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  return { ok: true };
}

function parseSavePackageArgs(
  extMgr: WorldExtensionManager,
  name: string,
  args: Record<string, unknown>,
):
  | {
      ok: true;
      safeName: string;
      entryRel: string;
      entrySource: string;
      manifest?: Record<string, unknown>;
      skillMd?: string;
      files: Record<string, string>;
      stagedFiles: Map<string, string>;
    }
  | { ok: false; code: string; reason: string } {
  const safeName = validateExtPackageName(name);
  const files: Record<string, string> = {};
  if (args["files"] !== undefined) {
    if (!isPlainRecord(args["files"])) {
      return { ok: false, code: "invalid_files", reason: "参数 files 必须为相对路径到字符串内容的对象。" };
    }
    for (const [rel, val] of Object.entries(args["files"])) {
      if (typeof val !== "string") {
        return { ok: false, code: "invalid_file_content", reason: `files["${rel}"] 必须为字符串。` };
      }
      files[rel] = val;
    }
  }

  let manifest: Record<string, unknown> | undefined;
  if (typeof files["manifest.json"] === "string") {
    try {
      const parsed: unknown = JSON.parse(files["manifest.json"]);
      if (!isPlainRecord(parsed)) return { ok: false, code: "invalid_json_file", reason: "manifest.json 必须为 JSON 对象。" };
      manifest = parsed;
    } catch (err) {
      return { ok: false, code: "invalid_json_file", reason: `manifest.json 语法错误：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (args["manifest"] !== undefined) {
    if (!isPlainRecord(args["manifest"])) return { ok: false, code: "invalid_manifest", reason: "参数 manifest 必须为 JSON 对象。" };
    manifest = { ...(manifest ?? {}), ...args["manifest"] };
  }

  const skillMd = typeof args["skillMd"] === "string" ? args["skillMd"] : files["SKILL.md"];
  const entryRel = typeof manifest?.entry === "string" && manifest.entry.trim() ? manifest.entry.trim() : "index.mjs";
  const rawSource =
    typeof args["sourceCode"] === "string" ? args["sourceCode"] : typeof args["content"] === "string" ? args["content"] : undefined;
  const entrySource = rawSource?.trim() ? rawSource : files[entryRel] ?? files["index.mjs"];
  if (typeof entrySource !== "string" || !entrySource.trim()) {
    return { ok: false, code: "missing_entry_source", reason: `操作 save_package 缺少入口文件 ${entryRel}。` };
  }

  const manifestObj = { name: safeName, version: "1.0.0", entry: entryRel, ...(manifest ?? {}) };
  const stagedFiles = new Map<string, string>([
    ["manifest.json", `${JSON.stringify(manifestObj, null, 2)}\n`],
    [entryRel, entrySource],
  ]);
  if (skillMd !== undefined) stagedFiles.set("SKILL.md", skillMd);
  for (const [rel, val] of Object.entries(files)) stagedFiles.set(rel, val);

  const check = validateStagedPackageFiles(extMgr, safeName, stagedFiles);
  if (!check.ok) return check;
  return {
    ok: true, safeName, entryRel, entrySource, files, stagedFiles,
    ...(manifest ? { manifest } : {}),
    ...(skillMd !== undefined ? { skillMd } : {}),
  };
}

/** Handles `action="save_package"` with the exact 3-tier self-modification guard. */
export async function* handleSavePackageAction(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  isExternalOrigin: boolean,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", "操作 save_package 缺少必填参数 name。", { action: "save_package" });
  const parsed = parseSavePackageArgs(extMgr, name, args);
  if (!parsed.ok) return yield* failFatal(execCtx, parsed.code, parsed.reason, { action: "save_package", name });

  const mode = parseMode(args["mode"]) ?? "standard";
  const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*";
  const title = asNonEmptyString(args["title"]);
  const description = typeof args["description"] === "string" ? args["description"] : undefined;
  const enabled = asOptBool(args["enabled"]);
  const note = asNonEmptyString(args["note"]);
  const rawBump = asNonEmptyString(args["bumpVersion"]);
  const bumpVersion = rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;

  if (isExternalOrigin) {
    const dryRun = await dryRunCandidatePackage(extMgr, {
      safeName: parsed.safeName, entryRel: parsed.entryRel, stagedFiles: parsed.stagedFiles, mode, scopeKey, args,
    });
    if (!deps.controller.requestExtensionWriteApproval) {
      return yield* failFatal(execCtx, "approval_unavailable", "当前运行时未启用扩展写入审批通道。", { action: "save_package", name: parsed.safeName });
    }
    const dryRunTag = dryRun.ok
      ? `package(${parsed.stagedFiles.size} files) | dryRun=${dryRun.hook}:${dryRun.decision.action}`
      : `package | dryRunError=${dryRun.error ?? "failed"}`;
    const { approval } = deps.controller.requestExtensionWriteApproval(
      stripUndefined({
        name: parsed.safeName, sourceCode: parsed.entrySource, writeKind: "save_package" as const,
        files: parsed.files, manifest: parsed.manifest, skillMd: parsed.skillMd,
        scopeKey, title, description, mode, enabled,
        note: [note ?? "ai_save_package", dryRunTag].filter(Boolean).join(" | "),
        requestedBy: resolveRequestedBy(ctx), sessionId: ctx.sessionId,
      }),
    );
    return yield* emitJsonResult(execCtx, {
      ok: true, action: "save_package", status: "approval_required", approvalId: approval.id,
      approval: buildApprovalPreview(approval), name: parsed.safeName, dryRun,
      summary: `外部聊天发起的目录扩展包写入需主人在「待处理中心」审核后生效（审批 ID: ${approval.id}）。`,
    });
  }

  const saved = await extMgr.saveDirectoryPackage(
    stripUndefined({
      name: parsed.safeName, entrySource: parsed.entrySource, manifest: parsed.manifest, skillMd: parsed.skillMd,
      files: parsed.files, scopeKey, title, description, mode, enabled, note: note ?? "ai_save_package",
      bumpVersion, source: "ai" as const,
    }),
  );
  const autoInput = buildAutoDryRunInput(saved.extension, args);
  const dryRun = autoInput ? await extMgr.dryRunExtension(saved.extension.name, autoInput) : undefined;
  const warnings = collectNonAsciiCommandWarnings(saved.extension.manifest.commands).map((w) => w.message);
  return yield* emitJsonResult(
    execCtx,
    stripUndefined({
      ok: true, action: "save_package", extension: saved.extension, revision: saved.revision,
      version: saved.extension.manifest.version, changedFiles: saved.revision.changedFiles,
      files: extMgr.listPackageFiles(saved.extension.name), dryRun,
      warnings: warnings.length > 0 ? warnings : undefined,
    }),
  );
}

/** Handles `action="write_file"` with syntax/JSON validation and 3-tier self-modification guard. */
export async function* handleWriteFileAction(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  isExternalOrigin: boolean,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", "操作 write_file 缺少必填参数 name。", { action: "write_file" });
  const relPath = asNonEmptyString(args["relPath"]) ?? asNonEmptyString(args["path"]);
  if (!relPath) return yield* failFatal(execCtx, "missing_rel_path", "操作 write_file 缺少必填参数 relPath。", { action: "write_file", name });
  const content = typeof args["content"] === "string" ? args["content"] : undefined;
  if (content === undefined) return yield* failFatal(execCtx, "missing_file_content", "操作 write_file 缺少必填参数 content。", { action: "write_file", name, relPath });
  const ext = extMgr.findExtension(name);
  if (!ext) return yield* failFatal(execCtx, "extension_not_found", `未找到名为「${name}」的扩展插件。`, { action: "write_file", name });

  if (isExternalOrigin) {
    if (ext.packageKind !== "directory" || !ext.packageDir) {
      return yield* failFatal(execCtx, "not_directory_package", `扩展「${ext.name}」为单文件扩展，请使用 save 操作提交审批。`, { action: "write_file", name: ext.name, relPath });
    }
    const { relPath: norm } = resolveSafePackageFilePath(ext.packageDir, relPath);
    if (norm.endsWith(".mjs") || norm.endsWith(".js")) extMgr.validateExtensionSyntax(content, norm);
    else if (norm.endsWith(".json")) JSON.parse(content);
    if (!deps.controller.requestExtensionWriteApproval) {
      return yield* failFatal(execCtx, "approval_unavailable", "当前运行时未启用扩展写入审批通道。", { action: "write_file", name: ext.name, relPath: norm });
    }
    const { approval } = deps.controller.requestExtensionWriteApproval({
      name: ext.name, sourceCode: content, writeKind: "write_file", relPath: norm, scopeKey: ext.scopeKey,
      title: `修改扩展文件：${ext.title} (${norm})`, description: ext.description,
      mode: ext.mode, enabled: ext.enabled,
      note: [asNonEmptyString(args["note"]), `write_file:${norm}`].filter(Boolean).join(" | "),
      requestedBy: resolveRequestedBy(ctx), sessionId: ctx.sessionId,
    });
    return yield* emitJsonResult(execCtx, {
      ok: true, action: "write_file", status: "approval_required", approvalId: approval.id,
      approval: buildApprovalPreview(approval), name: ext.name, relPath: norm,
      summary: `外部聊天发起的扩展文件修改需主人在「待处理中心」审核后生效（审批 ID: ${approval.id}）。`,
    });
  }

  const note = asNonEmptyString(args["note"]);
  const rawBump = asNonEmptyString(args["bumpVersion"]);
  const bumpVersion = rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;
  const { extension, file, revision } = await extMgr.writePackageFile(ext.name, relPath, content, {
    ...(note ? { note } : {}),
    ...(bumpVersion ? { bumpVersion } : {}),
    source: "ai",
  });
  const autoInput =
    file.relPath.endsWith(".mjs") || file.relPath.endsWith(".js") || file.relPath === "manifest.json"
      ? buildAutoDryRunInput(extension, args)
      : null;
  const dryRun = autoInput ? await extMgr.dryRunExtension(extension.name, autoInput) : undefined;
  const warnings = collectNonAsciiCommandWarnings(extension.manifest.commands).map((w) => w.message);
  return yield* emitJsonResult(
    execCtx,
    stripUndefined({
      ok: true, action: "write_file", name: extension.name, relPath: file.relPath,
      sha256: revision.contentSha256, size: file.size, updatedAt: file.updatedAt,
      extension, revision, version: extension.manifest.version, changedFiles: revision.changedFiles, dryRun,
      warnings: warnings.length > 0 ? warnings : undefined,
    }),
  );
}

/** Handles `action="set_config"` for `local_desktop` and `trusted_controller`. */
export async function* handleSetConfigAction(
  deps: WorldAgentToolsDeps,
  extMgr: WorldExtensionManager,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", "操作 set_config 缺少必填参数 name。", { action: "set_config" });
  const config = args["config"];
  if (!isPlainRecord(config)) return yield* failFatal(execCtx, "invalid_config", "操作 set_config 必须提供对象参数 config。", { action: "set_config", name });
  const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*";
  const effective = extMgr.patchExtensionConfig(name, config, scopeKey);
  const ext = extMgr.findExtension(name)!;
  const persisted = deps.worldState.getExtensionConfig(ext.name, scopeKey);
  return yield* emitJsonResult(execCtx, { ok: true, action: "set_config", name: ext.name, scopeKey, effective, persisted });
}

const VALID_SCOPE_POLICY_MODES = new Set<WorldExtensionScopePolicyMode>(["all", "only", "except"]);

/** Handles `action="set_scope_policy"` for `local_desktop` and `trusted_controller`. */
export async function* handleSetScopePolicyAction(
  extMgr: WorldExtensionManager,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", "操作 set_scope_policy 缺少必填参数 name。", { action: "set_scope_policy" });
  const rawPolicy = args["scopePolicy"];
  let normalizedPolicy: WorldExtensionScopePolicy | null = null;
  if (rawPolicy !== null) {
    if (!isPlainRecord(rawPolicy)) {
      return yield* failFatal(execCtx, "invalid_scope_policy", '操作 set_scope_policy 必须提供 scopePolicy 对象（{ mode: "all" | "only" | "except", scopes: string[] }）或 null。', { action: "set_scope_policy", name });
    }
    const mode = asNonEmptyString(rawPolicy["mode"]) as WorldExtensionScopePolicyMode | undefined;
    if (!mode || !VALID_SCOPE_POLICY_MODES.has(mode)) {
      return yield* failFatal(execCtx, "invalid_scope_policy", 'scopePolicy.mode 必须为 "all"、"only" 或 "except"。', { action: "set_scope_policy", name });
    }
    const rawScopes = rawPolicy["scopes"];
    if (rawScopes !== undefined && !Array.isArray(rawScopes)) {
      return yield* failFatal(execCtx, "invalid_scope_policy", "scopePolicy.scopes 必须为字符串数组。", { action: "set_scope_policy", name });
    }
    const scopes: string[] = [];
    const seen = new Set<string>();
    for (const item of rawScopes ?? []) {
      if (typeof item !== "string") {
        return yield* failFatal(execCtx, "invalid_scope_policy", "scopePolicy.scopes 中的每一项都必须为字符串。", { action: "set_scope_policy", name });
      }
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        scopes.push(trimmed);
      }
    }
    normalizedPolicy = mode === "all" && scopes.length === 0 ? null : { mode, scopes };
  }
  const extension = extMgr.setExtensionScopePolicy(name, normalizedPolicy);
  return yield* emitJsonResult(execCtx, { ok: true, action: "set_scope_policy", extension });
}

function parseBundleInputArgs(
  args: Record<string, unknown>,
): { ok: true; input: ParseExtensionBundleInput } | { ok: false; code: string; reason: string } {
  const input: ParseExtensionBundleInput = {};
  if (args["bundle"] !== undefined) input.bundle = args["bundle"];
  if (args["jsonText"] !== undefined) {
    if (typeof args["jsonText"] !== "string") return { ok: false, code: "invalid_json_text", reason: "参数 jsonText 必须为字符串。" };
    input.jsonText = args["jsonText"];
  }
  if (args["zipBase64"] !== undefined) {
    if (typeof args["zipBase64"] !== "string") return { ok: false, code: "invalid_zip_base64", reason: "参数 zipBase64 必须为字符串。" };
    input.zipBase64 = args["zipBase64"];
  }
  if (args["url"] !== undefined) {
    if (typeof args["url"] !== "string") return { ok: false, code: "invalid_bundle_url", reason: "参数 url 必须为字符串。" };
    input.url = args["url"];
  }
  return { ok: true, input };
}

function parseInitialScopesArg(
  raw: unknown,
): { ok: true; scopes?: string[] } | { ok: false; code: string; reason: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, code: "invalid_initial_scopes", reason: "参数 initialScopes 必须为字符串数组。" };
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, code: "invalid_initial_scopes", reason: "initialScopes 中的每一项必须为字符串。" };
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    scopes.push(trimmed);
  }
  return { ok: true, scopes };
}

/** Handles `action="export_bundle"` (read-only, strictly privacy-stripped). */
export async function* handleExportBundleAction(
  extMgr: WorldExtensionManager,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) return yield* failFatal(execCtx, "missing_extension_name", "操作 export_bundle 缺少必填参数 name。", { action: "export_bundle" });
  const format = (asNonEmptyString(args["format"]) ?? "json").toLowerCase();
  if (format !== "json" && format !== "zip") {
    return yield* failFatal(execCtx, "invalid_format", '参数 format 必须为 "json" 或 "zip"。', { action: "export_bundle", name });
  }
  if (format === "zip") {
    const { fileName, buffer, bundle } = exportExtensionBundleZip(extMgr, name);
    return yield* emitJsonResult(execCtx, {
      ok: true, action: "export_bundle", format: "zip", name: bundle.name, fileName,
      sha256: bundle.sha256, byteLength: buffer.byteLength,
      fileCount: Object.keys(bundle.files).length, zipBase64: buffer.toString("base64"),
    });
  }
  const bundle = exportExtensionBundle(extMgr, name);
  return yield* emitJsonResult(execCtx, {
    ok: true, action: "export_bundle", format: "json", name: bundle.name,
    fileName: `${bundle.name}.wext.json`, sha256: bundle.sha256, bundle,
  });
}

/** Handles `action="inspect_import"` (read-only, zero code execution). */
export async function* handleInspectImportAction(
  extMgr: WorldExtensionManager,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const parsed = parseBundleInputArgs(args);
  if (!parsed.ok) return yield* failFatal(execCtx, parsed.code, parsed.reason, { action: "inspect_import" });
  const bundle = await parseExtensionBundleInput(parsed.input);
  const inspection = inspectExtensionBundle(extMgr, bundle);
  return yield* emitJsonResult(execCtx, { ok: true, action: "inspect_import", inspection });
}

/** Handles `action="import_bundle"` with 3-tier guard & safe restricted soft-landing. */
export async function* handleImportBundleAction(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  isExternalOrigin: boolean,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const parsed = parseBundleInputArgs(args);
  if (!parsed.ok) return yield* failFatal(execCtx, parsed.code, parsed.reason, { action: "import_bundle" });
  const scopesRes = parseInitialScopesArg(args["initialScopes"]);
  if (!scopesRes.ok) return yield* failFatal(execCtx, scopesRes.code, scopesRes.reason, { action: "import_bundle" });

  const bundle = await parseExtensionBundleInput(parsed.input);
  const inspection = inspectExtensionBundle(extMgr, bundle);
  if (inspection.blocked) {
    const reasons = inspection.findings.filter((f) => f.severity === "block").map((f) => `[${f.file}] ${f.message}`).join("；");
    return yield* emitJsonResult(execCtx, {
      ok: false, action: "import_bundle", code: "extension_import_blocked",
      reason: `扩展「${bundle.name}」安全预检未通过，已拦截导入：${reasons}`, inspection,
    });
  }

  const overwrite = asOptBool(args["overwrite"]);
  const initialScopes = scopesRes.scopes;
  if (isExternalOrigin) {
    if (!deps.controller.requestExtensionWriteApproval) {
      return yield* failFatal(execCtx, "approval_unavailable", "当前运行时未启用扩展写入审批通道，无法在外部聊天中导入扩展包。", {
        action: "import_bundle", name: bundle.name,
      });
    }
    const entryRel = bundle.manifest.entry?.trim() || "index.mjs";
    const entrySource = bundle.files[entryRel] ?? bundle.files["index.mjs"] ?? JSON.stringify(bundle, null, 2);
    const warnCount = inspection.findings.filter((f) => f.severity === "warn").length;
    const note = [
      "import_bundle",
      `sha256=${bundle.sha256.slice(0, 12)}`,
      `files=${inspection.files.length}`,
      `warns=${warnCount}`,
      initialScopes?.length ? `scopes=${initialScopes.join(",")}` : "scopes=soft_landing_empty",
    ].join(" | ");
    const extraFiles: Record<string, string> = {};
    for (const [rel, body] of Object.entries(bundle.files)) {
      if (rel !== entryRel && rel !== "manifest.json" && rel !== "SKILL.md") extraFiles[rel] = body;
    }
    const { approval } = deps.controller.requestExtensionWriteApproval(
      stripUndefined({
        name: bundle.name, sourceCode: entrySource,
        ...(bundle.packageKind === "directory"
          ? {
              writeKind: "save_package" as const,
              files: extraFiles,
              manifest: bundle.manifest as unknown as Record<string, unknown>,
              skillMd: bundle.files["SKILL.md"],
            }
          : {}),
        initialScopes: initialScopes ?? [],
        scopeKey: initialScopes?.[0] ?? "*",
        title: `导入扩展分享包：${inspection.title}`, description: inspection.description,
        mode: "restricted" as const, enabled: true, note,
        requestedBy: resolveRequestedBy(ctx), sessionId: ctx.sessionId,
      }),
    );
    return yield* emitJsonResult(execCtx, {
      ok: true, action: "import_bundle", status: "approval_required", approvalId: approval.id,
      approval: buildApprovalPreview(approval), name: bundle.name, inspection,
      summary: `外部聊天发起的扩展分享包导入需主人在「待处理中心」审阅安全预检报告并确认后安装（审批 ID: ${approval.id}）。`,
    });
  }

  const imported = await importExtensionBundle(extMgr, bundle, stripUndefined({ initialScopes, overwrite }));
  return yield* emitJsonResult(execCtx, {
    ok: true, action: "import_bundle", extension: imported.extension, inspection: imported.inspection,
  });
}
