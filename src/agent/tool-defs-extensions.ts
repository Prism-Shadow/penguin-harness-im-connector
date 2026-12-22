/**
 * World Extension Runtime Agent Tool (`world_extension`) — L5.
 *
 * Lets Penguin AI list, inspect, scaffold, write, dry-run, hot-reload, rollback,
 * toggle, isolate, and manage zero-dependency ESM World Extensions with a strict
 * 3-tier self-modification security guard:
 * - `untrusted_member`: blocked by HostToolGuard & in-tool guard on all write actions.
 * - `local_desktop`: saves, syntax-checks (`node --check`), hot-reloads, and runs an
 *   automatic zero-side-effect dry-run so the AI verifies its code immediately.
 * - external chat (`trusted_controller` / non-`local_desktop`): syntax-checks and
 *   dry-runs candidate code in isolation, then raises an `extension_write` local
 *   approval so the human owner reviews Diff + Dry-Run before activation.
 *
 * Strict DAG rule: imports only `node:*`, L0 (`../shared/`), L4 (`../engine/`),
 * and `./tool-guard.js`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import type { WorldExtensionManager } from "../engine/extension-manager.js";
import { buildDryRunContext } from "../engine/extension-storage.js";
import { renderExtensionTemplate } from "../engine/extension-templates.js";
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
  WorldPlatform,
  WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  boolProp,
  denyUntrusted,
  emitJsonResult,
  failCaught,
  failFatal,
  isWorldPlatform,
  numProp,
  objProp,
  READ_ONLY_EXTENSION_ACTIONS,
  resolveRequestedBy,
  resolveTriggerOrigin,
  stripUndefined,
  strProp,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

const VALID_EXTENSION_ACTIONS = new Set([
  "list",
  "templates",
  "scaffold",
  "read",
  "save",
  "dry_run",
  "reload",
  "rollback",
  "toggle",
  "mode",
  "delete",
  "commands",
  "kv",
]);

const VALID_EVENT_KINDS = new Set<WorldEventKind>([
  "message",
  "notice",
  "reaction",
  "interaction",
  "schedule",
]);

const VALID_EVENT_SUBTYPES = new Set<WorldEventSubType>([
  "text",
  "member_join",
  "member_leave",
  "message_recall",
  "reaction_add",
  "reaction_remove",
  "cron",
  "interval",
  "button",
  "slash",
]);

const VALID_TRUST_TIERS = new Set<WorldSenderTrustTier>([
  "local_desktop",
  "trusted_controller",
  "untrusted_member",
]);

function parseMode(raw: unknown): WorldExtensionMode | undefined {
  const s = asNonEmptyString(raw);
  return s === "standard" || s === "restricted" ? s : undefined;
}

function parseDryRunInput(args: Record<string, unknown>): WorldExtensionDryRunInput {
  const rawTest =
    args["testEvent"] && typeof args["testEvent"] === "object" && !Array.isArray(args["testEvent"])
      ? (args["testEvent"] as Record<string, unknown>)
      : {};
  const merged = { ...rawTest, ...args };

  const rawKind = asNonEmptyString(merged["kind"]);
  const rawSub = asNonEmptyString(merged["subType"]);
  const rawPlatform = asNonEmptyString(merged["platform"]);
  const rawChatKind = asNonEmptyString(merged["chatKind"]);
  const rawTier = asNonEmptyString(merged["senderTrustTier"]);
  const text =
    typeof args["dryRunText"] === "string"
      ? args["dryRunText"]
      : typeof merged["text"] === "string"
        ? merged["text"]
        : undefined;
  const outboundText =
    typeof merged["outboundText"] === "string" ? merged["outboundText"] : undefined;

  return stripUndefined({
    kind: rawKind && VALID_EVENT_KINDS.has(rawKind as WorldEventKind) ? (rawKind as WorldEventKind) : undefined,
    subType:
      rawSub && VALID_EVENT_SUBTYPES.has(rawSub as WorldEventSubType)
        ? (rawSub as WorldEventSubType)
        : undefined,
    scopeKey: asNonEmptyString(merged["dryRunScopeKey"]) ?? asNonEmptyString(rawTest["scopeKey"]) ?? asNonEmptyString(args["scopeKey"]),
    platform: rawPlatform && isWorldPlatform(rawPlatform) ? (rawPlatform as WorldPlatform) : undefined,
    chatKind: rawChatKind === "private" || rawChatKind === "group" ? (rawChatKind as WorldChatKind) : undefined,
    senderId: asNonEmptyString(merged["senderId"]),
    senderLabel: asNonEmptyString(merged["senderLabel"]),
    senderTrustTier:
      rawTier && VALID_TRUST_TIERS.has(rawTier as WorldSenderTrustTier)
        ? (rawTier as WorldSenderTrustTier)
        : undefined,
    mentioned: asOptBool(merged["mentioned"]),
    text,
    scheduleId: asNonEmptyString(merged["scheduleId"]),
    outboundText,
    eventId: asNonEmptyString(merged["eventId"]),
  });
}

function hasExplicitDryRunInput(args: Record<string, unknown>): boolean {
  return Boolean(
    args["testEvent"] !== undefined ||
      args["dryRunText"] !== undefined ||
      args["text"] !== undefined ||
      args["outboundText"] !== undefined ||
      args["scheduleId"] !== undefined,
  );
}

function buildAutoDryRunInput(
  ext: WorldExtensionRecord,
  args: Record<string, unknown>,
  fallbackSampleTrigger?: string,
): WorldExtensionDryRunInput | null {
  const explicit = parseDryRunInput(args);
  if (hasExplicitDryRunInput(args)) return explicit;

  const firstCmd = ext.manifest.commands?.[0];
  if (firstCmd) {
    return { ...explicit, text: `/${firstCmd.name}` };
  }
  if (fallbackSampleTrigger) {
    if (fallbackSampleTrigger.startsWith("[notice:")) {
      const sub = fallbackSampleTrigger.slice(8, -1) as WorldEventSubType;
      return { ...explicit, kind: "notice", subType: sub };
    }
    if (fallbackSampleTrigger.startsWith("[schedule:")) {
      return { ...explicit, kind: "schedule", scheduleId: fallbackSampleTrigger.slice(10, -1) };
    }
    return { ...explicit, text: fallbackSampleTrigger };
  }
  return null;
}

function buildApprovalPreview(approval: WorldApprovalRecord) {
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
    if (primary === verb) return true;
    return (c.aliases ?? []).some((a) => a.replace(/^\/+/, "").toLowerCase() === verb);
  });
  if (!matched) return null;
  return {
    name: matched.name.replace(/^\/+/, ""),
    rawVerb,
    rawArgs,
    args: rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [],
  };
}

/**
 * Dry-runs candidate extension source in an ephemeral `.runtime/.candidate-*.mjs`
 * module without mutating the live extension, disk file, or KV store.
 */
