/**
 * World Extension Natural-Language Proxy Runner & Cache-Friendly Hint Tracker (C38).
 *
 * Strict DAG: imports ONLY `node:crypto`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./command-registry.js`, `./extension-governance.js`, `./extension-manager.js`,
 * `./extension-pipeline.js`, and `./runtime-bridge.js`.
 */
import { createHash, randomUUID } from "node:crypto";
import type { WorldState } from "../storage/index.js";
import type {
  WorldActivityEntry, WorldBindingRecord, WorldChatKind, WorldEvent,
  WorldExtensionDecision, WorldExtensionRecord, WorldExtensionReplyFile,
  WorldExtensionRunInput, WorldExtensionRunResult, WorldOutboundButton,
  WorldOutboxReceipt, WorldParsedCommandCall, WorldRegisteredCommandInfo, WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import type { WorldCommandRegistry } from "./command-registry.js";
import { buildRuntimeLogEntry, matchesExtensionScope } from "./extension-governance.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { mapReplyButtons } from "./extension-pipeline.js";
import {
  isWorldPlatform, parseScopeKey, safeActivityPreview,
  type ActivityRecordInput, type DeliverOutboundArgs, type ParsedScopeKey, type WorldProactiveSendAttachment,
} from "./runtime-bridge.js";

const DELIVERED_NO_REPLY_HINT = "已直接投递至目标空间，若无需补充说明请直接回复 NO_REPLY 避免重复发送。";
const MAX_HINT_TRACKER_ENTRIES = 500;
const MAX_HINT_COMMANDS = 12;

export interface ExtensionRunnerHost {
  worldState: WorldState;
  extensionManager: WorldExtensionManager;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
}

function buildNormalizedCommandText(input: WorldExtensionRunInput): string | null {
  const rawFull = typeof input.commandText === "string" ? input.commandText.trim() : "";
  if (rawFull) return rawFull.startsWith("/") ? rawFull : `/${rawFull}`;
  const rawCmd = typeof input.command === "string" ? input.command.trim().replace(/^\/+/, "") : "";
  if (!rawCmd) return null;
  const rawArgs = typeof input.args === "string" ? input.args.trim() : "";
  return rawArgs ? `/${rawCmd} ${rawArgs}` : `/${rawCmd}`;
}

function parseConcreteScopeKey(rawScopeKey: string): { scopeKey: string; parsed: ParsedScopeKey } | null {
  const scopeKey = typeof rawScopeKey === "string" ? rawScopeKey.trim() : "";
  if (!scopeKey || scopeKey === "*" || scopeKey.includes("*")) return null;
  const parts = scopeKey.split("/").filter(Boolean);
  const prefix = parts[0];
  if (!isWorldPlatform(prefix) || parts.length < 3) return null;
  const parsed = parseScopeKey(scopeKey, prefix);
  return parsed.chatId ? { scopeKey, parsed } : null;
}

function buildSyntheticRunBinding(scopeKey: string, parsed: ParsedScopeKey, nowMs: number): WorldBindingRecord {
  const nowIso = new Date(nowMs).toISOString();
  return {
    name: `extension-run:${parsed.platform}:${parsed.botId}`, scopeKey, sessionId: "world_extension",
    botId: parsed.botId, platform: parsed.platform, chatKind: parsed.chatKind, chatLabel: parsed.chatId,
    on: "all", observe: false, back: "reply", emit: "final", split: false, markdown: true,
    retainHistory: false, enabled: true, createdAt: nowIso, updatedAt: nowIso,
  };
}

function mapResultFiles(
  rawFiles?: readonly WorldExtensionReplyFile[],
  resolved?: readonly WorldProactiveSendAttachment[],
): WorldExtensionRunResult["files"] {
  if (resolved && resolved.length > 0) {
    return resolved.map((att, idx) => {
      const raw = rawFiles?.[idx];
      return {
        ...(att.fileName ?? raw?.name ? { name: att.fileName ?? raw?.name } : {}),
        ...(raw?.dataFile ? { dataFile: raw.dataFile } : {}),
        ...(att.filePath ? { filePath: att.filePath } : {}),
        ...(att.mimeType ?? raw?.mimeType ? { mimeType: att.mimeType ?? raw?.mimeType } : {}),
      };
    });
  }
  return rawFiles?.length
    ? rawFiles.map((f) => ({
        ...(f.name ? { name: f.name } : {}), ...(f.dataFile ? { dataFile: f.dataFile } : {}),
        ...(f.path ? { filePath: f.path } : {}), ...(f.mimeType ? { mimeType: f.mimeType } : {}),
      }))
    : undefined;
}

function failRunResult(
  scopeKey: string, errorCode: string, error: string,
  extra?: { extName?: string; command?: string; durationMs?: number },
): WorldExtensionRunResult {
  return {
    ok: false, ...(extra?.extName ? { extName: extra.extName } : {}), ...(extra?.command ? { command: extra.command } : {}),
    scopeKey, durationMs: extra?.durationMs ?? 0, delivered: false, errorCode, error,
  };
}

function resolveTargetExtensionAndSpec(
  manager: WorldExtensionManager, registry: WorldCommandRegistry, scopeKey: string,
  spec: WorldRegisteredCommandInfo, call: WorldParsedCommandCall, requestedName?: string,
): { ext: WorldExtensionRecord; spec: WorldRegisteredCommandInfo } | { error: WorldExtensionRunResult } {
  let resolvedSpec = spec;
  const reqName = requestedName?.trim();
  if (reqName && resolvedSpec.extensionName !== reqName) {
    const disambiguated = registry.listCommands(scopeKey).find(
      (c) => c.source === "extension" && c.extensionName === reqName && (c.name === call.name || c.aliases.includes(call.name)),
    );
    if (!disambiguated) {
      return { error: failRunResult(scopeKey, "extension_command_mismatch", `扩展「${reqName}」未在当前空间注册指令 /${call.rawVerb}。`, { extName: reqName, command: resolvedSpec.name }) };
    }
    resolvedSpec = disambiguated;
  }
  const extName = resolvedSpec.extensionName;
  const ext = extName ? manager.findExtension(extName) : null;
  if (!ext || !ext.enabled || ext.status === "tripped" || ext.status === "disabled") {
    return { error: failRunResult(scopeKey, "extension_unavailable", `扩展「${extName ?? "unknown"}」当前未启用或已熔断，无法执行指令。`, { ...(extName ? { extName } : {}), command: resolvedSpec.name }) };
  }
  if (!matchesExtensionScope(ext, scopeKey)) {
    return { error: failRunResult(scopeKey, "scope_not_allowed", `扩展「${ext.name}」作用域策略不允许在当前空间执行。`, { extName: ext.name, command: resolvedSpec.name }) };
  }
  return { ext, spec: resolvedSpec };
}

async function handleBuiltinHelpCommand(
  host: ExtensionRunnerHost, registry: WorldCommandRegistry, scopeKey: string,
  parsed: ParsedScopeKey, primary: WorldBindingRecord | undefined, deliver: boolean,
): Promise<WorldExtensionRunResult> {
  const startedAt = Date.now();
  const text = registry.formatHelpMessage(scopeKey);
  if (!deliver) {
    return { ok: true, command: "help", scopeKey, action: "reply", text, markdown: true, durationMs: 0, delivered: false };
  }
  const binding = primary ?? buildSyntheticRunBinding(scopeKey, parsed, host.now());
  const receipt = await host.deliverOutbound({
    binding, chatId: parsed.chatId, ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    text, markdown: true, activitySummary: `已代执行 /help 指令（${binding.chatLabel}）`,
  });
  return {
    ok: true, command: "help", scopeKey, action: "reply", text, markdown: true,
    durationMs: Math.max(0, Date.now() - startedAt), delivered: true, receiptId: receipt.id, hint: DELIVERED_NO_REPLY_HINT,
  };
}

async function finalizeCommandDecision(args: {
  host: ExtensionRunnerHost; ext: WorldExtensionRecord; commandName: string; scopeKey: string;
  parsed: ParsedScopeKey; primary?: WorldBindingRecord; decision: WorldExtensionDecision;
  durationMs: number; deliver: boolean;
}): Promise<WorldExtensionRunResult> {
  const { host, ext, commandName, scopeKey, parsed, primary, decision, durationMs, deliver } = args;
  const isReply = decision.action === "reply";
  const markdown = isReply ? (decision.markdown ?? primary?.markdown ?? true) : undefined;
  const buttons: WorldOutboundButton[][] | undefined = isReply ? mapReplyButtons(ext.name, decision.buttons, parsed.platform) : undefined;
  const attachments = isReply && decision.files?.length ? host.extensionManager.resolveReplyAttachments(ext.name, decision.files) : undefined;
  const files = isReply ? mapResultFiles(decision.files, attachments) : undefined;

  if (deliver && isReply) {
    const binding = primary ?? buildSyntheticRunBinding(scopeKey, parsed, host.now());
    const receipt = await host.deliverOutbound({
      binding, chatId: parsed.chatId, ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      text: decision.text, markdown: markdown ?? true,
      ...(attachments && attachments.length > 0 ? { attachments } : {}), ...(buttons ? { buttons } : {}),
      activitySummary: `AI 代执行扩展「${ext.name}」指令 /${commandName} 并已直投`,
    });
    host.recordActivity({
      kind: "extension", status: "ok", platform: parsed.platform, scopeKey, chatLabel: binding.chatLabel,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `AI 自然语言代执行扩展「${ext.name}」/${commandName}（已直投）`,
      ...(safeActivityPreview(decision.text) ? { detail: safeActivityPreview(decision.text) } : {}),
    });
    return {
      ok: true, extName: ext.name, command: commandName, scopeKey, action: "reply", text: decision.text,
      ...(markdown !== undefined ? { markdown } : {}), ...(files ? { files } : {}), ...(buttons ? { buttons } : {}),
      durationMs, delivered: true, receiptId: receipt.id, hint: DELIVERED_NO_REPLY_HINT,
    };
  }

  host.recordActivity({
    kind: "extension", status: "ok", platform: parsed.platform, scopeKey,
    ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
    summary: `AI 自然语言代执行扩展「${ext.name}」/${commandName}`,
    ...(isReply && safeActivityPreview(decision.text) ? { detail: safeActivityPreview(decision.text) } : {}),
  });
  return {
    ok: true, extName: ext.name, command: commandName, scopeKey, action: decision.action,
    ...(isReply ? { text: decision.text, ...(markdown !== undefined ? { markdown } : {}) } : {}),
    ...(files ? { files } : {}), ...(buttons ? { buttons } : {}), durationMs, delivered: false,
  };
}

/**
 * Executes an enabled extension slash command by natural-language / agent intent with
 * real caller identity preservation, scope & permission checks, runtime log persistence,
 * and optional direct outbound delivery.
 */
export async function runExtensionCommandByIntent(
  host: ExtensionRunnerHost,
  input: WorldExtensionRunInput,
): Promise<WorldExtensionRunResult> {
  const rawScope = typeof input.scopeKey === "string" ? input.scopeKey.trim() : "";
  const cmdText = buildNormalizedCommandText(input);
  if (!cmdText) return failRunResult(rawScope, "missing_command", "请提供 commandText（如 /群梳理 48）或 command 参数。");

  const parsedScope = parseConcreteScopeKey(rawScope);
  if (!parsedScope) return failRunResult(rawScope, "invalid_scope_key", "请提供具体的目标 scopeKey（不支持空值或通配符 *）。");
  const { scopeKey, parsed } = parsedScope;
  const primary = host.worldState.listBindings().find((b) => b.enabled && b.scopeKey === scopeKey);
  const manager = host.extensionManager;
  const registry = manager.getCommandRegistry();

  const match = registry.resolveCommand(cmdText, scopeKey);
  if (!match) return failRunResult(scopeKey, "command_not_found", '当前空间未找到匹配的已启用扩展指令，请先调用 world_extension(action="commands", scopeKey) 查看可用指令。');
  if (match.spec.source === "builtin") {
    if (match.spec.name === "help") return await handleBuiltinHelpCommand(host, registry, scopeKey, parsed, primary, input.deliver === true);
    return failRunResult(scopeKey, "reserved_control_command", "控制面保留指令不可通过扩展代执行，请使用对应的 World 控制工具或让用户直接发送指令。", { command: match.spec.name });
  }

  const resolved = resolveTargetExtensionAndSpec(manager, registry, scopeKey, match.spec, match.call, input.name);
  if ("error" in resolved) return resolved.error;
  const { ext, spec } = resolved;

  const chatKind: WorldChatKind = primary?.chatKind ?? parsed.chatKind;
  const senderTrustTier: WorldSenderTrustTier = input.senderTrustTier ?? "untrusted_member";
  const isTrustedOwner = senderTrustTier === "local_desktop" || senderTrustTier === "trusted_controller";
  if (!registry.checkPermission(spec, chatKind, isTrustedOwner).allowed) {
    return failRunResult(scopeKey, "permission_denied", "当前发起者无权执行该指令（需要可信管理员或私聊权限）。", { extName: ext.name, command: spec.name });
  }

  const nowMs = host.now();
  const senderId = input.senderId?.trim() || undefined;
  const senderLabel = input.senderLabel?.trim() || undefined;
  const event: WorldEvent = {
    kind: "message", subType: "slash", eventId: `extrun_${nowMs.toString(36)}_${randomUUID().slice(0, 8)}`,
    platform: parsed.platform, botId: primary?.botId ?? parsed.botId, scopeKey, chatId: parsed.chatId, chatKind,
    ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}), ...(primary?.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}), ...(senderId ? { senderId } : {}), ...(senderLabel ? { senderLabel } : {}),
    senderTrustTier, mentioned: true, text: cmdText, timestamp: new Date(nowMs).toISOString(), rawMeta: { invokedByAgent: true },
  };
  const cmdPayload = {
    command: {
      ...match.call, command: match.call.name, rawCommand: `/${match.call.rawVerb}`, scopeKey,
      platform: parsed.platform, chatKind, chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}), ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
      ...(senderId ? { senderId } : {}), ...(senderLabel ? { senderLabel } : {}), senderTrustTier,
    },
    event,
  };

  const startedAt = Date.now();
  try {
    const invokeRes = await manager.getHostForMode(ext.mode).invoke({
      name: ext.name, hook: "onCommand", payload: cmdPayload, mode: ext.mode, scopeKey, filePath: ext.filePath,
    });
    host.worldState.appendExtensionLog(buildRuntimeLogEntry({
      extName: ext.name, hook: "onCommand", scopeKey, nowMs: host.now(), durationMs: invokeRes.durationMs,
      sessionRuns: invokeRes.sessionRuns ?? 0, decision: invokeRes.decision, logs: invokeRes.logs,
      ...(invokeRes.repliedText !== undefined ? { repliedText: invokeRes.repliedText } : {}),
      ...(invokeRes.handoffPrompt !== undefined ? { handoffPrompt: invokeRes.handoffPrompt } : {}),
    }));
    return await finalizeCommandDecision({
      host, ext, commandName: spec.name, scopeKey, parsed, ...(primary ? { primary } : {}),
      decision: invokeRes.decision, durationMs: invokeRes.durationMs, deliver: input.deliver === true,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errSessions = (err as { sessionRuns?: number } | null)?.sessionRuns ?? 0;
    const durationMs = Math.max(0, Date.now() - startedAt);
    host.worldState.appendExtensionLog(buildRuntimeLogEntry({
      extName: ext.name, hook: "onCommand", scopeKey, nowMs: host.now(), durationMs, sessionRuns: errSessions, error: errMsg,
    }));
    host.recordActivity({
      kind: "extension", status: "warning", platform: parsed.platform, scopeKey,
      ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}), ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `AI 代执行扩展「${ext.name}」/${spec.name} 异常`, detail: errMsg.slice(0, 240),
    });
    return failRunResult(scopeKey, "extension_execution_error", errMsg, { extName: ext.name, command: spec.name, durationMs });
  }
}

