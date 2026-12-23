/**
 * World Extension Runtime Agent Tool (`world_extension`) — L5.
 *
 * Lets Penguin AI list, inspect, scaffold, write (Level 1 single-file & Level 2
 * multi-file directory packages), edit package files, read/update per-scope configs,
 * inspect runtime data files, dry-run, hot-reload, rollback, toggle, isolate, and
 * manage zero-dependency ESM World Extensions with a strict 3-tier self-modification guard:
 * - `untrusted_member`: blocked by HostToolGuard & in-tool guard on all write actions.
 * - `local_desktop`: saves, syntax-checks (`node --check`), hot-reloads, and runs an
 *   automatic zero-side-effect dry-run so the AI verifies its code immediately.
 * - external chat (`trusted_controller` / non-`local_desktop`): syntax-checks and
 *   dry-runs candidate code in isolation, then raises an `extension_write` local
 *   approval so the human owner reviews Diff + Dry-Run before activation.
 *
 * Strict DAG rule: imports only `node:*`, L0 (`../shared/`), L4 (`../engine/`),
 * `./tool-guard.js`, and `./tool-defs-extensions-pkg.js`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import type { WorldExtensionManager } from "../engine/extension-manager.js";
import {
  buildExtensionCapabilitiesReport,
  installCuratedPack,
  listCuratedPacks,
} from "../engine/extension-packs.js";
import { collectNonAsciiCommandWarnings } from "../engine/extension-security.js";
import { renderExtensionTemplate } from "../engine/extension-templates.js";
import type {
  WorldExtensionMode,
  WorldExtensionRunInput,
  WorldExtensionRunResult,
  WorldExtensionVersionBump,
  WorldSessionTriggerOrigin,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  boolProp,
  denyUntrusted,
  emitJsonResult,
  failCaught,
  failFatal,
  numProp,
  objProp,
  READ_ONLY_EXTENSION_ACTIONS,
  resolveRequestedBy,
  resolveTriggerOrigin,
  stripUndefined,
  strProp,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";
import {
  buildApprovalPreview,
  buildAutoDryRunInput,
  dryRunCandidateSource,
  executeExtensionPkgReadAction,
  handleExportBundleAction,
  handleImportBundleAction,
  handleInspectImportAction,
  handleSavePackageAction,
  handleSetConfigAction,
  handleSetScopePolicyAction,
  handleWriteFileAction,
  parseDryRunInput,
  parseMode,
} from "./tool-defs-extensions-pkg.js";

const EXTENSION_ACTIONS = [
  "capabilities",
  "packs",
  "install_pack",
  "export_bundle",
  "inspect_import",
  "import_bundle",
  "logs",
  "revisions",
  "list",
  "templates",
  "scaffold",
  "read",
  "save",
  "save_package",
  "list_files",
  "read_file",
  "write_file",
  "get_config",
  "set_config",
  "set_scope_policy",
  "data_files",
  "dry_run",
  "run",
  "reload",
  "rollback",
  "toggle",
  "mode",
  "delete",
  "commands",
  "kv",
] as const;

const VALID_EXTENSION_ACTIONS = new Set<string>(EXTENSION_ACTIONS);

type ExtensionRunCapableController = {
  runExtensionCommand?: (
    input: WorldExtensionRunInput,
  ) => Promise<WorldExtensionRunResult> | WorldExtensionRunResult;
};

function resolveSessionBoundScopeKey(
  deps: WorldAgentToolsDeps,
  sessionId?: string,
): string | undefined {
  if (!sessionId) return undefined;
  const bindings = deps.worldState.listBindings();
  const match =
    bindings.find((b) => b.enabled && b.sessionId === sessionId) ??
    bindings.find((b) => b.sessionId === sessionId);
  return match?.scopeKey;
}

async function* handleRunExtensionAction(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  trigger: WorldSessionTriggerOrigin,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const runner = (deps.controller as ExtensionRunCapableController).runExtensionCommand;
  if (!runner) {
    return yield* failFatal(
      execCtx,
      "extension_run_unavailable",
      "当前运行时未启用扩展指令代执行通道（runExtensionCommand）。",
      { action: "run" },
    );
  }

  const requestedScopeKey =
    asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
  const originScopeKey = asNonEmptyString(trigger.scopeKey);

  // CRITICAL ZERO-PRIVILEGE-ESCALATION IDENTITY INHERITANCE:
  // Never accept senderTrustTier / senderId / senderLabel from LLM tool arguments.
  // Always derive caller identity exclusively from `resolveTriggerOrigin`.
  const isLocalDesktop = trigger.tier === "local_desktop";
  const senderTrustTier = isLocalDesktop ? "local_desktop" : trigger.tier;
  const senderId = isLocalDesktop ? "local_desktop" : asNonEmptyString(trigger.senderId);
  const senderLabel = isLocalDesktop ? "桌面主人" : asNonEmptyString(trigger.senderLabel);

  if (senderTrustTier === "untrusted_member") {
    if (!originScopeKey || (requestedScopeKey && requestedScopeKey !== originScopeKey)) {
      const msg =
        "安全边界拦截：普通群成员仅允许在当前触发群空间内代执行扩展指令，严禁跨群调用。";
      return yield* emitJsonResult(execCtx, {
        ok: false,
        action: "run",
        scopeKey: requestedScopeKey ?? originScopeKey ?? "",
        durationMs: 0,
        delivered: false,
        code: "cross_scope_denied",
        errorCode: "cross_scope_denied",
        error: msg,
        reason: msg,
      });
    }
  }

  const scopeKey =
    senderTrustTier === "untrusted_member"
      ? originScopeKey!
      : requestedScopeKey ??
        originScopeKey ??
        resolveSessionBoundScopeKey(deps, ctx.sessionId) ??
        "";

  const runInput: WorldExtensionRunInput = stripUndefined({
    commandText: asNonEmptyString(args["commandText"]),
    command: asNonEmptyString(args["command"]),
    args: typeof args["args"] === "string" ? args["args"] : undefined,
    name: asNonEmptyString(args["name"]),
    scopeKey,
    senderId,
    senderLabel,
    senderTrustTier,
    deliver: asOptBool(args["deliver"]) ?? false,
  });

  const result = await runner.call(deps.controller, runInput);
  return yield* emitJsonResult(execCtx, {
    ...result,
    ...(result.action ? {} : { action: "run" }),
  });
}

function collectRuntimeAccountStatuses(deps: WorldAgentToolsDeps) {
  try {
    const status = deps.controller.status?.();
    const receivers = status?.activeReceivers ?? [];
    return receivers.map((r) => ({
      platform: r.platform,
      status: r.transportState ?? r.connection,
      connected:
        r.transportState === "connected" ||
        r.connection === "connected" ||
        r.connection === "online",
    }));
  } catch {
    return [];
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
  const rawBump = asNonEmptyString(args["bumpVersion"]);
  const bumpVersion: WorldExtensionVersionBump | undefined =
    rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;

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
      bumpVersion,
      source: "ai" as const,
    }),
  );
  const autoInput = buildAutoDryRunInput(saved.extension, args);
  const dryRun = autoInput ? await extMgr.dryRunExtension(saved.extension.name, autoInput) : undefined;
  const warnings = collectNonAsciiCommandWarnings(saved.extension.manifest.commands).map((w) => w.message);
  const versionHint = !note
    ? "建议在修改扩展时提供中文 note（变更日志）并按需传入 bumpVersion('patch'|'minor'|'major')，方便用户在「版本对比」中清晰查看演进历史。"
    : undefined;
  return yield* emitJsonResult(
    execCtx,
    stripUndefined({
      ok: true,
      action: "save",
      extension: saved.extension,
      revision: saved.revision,
      version: saved.extension.manifest.version,
      changedFiles: saved.revision.changedFiles,
      dryRun,
      warnings: warnings.length > 0 ? warnings : undefined,
      versionHint,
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

async function* handleReadRevisionsAction(
  extMgr: WorldExtensionManager,
  name: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const ext = extMgr.findExtension(name);
  if (!ext) {
    return yield* failFatal(execCtx, "extension_not_found", `未找到名为「${name}」的扩展插件。`, {
      action: "revisions",
      name,
    });
  }
  const rawLimit = args["limit"];
  const limit =
    typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(50, rawLimit)
      : 20;
  const revisions = extMgr.listRevisions(ext.name, limit).map((r) => ({
    revision: r.revision,
    ...(r.version ? { version: r.version } : {}),
    sha256: r.contentSha256.slice(0, 12),
    ...(r.note ? { note: r.note } : {}),
    source: r.source,
    status: r.status,
    ...(r.changedFiles ? { changedFiles: r.changedFiles } : {}),
    ...(r.files ? { fileCount: Object.keys(r.files).length } : {}),
    createdAt: r.createdAt,
  }));
  return yield* emitJsonResult(execCtx, {
    ok: true,
    action: "revisions",
    name: ext.name,
    version: ext.manifest.version,
    activeRevision: ext.activeRevision,
    count: revisions.length,
    revisions,
  });
}

async function* executeExtensionReadAction(
  deps: WorldAgentToolsDeps,
  extMgr: WorldExtensionManager,
  action: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  if (action === "capabilities") {
    const capabilities = buildExtensionCapabilitiesReport({
      extMgr,
      listAccounts: () => collectRuntimeAccountStatuses(deps),
    });
    return yield* emitJsonResult(execCtx, { ok: true, action: "capabilities", capabilities });
  }
  if (action === "packs") {
    const packs = listCuratedPacks(extMgr);
    return yield* emitJsonResult(execCtx, { ok: true, action: "packs", count: packs.length, packs });
  }
  if (action === "export_bundle") {
    return yield* handleExportBundleAction(extMgr, args, execCtx);
  }
  if (action === "inspect_import") {
    return yield* handleInspectImportAction(extMgr, args, execCtx);
  }
  if (
    action === "list_files" ||
    action === "read_file" ||
    action === "get_config" ||
    action === "data_files"
  ) {
    return yield* executeExtensionPkgReadAction(deps, extMgr, action, args, execCtx);
  }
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
  if (action === "logs") {
    const rawLimit = args["limit"];
    const limit =
      typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(200, rawLimit)
        : undefined;
    const logs = extMgr.listExtensionLogs(name, limit);
    const stats = extMgr.getExtensionLogStats(name);
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "logs",
      name,
      count: logs.length,
      logs,
      stats,
    });
  }
  if (action === "revisions") {
    return yield* handleReadRevisionsAction(extMgr, name, args, execCtx);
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
      '参数 action 必须为 "capabilities"、"packs"、"install_pack"、"export_bundle"、"inspect_import"、"import_bundle"、"logs"、"revisions"、"list"、"templates"、"scaffold"、"read"、"save"、"save_package"、"list_files"、"read_file"、"write_file"、"get_config"、"set_config"、"set_scope_policy"、"data_files"、"dry_run"、"run"、"reload"、"rollback"、"toggle"、"mode"、"delete"、"commands" 或 "kv" 之一。',
    );
  }

  const trigger = resolveTriggerOrigin(deps.controller, ctx.sessionId);
  if (
    !READ_ONLY_EXTENSION_ACTIONS.has(action) &&
    action !== "run" &&
    trigger.tier === "untrusted_member"
  ) {
    return yield* denyUntrusted(
      execCtx,
      trigger.tier,
      `权限不足：当前消息来自未授权的普通群成员，严禁执行扩展代码写入或变更操作（world_extension ${action}）。请由获授权的可信主人审批或在电脑端操作。`,
      { action },
    );
  }

  if (action === "run") {
    try {
      return yield* handleRunExtensionAction(deps, ctx, trigger, args, execCtx);
    } catch (err) {
      return yield* failCaught(execCtx, err, { action });
    }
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
      return yield* executeExtensionReadAction(deps, extMgr, action, args, execCtx);
    }

    if (action === "install_pack") {
      const packId = asNonEmptyString(args["packId"]) ?? asNonEmptyString(args["name"]);
      if (!packId) {
        return yield* failFatal(execCtx, "missing_pack_id", "操作 install_pack 缺少必填参数 packId。", {
          action: "install_pack",
        });
      }
      const scopeKey = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
      const overwrite = asOptBool(args["overwrite"]);
      const installed = await installCuratedPack(
        extMgr,
        packId,
        stripUndefined({ scopeKey, overwrite }),
      );
      return yield* emitJsonResult(execCtx, { action: "install_pack", ...installed });
    }

    const trustedAutoApprove =
      trigger.tier === "trusted_controller" &&
      deps.controller.getGlobalSettings?.().trustedAutoApprove === true;
    const isExternalOrigin = trigger.tier !== "local_desktop" && !trustedAutoApprove;
    if (action === "import_bundle") {
      return yield* handleImportBundleAction(deps, ctx, extMgr, isExternalOrigin, args, execCtx);
    }
    if (action === "save" || action === "scaffold") {
      return yield* handleSaveOrScaffold(deps, ctx, extMgr, action, isExternalOrigin, args, execCtx);
    }
    if (action === "save_package") {
      return yield* handleSavePackageAction(deps, ctx, extMgr, isExternalOrigin, args, execCtx);
    }
    if (action === "write_file") {
      return yield* handleWriteFileAction(deps, ctx, extMgr, isExternalOrigin, args, execCtx);
    }
    if (action === "set_config") {
      return yield* handleSetConfigAction(deps, extMgr, args, execCtx);
    }
    if (action === "set_scope_policy") {
      return yield* handleSetScopePolicyAction(extMgr, args, execCtx);
    }

    const name = asNonEmptyString(args["name"]);
    if (!name) {
      return yield* failFatal(execCtx, "missing_extension_name", `操作 ${action} 缺少必填参数 name。`, { action });
    }
    if (action === "delete") {
      return yield* handleDeleteAction(deps, ctx, extMgr, isExternalOrigin, name, execCtx);
    }
    if (action === "reload") {
      const note = asNonEmptyString(args["note"]);
      const rawBump = asNonEmptyString(args["bumpVersion"]);
      const bumpVersion: WorldExtensionVersionBump | undefined =
        rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;
      const extension = await extMgr.reloadExtension(name, stripUndefined({ note, bumpVersion, source: "ai" as const }));
      const activeRev = extMgr.listRevisions(extension.name, 1)[0];
      return yield* emitJsonResult(execCtx, stripUndefined({ ok: true, action: "reload", extension, version: extension.manifest.version, activeRevision: extension.activeRevision, changedFiles: activeRev?.changedFiles }));
    }
    if (action === "rollback") {
      const rawRev = args["revision"];
      if (typeof rawRev !== "number" || !Number.isInteger(rawRev) || rawRev < 1) {
        return yield* failFatal(execCtx, "invalid_revision", "操作 rollback 必须提供正整数参数 revision。", { action: "rollback", name });
      }
      const res = await extMgr.rollbackExtension(name, rawRev);
      return yield* emitJsonResult(execCtx, { ok: true, action: "rollback", ...res });
    }
    if (action === "toggle") {
      const enabled = asOptBool(args["enabled"]);
      if (enabled === undefined) {
        return yield* failFatal(execCtx, "missing_enabled", "操作 toggle 必须提供布尔参数 enabled。", { action: "toggle", name });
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

const EXTENSION_TOOL_DEFINITION: BuiltinTool["definition"] = {
  name: "world_extension",
  permission: "rw",
  description:
    "开发或推荐 IM 扩展插件前，第一步务必先调用 action='capabilities' 一次性获取全部钩子、ctx 原语、在线平台真实动作矩阵与内置精选包清单！" +
    "管理 World 零依赖 ESM 扩展插件（Level 1 单文件与 Level 2 分层目录包：manifest.json + index.mjs + lib/* + SKILL.md + templates/*）：支持 capabilities、packs、install_pack、export_bundle（隐私剥离导出 .wext.json/.zip）、inspect_import（零执行静态安全预检）、import_bundle（受限模式软着陆安全导入）、logs（含 stats 汇总）、revisions（查看整包快照历史、语义版本号与变更日志）、list、templates、scaffold、read、save、save_package、list_files、read_file、write_file、get_config、set_config、set_scope_policy（按群白名单/黑名单启停）、data_files、dry_run（支持 steps 多步连续状态试跑 + mockSessionText + mockAttachment + buttonId）、run（按真实触发身份自然语言代执行已启用扩展指令，支持 deliver=true 直投并返回 NO_REPLY 提示）、reload、rollback（整包回滚）、toggle、mode、delete、commands、kv。迭代已有插件时务必通过 write_file/save/save_package/reload 并携带清晰的中文变更说明 note 与按需 bumpVersion（patch|minor|major），不要绕过工具直接 edit_file。" +
    "内置 3 级自改安全守卫：普通群友仅允许只读、dry_run 及本群内 anyone 权限指令的 run 代执行（禁止跨群与提权）；电脑端主人与可信主人可一键 install_pack 安装官方精选包；电脑端主人 save/save_package/scaffold/write_file 自动执行语法校验、热加载并立即 dry_run 验证；外部 IM 会话触发自定义代码写入/删除时自动校验并提交 extension_write 本机审批，待主人在「待处理中心」确认后生效。\n" +
    "FIRST STEP before recommending or building any IM extension: ALWAYS call action='capabilities' to inspect all 6 lifecycle hooks, flat ctx primitives, live platform action matrix, and bundled curated packs (group-digest, feed-catcher, room-sense, point-checkin). Prefer install_pack (3s) when a curated pack fits; use save_package + multi-step dry_run (steps + mockSessionText) for tailored extensions. Enforces 3-tier self-modification guard.",
  parameters: {
    type: "object",
    required: ["action"],
    properties: {
      action: strProp("Extension operation / 扩展操作类型", EXTENSION_ACTIONS),
      name: strProp("Extension slug name (or optional disambiguator for action='run') / 扩展唯一名称（run 时可选用于消歧）"),
      commandText: strProp("Full slash command string for action='run' (e.g. '/群梳理 48' or '/签到') / 代执行的完整指令文本"),
      command: strProp("Command verb without leading slash (optional alternative to commandText) for action='run' / 代执行的指令名（可选）"),
      args: strProp("Optional argument string paired with command for action='run' / 代执行指令参数字符串（可选）"),
      deliver: boolProp("For action='run': when true, delivers reply/attachments/buttons directly to scopeKey and returns a NO_REPLY hint (default false) / 为 true 时直投目标空间并返回 NO_REPLY 提示"),
      packId: strProp("Curated bundled pack ID for install_pack (group-digest, feed-catcher, room-sense, point-checkin) / 内置精选包 ID"),
      format: strProp('Export bundle format for export_bundle: "json" (.wext.json) or "zip" (base64 .zip) / 分享包导出格式', ["json", "zip"]),
      bundle: objProp("Parsed world-ext-bundle@1 JSON object for inspect_import / import_bundle / 扩展分享包 JSON 对象"),
      jsonText: strProp("Raw .wext.json text for inspect_import / import_bundle / 原始 .wext.json 文本"),
      zipBase64: strProp("Base64-encoded .zip archive for inspect_import / import_bundle / Base64 编码的 .zip 扩展包"),
      url: strProp("Remote HTTPS .wext.json / .zip or GitHub directory tree URL for inspect_import / import_bundle / 远程扩展分享包链接"),
      initialScopes: {
        type: "array" as const,
        items: { type: "string" as const },
        description: "Optional initial scopeKey whitelist for import_bundle (defaults to empty array for restricted soft-landing) / 导入后初始白名单群空间",
      },
      overwrite: boolProp("Whether install_pack or import_bundle overwrites an existing extension with the same name (default false) / 安装或导入时是否覆盖同名扩展"),
      templateId: strProp("Built-in template ID for scaffold / 模板 ID", ["point-checkin", "keyword-reply", "member-welcome", "scheduled-digest"]),
      sourceCode: strProp("Full ESM .mjs extension source code for save / 完整 ESM 源码"),
      content: strProp("File UTF-8 content for write_file or alias of sourceCode / 文件内容或源码别名"),
      files: objProp("Map of package-relative paths to UTF-8 contents for save_package (e.g. manifest.json, index.mjs, lib/stats.mjs, SKILL.md) / 目录包文件映射"),
      manifest: objProp("Optional manifest.json object for save_package / 目录包 manifest 对象"),
      skillMd: strProp("Optional SKILL.md prompt file content for save_package / 目录包 SKILL.md 内容"),
      relPath: strProp("Package-relative or data-relative path for read_file, write_file, or data_files / 相对文件路径"),
      config: objProp("Config patch key-value object for set_config / 扩展配置补丁对象"),
      scopePolicy: objProp('Per-scope allow/deny policy for set_scope_policy ({ mode: "all" | "only" | "except", scopes: string[] }) / 按群白名单或黑名单作用域策略'),
      scopeKey: strProp('Target scopeKey or "*" wildcard (default "*") / 生效空间或筛选空间'),
      scope_key: strProp("Alias of scopeKey / scopeKey 别名"),
      title: strProp("Human-readable extension title / 扩展展示标题"),
      description: strProp("Extension description / 扩展功能说明"),
      mode: strProp('Execution network mode: "standard" or "restricted" (no outbound fetch) / 运行模式', ["standard", "restricted"]),
      enabled: boolProp("Enable or disable extension / 是否启用"),
      note: strProp("Human-readable changelog summary for save / save_package / write_file / reload / 变更日志说明（将展示在版本对比与快照历史中）"),
      bumpVersion: strProp('Optional semver increment for save / save_package / write_file / reload ("patch" | "minor" | "major") / 可选语义版本号自动递增', ["patch", "minor", "major"]),
      revision: numProp("Target revision number (positive integer) for rollback / 回滚目标版本号"),
      prefix: strProp("Optional key/path prefix filter for kv or data_files / 键或路径前缀筛选"),
      limit: numProp("Optional max entry count for kv / 返回条数上限"),
      dryRunText: strProp("Optional message/command text to immediately dry-run after save/save_package/scaffold or in dry_run / 试运行触发文本（如 '/签到'）"),
      text: strProp("Optional inbound text for dry_run / 试运行消息文本"),
      kind: strProp("Optional WorldEvent kind for dry_run / 试运行事件类型", ["message", "notice", "reaction", "interaction", "schedule"]),
      subType: strProp("Optional WorldEvent subType for dry_run (e.g. member_join, text) / 试运行事件子类型"),
      platform: strProp("Optional platform for dry_run / 试运行平台"),
      chatKind: strProp("Optional chatKind for dry_run (group|private) / 试运行会话类型", ["group", "private"]),
      senderId: strProp("Optional senderId for dry_run / 试运行发送者 ID"),
      senderLabel: strProp("Optional senderLabel for dry_run / 试运行发送者昵称"),
      senderTrustTier: strProp("Optional senderTrustTier for dry_run / 试运行发送者信任级别", ["local_desktop", "trusted_controller", "untrusted_member"]),
      mentioned: boolProp("Optional mentioned flag for dry_run / 试运行是否 @ 机器人"),
      scheduleId: strProp("Optional schedule ID to trigger onSchedule in dry_run / 试运行定时任务 ID"),
      outboundText: strProp("Optional outbound reply text to test onBeforeSend in dry_run / 试运行出站消息文本"),
      mockSessionText: strProp("Optional mocked AI output text returned by ctx.session.run during dry_run / dry_run 时模拟 ctx.session.run 返回的文本"),
      buttonId: strProp("Optional wext: button callback ID for interaction dry_run / 试运行原生按钮回调 ID"),
      targetMessageId: strProp("Optional targetMessageId for reaction/interaction dry_run / 试运行目标消息 ID"),
      rawMeta: objProp("Optional rawMeta payload for dry_run / 试运行附加元数据对象"),
      mockAttachment: objProp("Optional mocked inbound attachment for dry_run ({ fileName?, mimeType?, content?, localPath? }) / dry_run 模拟多模态附件对象"),
      steps: {
        type: "array" as const,
        items: { type: "object" as const },
        description: "Optional ordered list of dry-run step inputs for stateful multi-step dry_run verification / 多步连续试运行事件序列",
      },
      testEvent: objProp("Optional structured WorldExtensionDryRunInput object for dry_run or post-save verification / 试运行事件对象"),
    },
    additionalProperties: false,
  },
};

/** Builds the `world_extension` zero-dependency ESM extension lifecycle tool. */
export function buildExtensionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  return {
    name: "world_extension",
    definition: EXTENSION_TOOL_DEFINITION,
    execute(args, execCtx) {
      return executeExtensionTool(deps, ctx, args, execCtx);
    },
  };
}