async function dryRunCandidateSource(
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
  const ephemeralName = `__candidate_${opts.safeName}_${token}`;
  const tempPath = path.join(runtimeDir, `.candidate-${opts.safeName}-${token}.mjs`);
  const host = extMgr.getHost();

  try {
    fs.writeFileSync(tempPath, opts.sourceCode, "utf8");
    const loaded = await host.loadExtension(ephemeralName, tempPath);
    const nowIso = new Date().toISOString();
    const syntheticExt: WorldExtensionRecord = {
      name: ephemeralName,
      title: loaded.manifest.title || opts.safeName,
      description: loaded.manifest.description || "",
      filePath: tempPath,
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
      name: ephemeralName,
      hook,
      payload,
      mode: opts.mode,
      scopeKey: baseCtx.scopeKey,
      filePath: tempPath,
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
    await host.unloadExtension(ephemeralName).catch(() => {});
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

async function* handleExternalWriteApproval(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  opts: {
    action: "save" | "scaffold";
    name: string;
    sourceCode: string;
    scopeKey: string;
    title?: string;
    description?: string;
    mode: WorldExtensionMode;
    enabled?: boolean;
    note?: string;
    fallbackSampleTrigger?: string;
  },
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  const { safeName } = extMgr.resolveSafeExtensionPath(opts.name);
  extMgr.validateExtensionSyntax(opts.sourceCode, `${safeName}.mjs`);

  const dryRun = await dryRunCandidateSource(extMgr, {
    safeName,
    sourceCode: opts.sourceCode,
    mode: opts.mode,
    scopeKey: opts.scopeKey,
    args,
    ...(opts.fallbackSampleTrigger ? { fallbackSampleTrigger: opts.fallbackSampleTrigger } : {}),
  });

  if (!controller.requestExtensionWriteApproval) {
    return yield* failFatal(
      execCtx,
      "approval_unavailable",
      "当前运行时未启用扩展写入审批通道，无法在外部聊天中直接激活扩展代码。",
      { action: opts.action, name: safeName },
    );
  }

  const dryRunTag = dryRun.ok
    ? `dryRun=${dryRun.hook}:${dryRun.decision.action}`
    : `dryRunError=${dryRun.error ?? "failed"}`;
  const note = [opts.note, dryRunTag].filter(Boolean).join(" | ");
  const { approval } = controller.requestExtensionWriteApproval(
    stripUndefined({
      name: safeName,
      sourceCode: opts.sourceCode,
      scopeKey: opts.scopeKey,
      title: opts.title,
      description: opts.description,
      mode: opts.mode,
      enabled: opts.enabled,
      note,
      requestedBy: resolveRequestedBy(ctx),
      sessionId: ctx.sessionId,
    }),
  );

  const summary = `外部聊天发起的扩展代码写入需主人在「待处理中心」审核 Diff 与试运行结果后生效（审批 ID: ${approval.id}）。`;
  return yield* emitJsonResult(execCtx, {
    ok: true,
    action: opts.action,
    status: "approval_required",
    approvalId: approval.id,
    approval: buildApprovalPreview(approval),
    name: safeName,
    dryRun,
    summary,
  });
}

async function* handleSaveOrScaffold(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  action: "save" | "scaffold",
  isExternalOrigin: boolean,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const name = asNonEmptyString(args["name"]);
  if (!name) {
    return yield* failFatal(execCtx, "missing_extension_name", `操作 ${action} 缺少必填参数 name。`, { action });
  }
  const mode = parseMode(args["mode"]) ?? "standard";
  const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*";
  const title = asNonEmptyString(args["title"]);
  const description = typeof args["description"] === "string" ? args["description"] : undefined;
  const enabled = asOptBool(args["enabled"]);
  const note = asNonEmptyString(args["note"]);

  if (action === "scaffold") {
    const templateId = asNonEmptyString(args["templateId"]) ?? "point-checkin";
    const rendered = renderExtensionTemplate(templateId, stripUndefined({ name, title, description }));
    if (isExternalOrigin) {
      return yield* handleExternalWriteApproval(
        deps,
        ctx,
        extMgr,
        stripUndefined({
          action: "scaffold" as const,
          name,
          sourceCode: rendered.sourceCode,
          scopeKey,
          title: title ?? rendered.template.title,
          description: description ?? rendered.template.description,
          mode,
          enabled,
          note: note ?? `template:${rendered.template.id}`,
          fallbackSampleTrigger: rendered.template.sampleTrigger,
        }),
        args,
        execCtx,
      );
    }
    const saved = await extMgr.scaffoldExtension(
      stripUndefined({ name, templateId, scopeKey, title, description, mode, enabled, note }),
    );
    const autoInput = buildAutoDryRunInput(saved.extension, args, saved.template.sampleTrigger);
    const dryRun = autoInput ? await extMgr.dryRunExtension(saved.extension.name, autoInput) : undefined;
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ok: true,
        action: "scaffold",
        extension: saved.extension,
        revision: saved.revision,
        template: saved.template,
        dryRun,
      }),
    );
  }

  const sourceCode =
    typeof args["sourceCode"] === "string"
      ? args["sourceCode"]
      : typeof args["content"] === "string"
        ? args["content"]
        : undefined;
  if (!sourceCode || !sourceCode.trim()) {
    return yield* failFatal(execCtx, "missing_source_code", "操作 save 缺少必填参数 sourceCode（或 content）。", {
      action: "save",
      name,
    });
  }

  if (isExternalOrigin) {
    return yield* handleExternalWriteApproval(
      deps,
      ctx,
      extMgr,
      stripUndefined({
        action: "save" as const,
        name,
        sourceCode,
        scopeKey,
        title,
        description,
        mode,
        enabled,
        note: note ?? "ai_save",
      }),
      args,
      execCtx,
    );
  }

  const saved = await extMgr.saveExtensionSource(
    stripUndefined({
      name,
      sourceCode,
      scopeKey,
      title,
      description,
      mode,
      enabled,
      note: note ?? "ai_save",
      source: "ai" as const,
    }),
  );
  const autoInput = buildAutoDryRunInput(saved.extension, args);
  const dryRun = autoInput ? await extMgr.dryRunExtension(saved.extension.name, autoInput) : undefined;
  return yield* emitJsonResult(
    execCtx,
    stripUndefined({
      ok: true,
      action: "save",
      extension: saved.extension,
      revision: saved.revision,
      dryRun,
    }),
  );
}