// ---- Prompt-Cache-Friendly Per-Session Incremental Hint Tracker ----

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const IM_COLLAB_GUIDANCE =
  "IM协作准则：1) 简单对话与 1 步快查直接输出最终正文（自动原路回流，无需 world_send_message + NO_REPLY）；在即时聊天（QQ/飞书/TG/Discord，不含 GitHub 异步评论）执行多步查仓库/联网/分析任务时，第 1 个 tool_call 同一步先输出 1 句 ≤25 字自然开场短句，之后每当进入新阶段或获得关键中间发现时，也在调用下一批工具前的同一步顺手输出 1 句 ≤35 字自然进展短句（系统带防刷屏冷却自动推群，0 额外工具、0 额外轮次，无需为此回复 NO_REPLY），并为支持 description 参数的工具（如 exec_command / run_subagent）填写简短说明；仅在发本机图片/文件（attachments=[{filePath}]）或跨空间发送时调用 world_send_message（若已通过它发完最终结论再回 NO_REPLY）；2) 多文件阅读、代码审计或大规模检索等重上下文任务，优先委托隔离 subagent（如宿主支持）或 world_handover_scope(action='background')，主群会话仅保留精炼结论。";

const HINT_META_KEY = "world_session_extension_hints_v1";
const MAX_COMPACT_DESC_CHARS = 12;
const MAX_COMPACT_ASCII_DESC_CHARS = 18;
const IM_GUIDANCE_DIGEST = createHash("sha256").update(IM_COLLAB_GUIDANCE).digest("hex").slice(0, 12);

