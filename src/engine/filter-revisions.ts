/**
 * Local-First Hook Filter Revisions, Dry-Run Sandbox Testing, 3-Strike Circuit-Breaker
 * Auto-Rollback & Local Directory / Git Repo Sync.
 *
 * - Zero Git dependency: SHA-256 revision snapshots are stored in SQLite (`world_filter_revisions`).
 * - Dry-run sandbox runs via `executeExternalHookScript` (zero secrets, forced timeout, no side effects).
 * - `syncFilterRulesFromDir` validates syntax (`node --check`) + dry-run for EVERY `.mjs` before mutating rules.
 * - Strict DAG: imports ONLY `../storage/`, `../shared/`, and `./hook-filter-exec.js`.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MessagingHistory, UpsertWorldInboundFilterInput, WorldState } from "../storage/index.js";
import {
  normalizeWorldHookFilterDirection,
  normalizeWorldHookFilterOnError,
  type WorldFilterRevisionRecord,
  type WorldFilterTestResult,
  type WorldHistoryMessage,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldOutboundFilterContext,
  type WorldOutboundFilterDecision,
  type WorldPlatform,
} from "../shared/vocabulary.js";
import {
  asNonEmpty,
  createDebounceInboundFilter,
  executeExternalHookScript,
  isPlainObject,
  parseInboundDecisionObject,
  parseOutboundDecisionObject,
  sanitizeFilterChildEnv,
  type HookFilterActivityReporter,
} from "./hook-filter-exec.js";

export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;
const SCRIPT_EXTENSIONS = new Set([".mjs", ".js", ".cjs", ".ts", ".py", ".sh"]);
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;

export interface TestFilterRuleInput {
  eventId?: string;
  scopeKey?: string;
  sample?: Record<string, unknown>;
}

export interface WorldFilterRollbackResult {
  ok: boolean;
  ruleName: string;
  restoredRevision?: number;
  scriptPath?: string;
  revision?: WorldFilterRevisionRecord;
  errorCode?: string;
  detail?: string;
}

export interface FilterCircuitBreakerTripEvent {
  ruleName: string;
  direction: WorldHookFilterDirection;
  errorCode: string;
  detail: string;
  errorCount: number;
  threshold: number;
  trippedRevision?: number;
  restoredRevision?: number;
  rolledBack: boolean;
  scriptPath?: string;
}

export interface FilterCircuitBreakerOutcome {
  tripped: boolean;
  rolledBack: boolean;
  errorCount: number;
  threshold: number;
  trippedRevision?: number;
  restoredRevision?: number;
  scriptPath?: string;
}

export interface SyncFilterRulesFromDirOptions {
  direction?: WorldHookFilterDirection;
  scopeKey?: string;
  enabled?: boolean;
  onError?: WorldHookFilterOnError;
  timeoutMs?: number;
  sample?: Record<string, unknown>;
}

export interface WorldFilterDirSyncError {
  file: string;
  stage: "scan" | "syntax" | "dry_run";
  message: string;
}

export interface WorldFilterDirSyncResult {
  ok: boolean;
  dirPath: string;
  syncedCount: number;
  rules: WorldHookFilterRule[];
  errors: WorldFilterDirSyncError[];
}

// ---- Script Path Resolution & Atomic Local Snapshots ----

function isSafeScriptPath(candidate: string): boolean {
  return candidate.trim() !== "" && !candidate.includes("\0");
}

function resolveExistingScriptFile(raw: string, cwd?: string): string | null {
  const trimmed = raw.trim();
  if (!isSafeScriptPath(trimmed)) return null;
  if (!SCRIPT_EXTENSIONS.has(path.extname(trimmed).toLowerCase())) return null;
  const fullPath = cwd && !path.isAbsolute(trimmed) ? path.resolve(cwd, trimmed) : path.resolve(trimmed);
  try {
    return fs.existsSync(fullPath) && fs.statSync(fullPath).isFile() ? fullPath : null;
  } catch {
    return null;
  }
}

/** Finds the first existing script file path referenced by a `command` hook filter rule. */
export function resolveRuleScriptPath(rule: WorldHookFilterRule): string | null {
  if (rule.kind !== "command") return null;
  const cwd = asNonEmpty(rule.config.cwd);
  const args = Array.isArray(rule.config.args) ? rule.config.args : [];
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const found = resolveExistingScriptFile(arg, cwd);
    if (found) return found;
  }
  const cmd = asNonEmpty(rule.config.command);
  return cmd ? resolveExistingScriptFile(cmd, cwd) : null;
}