async function* handleDeleteAction(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  extMgr: WorldExtensionManager,
  isExternalOrigin: boolean,
  name: string,
  execCtx: ToolExecutionContext,
) {
  if (isExternalOrigin) {
    const { controller } = deps;
    if (!controller.requestExtensionWriteApproval) {
      return yield* failFatal(
        execCtx,
        "approval_unavailable",
        "当前运行时未启用扩展审批通道，无法在外部聊天中删除扩展。",
        { action: "delete", name },
      );
    }
    const existing = extMgr.readExtensionSource(name);
    const { approval } = controller.requestExtensionWriteApproval({
      name: existing.extension.name,
      sourceCode: existing.sourceCode,
      scopeKey: existing.extension.scopeKey,
      title: `停用/移除扩展：${existing.extension.title}`,
      description: existing.extension.description,
      mode: existing.extension.mode,
      enabled: false,
      note: "external_delete_request",
      requestedBy: resolveRequestedBy(ctx),
      sessionId: ctx.sessionId,
    });
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "delete",
      status: "approval_required",
      approvalId: approval.id,
      approval: buildApprovalPreview(approval),
      name: existing.extension.name,
      summary: `外部聊天发起的扩展移除请求已进入「待处理中心」（审批 ID: ${approval.id}），批准后将停用该扩展。`,
    });
  }

  const deleted = await extMgr.deleteExtension(name);
  return yield* emitJsonResult(execCtx, { ok: true, action: "delete", name, deleted });
}