export interface SessionHintMetaStore {
  getMetaValue?(key: string): string | null;
  setMetaValue?(key: string, value: string): void;
}

/** Trims a command description into a concise label without dangling brackets or mid-word chops. */
export function formatCompactCommandDesc(raw?: string): string {
  let clean = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!clean) return "";
  clean = clean.replace(/^(?:[(（][^）)]*[)）]\s*)+/u, "").trim() || clean;
  const firstClause = clean.split(/[，,。；;（(—]/)[0]?.trim() || clean;
  const isAsciiOnly = /^[\x20-\x7E]+$/.test(firstClause);
  let sliced: string;
  if (isAsciiOnly) {
    if (firstClause.length <= MAX_COMPACT_ASCII_DESC_CHARS) {
      sliced = firstClause;
    } else {
      const cut = firstClause.slice(0, MAX_COMPACT_ASCII_DESC_CHARS);
      const lastSpace = cut.lastIndexOf(" ");
      sliced = lastSpace >= 6 ? cut.slice(0, lastSpace) : cut;
    }
  } else {
    sliced =
      firstClause.length <= MAX_COMPACT_DESC_CHARS
        ? firstClause
        : firstClause.slice(0, MAX_COMPACT_DESC_CHARS);
  }
  return sliced.replace(/[\s、，,。；;:：(（【\[「『与及或-]+$/u, "").trim();
}

/** Tracks per-`(sessionId, scopeKey)` extension command digests & once-per-session IM guidance (persisted across restarts). */
export class SessionExtensionHintTracker {
  private readonly lastDigestByKey = new Map<string, string>();
  private readonly seenGuidanceByKey = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly metaStore?: SessionHintMetaStore;
  private hydrated = false;

  constructor(maxEntries = MAX_HINT_TRACKER_ENTRIES, metaStore?: SessionHintMetaStore) {
    this.maxEntries = Math.max(16, Math.floor(maxEntries));
    this.metaStore = metaStore;
  }

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!this.metaStore?.getMetaValue) return;
    try {
      const raw = this.metaStore.getMetaValue(HINT_META_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        digests?: Record<string, string>;
        guided?: Record<string, string> | string[];
      };
      if (parsed.digests && typeof parsed.digests === "object") {
        for (const [k, v] of Object.entries(parsed.digests).slice(-this.maxEntries)) {
          if (typeof v === "string") this.lastDigestByKey.set(k, v);
        }
      }
      if (parsed.guided && typeof parsed.guided === "object" && !Array.isArray(parsed.guided)) {
        for (const [k, v] of Object.entries(parsed.guided).slice(-this.maxEntries)) {
          if (typeof v === "string" && k) this.seenGuidanceByKey.set(k, v);
        }
      }
    } catch {
      // Ignore corrupt persisted state cleanly
    }
  }

  private persist(): void {
    if (!this.metaStore?.setMetaValue) return;
    try {
      const digests: Record<string, string> = {};
      for (const [k, v] of [...this.lastDigestByKey.entries()].slice(-this.maxEntries)) {
        digests[k] = v;
      }
      const guided: Record<string, string> = {};
      for (const [k, v] of [...this.seenGuidanceByKey.entries()].slice(-this.maxEntries)) {
        guided[k] = v;
      }
      this.metaStore.setMetaValue(HINT_META_KEY, JSON.stringify({ digests, guided }));
    } catch {
      // Non-blocking persistence
    }
  }

  getImCollabGuidanceOnce(sessionId: string, scopeKey: string, guidanceText = IM_COLLAB_GUIDANCE): string | null {
    this.ensureHydrated();
    const key = `${sessionId}::${scopeKey}`;
    const digest =
      guidanceText === IM_COLLAB_GUIDANCE
        ? IM_GUIDANCE_DIGEST
        : createHash("sha256").update(guidanceText).digest("hex").slice(0, 12);
    if (this.seenGuidanceByKey.get(key) === digest) return null;
    if (!this.seenGuidanceByKey.has(key) && this.seenGuidanceByKey.size >= this.maxEntries) {
      const oldest = this.seenGuidanceByKey.keys().next().value;
      if (oldest !== undefined) this.seenGuidanceByKey.delete(oldest);
    }
    this.seenGuidanceByKey.set(key, digest);
    this.persist();
    return guidanceText;
  }

  getHintIfChanged(sessionId: string, scopeKey: string, registry: WorldCommandRegistry): string | null {
    this.ensureHydrated();
    const key = `${sessionId}::${scopeKey}`;
    const extCommands = registry
      .listCommands(scopeKey)
      .filter((c) => c.source === "extension")
      .sort((a, b) => compareCodepoint(a.name, b.name) || compareCodepoint(a.extensionName ?? "", b.extensionName ?? ""));

    if (extCommands.length === 0) {
      if (this.lastDigestByKey.get(key)) {
        this.lastDigestByKey.set(key, "");
        this.persist();
      }
      return null;
    }

    const canonical = extCommands.map((c) => `${c.extensionName ?? ""}\t${c.name}\t${c.description ?? ""}`).join("\n");
    const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
    if (this.lastDigestByKey.get(key) === digest) return null;

    if (!this.lastDigestByKey.has(key) && this.lastDigestByKey.size >= this.maxEntries) {
      const oldest = this.lastDigestByKey.keys().next().value;
      if (oldest !== undefined) this.lastDigestByKey.delete(oldest);
    }
    this.lastDigestByKey.set(key, digest);
    this.persist();

    const items = extCommands.slice(0, MAX_HINT_COMMANDS).map((c) => {
      const desc = formatCompactCommandDesc(c.description);
      return `/${c.name}${desc ? `(${desc})` : ""}`;
    });
    const more = extCommands.length > MAX_HINT_COMMANDS ? `等共${extCommands.length}项` : "";
    return `[本群可用扩展指令：${items.join("、")}${more} —— 当用户用自然语言请求上述能力时，请直接调用 world_extension(action="run", commandText="/...", deliver=true) 代执行，勿自己编造替代]`;
  }

  clearSession(sessionId: string): void {
    this.ensureHydrated();
    const prefix = `${sessionId}::`;
    let changed = false;
    for (const key of [...this.lastDigestByKey.keys()]) {
      if (key.startsWith(prefix)) { this.lastDigestByKey.delete(key); changed = true; }
    }
    for (const key of [...this.seenGuidanceByKey.keys()]) {
      if (key.startsWith(prefix)) { this.seenGuidanceByKey.delete(key); changed = true; }
    }
    if (changed) this.persist();
  }

  /** Clears in-memory cache only (does NOT wipe persisted SQLite digests on graceful shutdown). */
  clear(): void {
    this.lastDigestByKey.clear();
    this.seenGuidanceByKey.clear();
    this.hydrated = false;
  }
}