/** Computes lowercase hex SHA-256 of UTF-8 source text. */
export function sha256Text(sourceCode: string): string {
  return createHash("sha256").update(sourceCode, "utf8").digest("hex");
}

/** Atomically writes UTF-8 source code back to `targetPath` via a sibling temp file rename. */
export function atomicWriteScriptFile(targetPath: string, sourceCode: string): void {
  if (!isSafeScriptPath(targetPath)) throw new Error("无效的脚本路径。");
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, sourceCode, "utf8");
  fs.renameSync(tmpPath, resolved);
}

/** Captures a local-first revision snapshot into SQLite (deduplicated by SHA-256). */
export function captureScriptSnapshotForRule(
  state: WorldState,
  rule: WorldHookFilterRule,
  note?: string,
): WorldFilterRevisionRecord | null {
  if (rule.kind !== "command") return null;
  const scriptPath = resolveRuleScriptPath(rule);
  if (!scriptPath) return null;
  try {
    const sourceCode = fs.readFileSync(scriptPath, "utf8");
    return state.recordFilterRevision({
      ruleName: rule.name,
      direction: rule.direction,
      contentSha256: sha256Text(sourceCode),
      sourceCode,
      sourcePath: scriptPath,
      ...(note ? { note } : {}),
      status: "active",
    });
  } catch {
    return null;
  }
}

// ---- Dry-Run Sandbox Testing (`testFilterRule`) ----