async function* executeExtensionReadAction(
  extMgr: WorldExtensionManager,
  action: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  if (action === "list") {
    const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
    const enabled = asOptBool(args["enabled"]);
    const extensions = extMgr.listExtensions(stripUndefined({ scopeKey, enabled }));
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "list",
      count: extensions.length,
      extensions,
    });
  }
  if (action === "templates") {
    const templates = extMgr.listTemplates();
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "templates",
      count: templates.length,
      templates,
    });
  }
  if (action === "commands") {
    const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
    const commands = extMgr.listCommands(scopeKey);
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "commands",
      count: commands.length,
      commands,
    });
  }

  const name = asNonEmptyString(args["name"]);
  if (!name) {
    return yield* failFatal(execCtx, "missing_extension_name", `操作 ${action} 缺少必填参数 name。`, { action });
  }
  if (action === "read") {
    const read = extMgr.readExtensionSource(name);
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "read",
      name: read.extension.name,
      filePath: read.extension.filePath,
      content: read.sourceCode,
      sha256: read.sha256,
      activeRevision: read.extension.activeRevision,
      updatedAt: read.extension.updatedAt,
      extension: read.extension,
    });
  }
  if (action === "kv") {
    const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
    const prefix = asNonEmptyString(args["prefix"]);
    const rawLimit = args["limit"];
    const limit =
      typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(200, rawLimit)
        : undefined;
    const entries = extMgr.listExtensionKv(name, stripUndefined({ scopeKey, prefix, limit }));
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "kv",
      name,
      count: entries.length,
      entries,
    });
  }
  const result = await extMgr.dryRunExtension(name, parseDryRunInput(args));
  return yield* emitJsonResult(execCtx, {
    ok: result.ok,
    action: "dry_run",
    name,
    dryRun: result,
  });
}

async function* executeExtensionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const action = asNonEmptyString(args["action"]);
  if (!action || !VALID_EXTENSION_ACTIONS.has(action)) {
    return yield* failFatal(
      execCtx,
      "invalid_action",
      '参数 action 必须为 "list"、"templates"、"scaffold"、"read"、"save"、"dry_run"、"reload"、"rollback"、"toggle"、"mode"、"delete"、"commands" 或 "kv" 之一。',
    );
  }

  const trigger = resolveTriggerOrigin(deps.controller, ctx.sessionId);
  if (!READ_ONLY_EXTENSION_ACTIONS.has(action) && trigger.tier === "untrusted_member") {
    return yield* denyUntrusted(
      execCtx,
      trigger.tier,
      `权限不足：当前消息来自未授权的普通群成员，严禁执行扩展代码写入或变更操作（world_extension ${action}）。请由获授权的可信主人审批或在电脑端操作。`,
      { action },
    );
  }

  const extMgr = deps.controller.getExtensionManager?.();
  if (!extMgr) {
    return yield* failFatal(
      execCtx,
      "extension_runtime_unavailable",
      "当前运行时未初始化 World Extension 管理器。",
      { action },
    );
  }

  try {
    if (READ_ONLY_EXTENSION_ACTIONS.has(action)) {
      return yield* executeExtensionReadAction(extMgr, action, args, execCtx);
    }

    const isExternalOrigin = trigger.tier !== "local_desktop";
    if (action === "save" || action === "scaffold") {
      return yield* handleSaveOrScaffold(deps, ctx, extMgr, action, isExternalOrigin, args, execCtx);
    }

    const name = asNonEmptyString(args["name"]);
    if (!name) {
      return yield* failFatal(execCtx, "missing_extension_name", `操作 ${action} 缺少必填参数 name。`, { action });
    }
    if (action === "delete") {
      return yield* handleDeleteAction(deps, ctx, extMgr, isExternalOrigin, name, execCtx);
    }
    if (action === "reload") {
      const extension = await extMgr.reloadExtension(name);
      return yield* emitJsonResult(execCtx, { ok: true, action: "reload", extension });
    }
    if (action === "rollback") {
      const rawRev = args["revision"];
      if (typeof rawRev !== "number" || !Number.isInteger(rawRev) || rawRev < 1) {
        return yield* failFatal(execCtx, "invalid_revision", "操作 rollback 必须提供正整数参数 revision。", {
          action: "rollback",
          name,
        });
      }
      const res = await extMgr.rollbackExtension(name, rawRev);
      return yield* emitJsonResult(execCtx, { ok: true, action: "rollback", ...res });
    }
    if (action === "toggle") {
      const enabled = asOptBool(args["enabled"]);
      if (enabled === undefined) {
        return yield* failFatal(execCtx, "missing_enabled", "操作 toggle 必须提供布尔参数 enabled。", {
          action: "toggle",
          name,
        });
      }
      const extension = await extMgr.toggleExtension(name, enabled);
      return yield* emitJsonResult(execCtx, { ok: true, action: "toggle", extension });
    }
    const mode = parseMode(args["mode"]);
    if (!mode) {
      return yield* failFatal(execCtx, "invalid_mode", '操作 mode 必须提供 "standard" 或 "restricted"。', {
        action: "mode",
        name,
      });
    }
    const extension = extMgr.setExtensionMode(name, mode);
    return yield* emitJsonResult(execCtx, { ok: true, action: "mode", extension });
  } catch (err) {
    return yield* failCaught(execCtx, err, { action });
  }
}