function lookupHistoryMessageByEventId(
  worldState: WorldState,
  messagingHistory: MessagingHistory,
  eventId: string,
  preferredScopes: readonly string[],
): { message: WorldHistoryMessage; recentMessages: WorldHistoryMessage[] } | null {
  const targetId = eventId.trim();
  if (!targetId) return null;
  const candidateScopes: string[] = [];
  const seen = new Set<string>();
  const addScope = (sk: string | undefined) => {
    const trimmed = sk?.trim();
    if (!trimmed || trimmed.includes("*") || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidateScopes.push(trimmed);
  };
  for (const sk of preferredScopes) addScope(sk);
  for (const p of messagingHistory.listPolicies()) addScope(p.scopeKey);
  for (const b of worldState.listBindings()) addScope(b.scopeKey);

  for (const scopeKey of candidateScopes) {
    const res = messagingHistory.query(scopeKey, { limit: 200 });
    const found = res.messages.find((m) => m.eventId === targetId);
    if (found) return { message: found, recentMessages: res.messages.slice(-20) };
  }
  return null;
}

function asPlatformOrDefault(raw: unknown, fallback: WorldPlatform = "telegram"): WorldPlatform {
  return raw === "qq" ||
    raw === "feishu" ||
    raw === "telegram" ||
    raw === "discord" ||
    raw === "wechat" ||
    raw === "github"
    ? raw
    : fallback;
}

function inferDefaultScope(rule: WorldHookFilterRule): string {
  const raw = rule.scopeKey.trim();
  if (raw && !raw.includes("*")) return raw;
  const prefixMap: ReadonlyArray<[string, string]> = [
    ["discord/", "discord/test-bot/group/100001"],
    ["feishu/", "feishu/test-bot/group/oc_test"],
    ["github/", "github/test-bot/repo/demo/app/issue/1"],
    ["qq/", "qq/test-bot/group/g_test"],
    ["wechat/", "wechat/test-bot/private/wx_test"],
  ];
  for (const [prefix, scope] of prefixMap) {
    if (raw.startsWith(prefix)) return scope;
  }
  return "telegram/test-bot/group/-100123456";
}

function buildInboundDryRunContext(
  rule: WorldHookFilterRule,
  sample: Record<string, unknown>,
  historyHit: { message: WorldHistoryMessage; recentMessages: WorldHistoryMessage[] } | null,
): WorldInboundFilterContext {
  const hist = historyHit?.message;
  const scopeKey = asNonEmpty(sample.scopeKey) ?? hist?.scopeKey ?? inferDefaultScope(rule);
  const parts = scopeKey.split("/");
  const platform = asPlatformOrDefault(sample.platform ?? hist?.platform ?? parts[0]);
  const timestampMs =
    typeof sample.timestampMs === "number" && Number.isFinite(sample.timestampMs)
      ? sample.timestampMs
      : (hist?.createdAtMs ?? Date.now());
  return {
    platform,
    botId: asNonEmpty(sample.botId) ?? parts[1] ?? "test-bot",
    scopeKey,
    chatKind: sample.chatKind === "private" || parts[2] === "private" ? "private" : "group",
    chatLabel: asNonEmpty(sample.chatLabel) ?? "测试群聊",
    ...(asNonEmpty(sample.topicLabel) ? { topicLabel: asNonEmpty(sample.topicLabel) } : {}),
    eventId: asNonEmpty(sample.eventId) ?? hist?.eventId ?? `dryrun_${Date.now()}`,
    senderId: asNonEmpty(sample.senderId) ?? hist?.senderId ?? "u-dryrun",
    senderName:
      asNonEmpty(sample.senderName) ?? asNonEmpty(sample.senderLabel) ?? hist?.senderLabel ?? "DryRunUser",
    text: typeof sample.text === "string" ? sample.text : (hist?.body ?? "测试消息 hello"),
    mentioned: sample.mentioned === true,
    timestampMs,
    ...(hist?.attachments ? { attachments: hist.attachments } : {}),
    recentMessages: Array.isArray(sample.recentMessages)
      ? (sample.recentMessages as WorldHistoryMessage[])
      : (historyHit?.recentMessages ?? []),
    ...(typeof sample.isOfflineCatchUp === "boolean" ? { isOfflineCatchUp: sample.isOfflineCatchUp } : {}),
    ...(typeof sample.offlineAgeMs === "number" && Number.isFinite(sample.offlineAgeMs)
      ? { offlineAgeMs: sample.offlineAgeMs }
      : {}),
  };
}

function buildOutboundDryRunContext(
  rule: WorldHookFilterRule,
  sample: Record<string, unknown>,
  historyHit: { message: WorldHistoryMessage; recentMessages: WorldHistoryMessage[] } | null,
): WorldOutboundFilterContext {
  const hist = historyHit?.message;
  const scopeKey = asNonEmpty(sample.scopeKey) ?? hist?.scopeKey ?? inferDefaultScope(rule);
  const parts = scopeKey.split("/");
  const rawOrigin = isPlainObject(sample.origin) ? sample.origin : {};
  const replyTo = asNonEmpty(rawOrigin.replyToMessageId) ?? hist?.eventId;
  const senderId = asNonEmpty(rawOrigin.senderId) ?? hist?.senderId;
  return {
    direction: "outbound",
    source: sample.source === "desktop_sync" ? "desktop_sync" : "inbound_reply",
    bindingName: asNonEmpty(sample.bindingName) ?? rule.bindingName ?? "dryrun-binding",
    scopeKey,
    platform: asPlatformOrDefault(sample.platform ?? hist?.platform ?? parts[0]),
    sessionId: asNonEmpty(sample.sessionId) ?? "sess-dryrun",
    origin: {
      scopeKey,
      chatId: asNonEmpty(rawOrigin.chatId) ?? parts[3] ?? "chat-dryrun",
      ...(asNonEmpty(rawOrigin.threadId) ? { threadId: asNonEmpty(rawOrigin.threadId) } : {}),
      ...(replyTo ? { replyToMessageId: replyTo } : {}),
      ...(senderId ? { senderId } : {}),
    },
    text: typeof sample.text === "string" ? sample.text : (hist?.body ?? "这是一条测试回复消息"),
    markdown: typeof sample.markdown === "boolean" ? sample.markdown : true,
    ...(hist?.attachments ? { attachments: hist.attachments } : {}),
  };
}

async function runCommandDryRun(
  rule: WorldHookFilterRule,
  payload: Record<string, unknown>,
  startedAt: number,
): Promise<WorldFilterTestResult> {
  const dir = rule.direction;
  const onError = normalizeWorldHookFilterOnError(rule.onError, dir);
  const fallbackDecision: WorldInboundFilterDecision | WorldOutboundFilterDecision =
    dir === "outbound"
      ? { action: onError === "send" ? "send" : "drop" }
      : { action: onError === "dispatch" ? "dispatch" : "drop" };
  const command = asNonEmpty(rule.config.command);
  if (!command) {
    return {
      ok: false,
      ruleName: rule.name,
      direction: dir,
      decision: { ...fallbackDecision, reason: `${dir}_filter_missing_command:${rule.name}` },
      durationMs: Math.max(0, Date.now() - startedAt),
      errorCode: "missing_command",
      detail: "过滤器 config 缺少有效 command。",
      sampleUsed: payload,
    };
  }

  const args = Array.isArray(rule.config.args) ? rule.config.args.map(String) : [];
  const rawTimeout = Number(rule.config.timeoutMs);
  const cwd = asNonEmpty(rule.config.cwd);
  const res = await executeExternalHookScript({
    command,
    args,
    ...(cwd ? { cwd } : {}),
    ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
    payload,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (!res.ok) {
    return {
      ok: false,
      ruleName: rule.name,
      direction: dir,
      decision: { ...fallbackDecision, reason: `${dir}_filter_error:${rule.name}:${res.errorCode}` },
      durationMs,
      ...(res.stdout !== undefined ? { stdout: res.stdout } : {}),
      ...(res.stderr !== undefined ? { stderr: res.stderr } : {}),
      errorCode: res.errorCode,
      detail: res.detail,
      sampleUsed: payload,
    };
  }
  const decision =
    dir === "outbound" ? parseOutboundDecisionObject(res.parsed) : parseInboundDecisionObject(res.parsed);
  if (!decision) {
    return {
      ok: false,
      ruleName: rule.name,
      direction: dir,
      decision: { ...fallbackDecision, reason: `${dir}_filter_invalid_decision:${rule.name}` },
      durationMs,
      stdout: res.stdout,
      stderr: res.stderr,
      errorCode: "invalid_decision",
      detail:
        dir === "outbound"
          ? "脚本输出的 JSON 缺少合法出站 action（send / drop）。"
          : "脚本输出的 JSON 缺少合法入站 action（dispatch / drop / defer）。",
      sampleUsed: payload,
    };
  }
  return {
    ok: true,
    ruleName: rule.name,
    direction: dir,
    decision,
    durationMs,
    stdout: res.stdout,
    stderr: res.stderr,
    sampleUsed: payload,
  };
}

/**
 * Dry-run executes a persisted filter rule in an isolated sandbox (no turn dispatch, no external send),
 * using either a provided `sample` payload or a real persisted history message resolved by `eventId`.
 */
export async function testFilterRule(
  deps: { worldState: WorldState; messagingHistory: MessagingHistory },
  ruleName: string,
  input: TestFilterRuleInput = {},
): Promise<WorldFilterTestResult> {
  const startedAt = Date.now();
  const trimmedName = ruleName.trim();
  const rule = deps.worldState.findInboundFilter(trimmedName);
  if (!rule) {
    return {
      ok: false,
      ruleName: trimmedName,
      direction: "inbound",
      decision: { action: "drop", reason: "filter_not_found" },
      durationMs: 0,
      errorCode: "filter_not_found",
      detail: `未找到名为「${trimmedName}」的持久化过滤器规则。`,
    };
  }

  const sample = isPlainObject(input.sample) ? input.sample : {};
  let historyHit: { message: WorldHistoryMessage; recentMessages: WorldHistoryMessage[] } | null = null;
  if (input.eventId?.trim()) {
    historyHit = lookupHistoryMessageByEventId(deps.worldState, deps.messagingHistory, input.eventId, [
      ...(input.scopeKey ? [input.scopeKey] : []),
      ...(typeof sample.scopeKey === "string" ? [sample.scopeKey] : []),
      rule.scopeKey,
    ]);
    if (!historyHit && Object.keys(sample).length === 0) {
      return {
        ok: false,
        ruleName: rule.name,
        direction: rule.direction,
        decision: { action: "drop", reason: "event_not_found" },
        durationMs: Math.max(0, Date.now() - startedAt),
        errorCode: "event_not_found",
        detail: `未在本地历史记录中找到 eventId=${input.eventId.trim()} 对应的消息。`,
      };
    }
  }

  if (rule.direction === "outbound") {
    const outCtx = buildOutboundDryRunContext(rule, sample, historyHit);
    return await runCommandDryRun(rule, outCtx as unknown as Record<string, unknown>, startedAt);
  }

  const inCtx = buildInboundDryRunContext(rule, sample, historyHit);
  if (rule.kind === "debounce") {
    const rawWindow = Number(rule.config.windowMs);
    const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.floor(rawWindow) : 4_000;
    const rawMaxWait = Number(rule.config.maxWaitMs);
    const maxWaitMs = Number.isFinite(rawMaxWait) && rawMaxWait > 0 ? Math.floor(rawMaxWait) : undefined;
    const fn = createDebounceInboundFilter({ windowMs, ...(maxWaitMs !== undefined ? { maxWaitMs } : {}) });
    return {
      ok: true,
      ruleName: rule.name,
      direction: "inbound",
      decision: await fn(inCtx),
      durationMs: Math.max(0, Date.now() - startedAt),
      sampleUsed: inCtx as unknown as Record<string, unknown>,
    };
  }

  const stdinPayload: Record<string, unknown> = {
    ...inCtx,
    direction: "inbound",
    ...(rule.bindingName ? { bindingName: rule.bindingName } : {}),
    ...(inCtx.senderName ? { senderLabel: inCtx.senderName } : {}),
    bufferedCount: inCtx.deferredMessages?.length ?? 0,
    timestamp: inCtx.timestampMs,
  };
  return await runCommandDryRun(rule, stdinPayload, startedAt);
}

// ---- Manual Revision Rollback & 3-Strike Circuit-Breaker ----

/** Tracks consecutive execution failures per filter rule and performs automatic rollback on trip. */
export class FilterCircuitBreakerTracker {
  private readonly consecutiveErrors = new Map<string, number>();

  reset(ruleName: string): void {
    this.consecutiveErrors.delete(ruleName.trim());
  }

  getErrorCount(ruleName: string): number {
    return this.consecutiveErrors.get(ruleName.trim()) ?? 0;
  }

  recordSuccess(ruleName: string): void {
    this.consecutiveErrors.delete(ruleName.trim());
  }

  recordFailure(args: {
    worldState: WorldState;
    rule: WorldHookFilterRule;
    errorCode: string;
    detail: string;
    reportActivity?: HookFilterActivityReporter;
    onTripped?: (event: FilterCircuitBreakerTripEvent) => void | Promise<void>;
  }): FilterCircuitBreakerOutcome {
    const { worldState, rule, errorCode, detail, reportActivity, onTripped } = args;
    const rawThreshold = Number(rule.config.circuitBreakerThreshold);
    const threshold =
      Number.isFinite(rawThreshold) && rawThreshold >= 1
        ? Math.floor(rawThreshold)
        : DEFAULT_CIRCUIT_BREAKER_THRESHOLD;
    const count = (this.consecutiveErrors.get(rule.name) ?? 0) + 1;
    this.consecutiveErrors.set(rule.name, count);
    if (count < threshold) {
      return { tripped: false, rolledBack: false, errorCount: count, threshold };
    }

    const active = worldState.getActiveFilterRevision(rule.name);
    if (active) worldState.markFilterRevisionStatus(rule.name, active.revision, "tripped");

    const healthy = worldState.findLastHealthyFilterRevision(rule.name, active?.revision);
    const scriptPath = resolveRuleScriptPath(rule) ?? healthy?.sourcePath ?? active?.sourcePath;
    let rolledBack = false;
    if (healthy && scriptPath && isSafeScriptPath(scriptPath)) {
      try {
        atomicWriteScriptFile(scriptPath, healthy.sourceCode);
        worldState.markFilterRevisionStatus(rule.name, healthy.revision, "active");
        rolledBack = true;
      } catch {
        rolledBack = false;
      }
    }

    this.consecutiveErrors.delete(rule.name);
    reportActivity?.({
      kind: "action",
      status: "warning",
      ...(rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
      summary: rolledBack
        ? `过滤器「${rule.name}」连续失败 ${count} 次触发熔断，已自动回滚至健康版本 rev #${healthy!.revision}`
        : `过滤器「${rule.name}」连续失败 ${count} 次触发熔断（暂无可回滚的历史健康版本）`,
      detail: `errorCode=${errorCode}; ${detail.slice(0, 200)}`,
    });

    const event: FilterCircuitBreakerTripEvent = {
      ruleName: rule.name,
      direction: rule.direction,
      errorCode,
      detail: detail.slice(0, 240),
      errorCount: count,
      threshold,
      ...(active ? { trippedRevision: active.revision } : {}),
      ...(rolledBack && healthy ? { restoredRevision: healthy.revision } : {}),
      rolledBack,
      ...(scriptPath ? { scriptPath } : {}),
    };
    if (onTripped) {
      try {
        void Promise.resolve(onTripped(event)).catch(() => {});
      } catch {
        // Never allow notification errors to disrupt filter execution
      }
    }

    return {
      tripped: true,
      rolledBack,
      errorCount: count,
      threshold,
      ...(active ? { trippedRevision: active.revision } : {}),
      ...(rolledBack && healthy ? { restoredRevision: healthy.revision } : {}),
      ...(scriptPath ? { scriptPath } : {}),
    };
  }
}

/** Sends a best-effort non-secret alert to any registered listener and trusted owner DM. */
export async function dispatchCircuitBreakerAlert(args: {
  event: FilterCircuitBreakerTripEvent;
  listeners: ReadonlyArray<((e: FilterCircuitBreakerTripEvent) => void | Promise<void>) | null | undefined>;
  worldState: WorldState;
  hasBotControllers: (platform: WorldPlatform, botId: string) => boolean;
  sendProactive: (scopeKey: string, text: string) => Promise<unknown>;
}): Promise<void> {
  for (const cb of args.listeners) {
    if (!cb) continue;
    try {
      await cb(args.event);
    } catch {
      // Best-effort listener
    }
  }
  const ownerDm = args.worldState
    .listBindings()
    .find((b) => b.enabled && b.chatKind === "private" && args.hasBotControllers(b.platform, b.botId));
  if (!ownerDm) return;
  const e = args.event;
  const msg = e.rolledBack
    ? `⚠️ 过滤器「${e.ruleName}」连续异常 ${e.errorCount} 次（${e.errorCode}），已自动回滚至健康版本 rev #${e.restoredRevision}。`
    : `⚠️ 过滤器「${e.ruleName}」连续异常 ${e.errorCount} 次（${e.errorCode}），已触发熔断。`;
  await args.sendProactive(ownerDm.scopeKey, msg).catch(() => {});
}

/** Restores a specific local revision snapshot atomically to disk and marks it active. */
export function rollbackFilterRevision(
  deps: {
    worldState: WorldState;
    circuitBreaker?: FilterCircuitBreakerTracker;
    rehydrateFilters?: () => void;
    reportActivity?: HookFilterActivityReporter;
  },
  ruleName: string,
  revision: number,
): WorldFilterRollbackResult {
  const trimmedName = ruleName.trim();
  const rev = deps.worldState.getFilterRevision(trimmedName, revision);
  if (!rev) {
    return {
      ok: false,
      ruleName: trimmedName,
      errorCode: "revision_not_found",
      detail: `未找到过滤器「${trimmedName}」的版本 #${revision}。`,
    };
  }
  const rule = deps.worldState.findInboundFilter(trimmedName);
  const scriptPath = (rule ? resolveRuleScriptPath(rule) : null) ?? rev.sourcePath;
  if (!scriptPath || !isSafeScriptPath(scriptPath)) {
    return {
      ok: false,
      ruleName: trimmedName,
      errorCode: "script_path_missing",
      detail: `过滤器「${trimmedName}」缺少有效的本地脚本路径，无法写回文件。`,
    };
  }
  try {
    atomicWriteScriptFile(scriptPath, rev.sourceCode);
  } catch (err) {
    return {
      ok: false,
      ruleName: trimmedName,
      errorCode: "write_failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const marked = deps.worldState.markFilterRevisionStatus(trimmedName, rev.revision, "active") ?? rev;
  deps.circuitBreaker?.reset(trimmedName);
  deps.rehydrateFilters?.();
  deps.reportActivity?.({
    kind: "action",
    status: "ok",
    ...(rule && rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
    summary: `已将过滤器「${trimmedName}」回滚并恢复至版本 rev #${rev.revision}`,
    detail: scriptPath,
  });
  return { ok: true, ruleName: trimmedName, restoredRevision: rev.revision, scriptPath, revision: marked };
}

// ---- Local Directory / Git Repo Sync (`syncFilterRulesFromDir`) ----

function runNodeSyntaxCheck(filePath: string): Promise<{ ok: boolean; message?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    const finish = (res: { ok: boolean; message?: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ["--check", filePath], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: sanitizeFilterChildEnv(process.env),
      });
    } catch (err) {
      finish({ ok: false, message: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish({ ok: false, message: `node --check timed out after ${SYNTAX_CHECK_TIMEOUT_MS}ms` });
    }, SYNTAX_CHECK_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 4096) stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, message: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? { ok: true } : { ok: false, message: stderr.trim() || `exit ${code}` });
    });
  });
}

function inferDirectionForFile(
  fileName: string,
  existing: WorldHookFilterRule | null,
  explicit?: WorldHookFilterDirection,
): WorldHookFilterDirection {
  if (explicit) return normalizeWorldHookFilterDirection(explicit);
  if (existing) return existing.direction;
  const lower = fileName.toLowerCase();
  return lower.endsWith(".outbound.mjs") || lower.startsWith("outbound-") || lower.startsWith("outbound_")
    ? "outbound"
    : "inbound";
}

async function validateScriptFileCandidate(
  filePath: string,
  direction: WorldHookFilterDirection,
  opts: SyncFilterRulesFromDirOptions,
): Promise<WorldFilterDirSyncError | null> {
  const syntaxRes = await runNodeSyntaxCheck(filePath);
  if (!syntaxRes.ok) {
    return { file: filePath, stage: "syntax", message: syntaxRes.message ?? "语法检查失败" };
  }
  const now = new Date().toISOString();
  const tempRule: WorldHookFilterRule = {
    name: path.basename(filePath, ".mjs"),
    scopeKey: opts.scopeKey?.trim() || "*",
    direction,
    kind: "command",
    config: { command: process.execPath, args: [filePath], ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) },
    ...(opts.onError ? { onError: opts.onError } : {}),
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
  const sample = isPlainObject(opts.sample) ? opts.sample : {};
  const payload =
    direction === "outbound"
      ? (buildOutboundDryRunContext(tempRule, sample, null) as unknown as Record<string, unknown>)
      : ({ ...buildInboundDryRunContext(tempRule, sample, null), direction: "inbound", bufferedCount: 0 } as Record<string, unknown>);
  const dryRes = await runCommandDryRun(tempRule, payload, Date.now());
  return dryRes.ok
    ? null
    : { file: filePath, stage: "dry_run", message: dryRes.detail ?? dryRes.errorCode ?? "试运行校验失败" };
}

/**
 * Scans `*.mjs` scripts in ANY local directory (plain folder or pulled Git repo — zero Git CLI needed).
 * Validates syntax (`node --check`) + dry-run sample for ALL files atomically before committing any rule.
 */
export async function syncFilterRulesFromDir(
  deps: {
    worldState: WorldState;
    upsertFilter: (input: UpsertWorldInboundFilterInput) => WorldHookFilterRule;
    reportActivity?: HookFilterActivityReporter;
  },
  dirPath: string,
  opts: SyncFilterRulesFromDirOptions = {},
): Promise<WorldFilterDirSyncResult> {
  const resolvedDir = path.resolve(dirPath.trim());
  if (!dirPath.trim() || !fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return {
      ok: false,
      dirPath: resolvedDir,
      syncedCount: 0,
      rules: [],
      errors: [{ file: resolvedDir, stage: "scan", message: "目录不存在或不是有效的文件夹路径。" }],
    };
  }
  const mjsFiles = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".mjs"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const candidates = mjsFiles.map((fileName) => {
    const filePath = path.join(resolvedDir, fileName);
    const ruleName = fileName.replace(/\.mjs$/i, "");
    const existing = deps.worldState.findInboundFilter(ruleName);
    return { filePath, ruleName, existing, direction: inferDirectionForFile(fileName, existing, opts.direction) };
  });

  const errors: WorldFilterDirSyncError[] = [];
  for (const cand of candidates) {
    const err = await validateScriptFileCandidate(cand.filePath, cand.direction, opts);
    if (err) errors.push(err);
  }
  if (errors.length > 0) {
    return { ok: false, dirPath: resolvedDir, syncedCount: 0, rules: [], errors };
  }

  const syncedRules: WorldHookFilterRule[] = [];
  const dirNote = `sync_dir:${path.basename(resolvedDir)}`;
  for (const cand of candidates) {
    const rule = deps.upsertFilter({
      name: cand.ruleName,
      scopeKey: opts.scopeKey?.trim() || cand.existing?.scopeKey || "*",
      direction: cand.direction,
      ...(cand.existing?.bindingName ? { bindingName: cand.existing.bindingName } : {}),
      kind: "command",
      config: {
        ...(cand.existing?.config ?? {}),
        command: process.execPath,
        args: [cand.filePath],
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      },
      ...(opts.onError ? { onError: opts.onError } : cand.existing?.onError ? { onError: cand.existing.onError } : {}),
      enabled: opts.enabled ?? cand.existing?.enabled ?? true,
    });
    captureScriptSnapshotForRule(deps.worldState, rule, dirNote);
    syncedRules.push(rule);
  }

  deps.reportActivity?.({
    kind: "action",
    status: "ok",
    summary: `已从本地目录同步 ${syncedRules.length} 条过滤器脚本（${path.basename(resolvedDir)}）`,
    detail: resolvedDir,
  });
  return { ok: true, dirPath: resolvedDir, syncedCount: syncedRules.length, rules: syncedRules, errors: [] };
}

export type { WorldInboundFilterDecision, WorldOutboundFilterDecision };