/** Builds the `world_extension` zero-dependency ESM extension lifecycle tool. */
export function buildExtensionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  return {
    name: "world_extension",
    definition: {
      name: "world_extension",
      permission: "rw",
      description:
        "管理 World 零依赖 ESM 扩展插件（指令 /签到、关键词零 Token 回复、入群欢迎、定时汇总、出站脱敏等）：支持 list、templates、scaffold、read、save、dry_run、reload、rollback、toggle、mode、delete、commands、kv。" +
        "内置 3 级自改安全守卫：普通群友仅允许只读与 dry_run；电脑端主人 save/scaffold 自动执行 node --check 语法校验、热加载并立即 dry_run 验证；外部 IM 会话触发 save/scaffold/delete 时自动校验并提交 extension_write 本机审批，待主人在「待处理中心」确认 Diff 与试运行结果后生效。\n" +
        "Manage zero-dependency ESM World Extensions (custom slash commands, 0-token replies, member welcome, schedules, outbound filters). Actions: list, templates, scaffold, read, save, dry_run, reload, rollback, toggle, mode, delete, commands, kv. Enforces 3-tier self-modification guard: local_desktop saves, syntax-checks, hot-reloads, and auto-dry-runs; external IM chats raise an extension_write approval with dry-run preview; untrusted_member is restricted to read-only actions.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp("Extension operation / 扩展操作类型", [
            "list",
            "templates",
            "scaffold",
            "read",
            "save",
            "dry_run",
            "reload",
            "rollback",
            "toggle",
            "mode",
            "delete",
            "commands",
            "kv",
          ]),
          name: strProp("Extension slug name (letters/digits/-/_; required for scaffold/read/save/dry_run/reload/rollback/toggle/mode/delete/kv) / 扩展唯一名称"),
          templateId: strProp("Built-in template ID for scaffold / 模板 ID", [
            "point-checkin",
            "keyword-reply",
            "member-welcome",
            "scheduled-digest",
          ]),
          sourceCode: strProp("Full ESM .mjs extension source code for save / 完整 ESM 源码"),
          content: strProp("Alias of sourceCode / sourceCode 别名"),
          scopeKey: strProp('Target scopeKey or "*" wildcard (default "*") / 生效空间或筛选空间'),
          scope_key: strProp("Alias of scopeKey / scopeKey 别名"),
          title: strProp("Human-readable extension title / 扩展展示标题"),
          description: strProp("Extension description / 扩展功能说明"),
          mode: strProp('Execution network mode: "standard" or "restricted" (no outbound fetch) / 运行模式', [
            "standard",
            "restricted",
          ]),
          enabled: boolProp("Enable or disable extension / 是否启用"),
          note: strProp("Optional revision note / 版本备注"),
          revision: numProp("Target revision number (positive integer) for rollback / 回滚目标版本号"),
          prefix: strProp("Optional key prefix filter for kv / KV 键前缀筛选"),
          limit: numProp("Optional max entry count for kv / 返回条数上限"),
          dryRunText: strProp("Optional message/command text to immediately dry-run after save/scaffold or in dry_run / 试运行触发文本（如 '/签到'）"),
          text: strProp("Optional inbound text for dry_run / 试运行消息文本"),
          kind: strProp("Optional WorldEvent kind for dry_run / 试运行事件类型", [
            "message",
            "notice",
            "reaction",
            "interaction",
            "schedule",
          ]),
          subType: strProp("Optional WorldEvent subType for dry_run (e.g. member_join, text) / 试运行事件子类型"),
          platform: strProp("Optional platform for dry_run / 试运行平台"),
          chatKind: strProp("Optional chatKind for dry_run (group|private) / 试运行会话类型", ["group", "private"]),
          senderId: strProp("Optional senderId for dry_run / 试运行发送者 ID"),
          senderLabel: strProp("Optional senderLabel for dry_run / 试运行发送者昵称"),
          senderTrustTier: strProp("Optional senderTrustTier for dry_run / 试运行发送者信任级别", [
            "local_desktop",
            "trusted_controller",
            "untrusted_member",
          ]),
          mentioned: boolProp("Optional mentioned flag for dry_run / 试运行是否 @ 机器人"),
          scheduleId: strProp("Optional schedule ID to trigger onSchedule in dry_run / 试运行定时任务 ID"),
          outboundText: strProp("Optional outbound reply text to test onBeforeSend in dry_run / 试运行出站消息文本"),
          testEvent: objProp("Optional structured WorldExtensionDryRunInput object for dry_run or post-save verification / 试运行事件对象"),
        },
        additionalProperties: false,
      },
    },
    execute(args, execCtx) {
      return executeExtensionTool(deps, ctx, args, execCtx);
    },
  };
}
