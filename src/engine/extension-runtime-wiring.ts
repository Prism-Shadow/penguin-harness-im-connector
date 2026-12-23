/**
 * World Extension Runtime Wiring (C8).
 *
 * Extracted from `controller.ts` so `WorldLiveController` stays ≤ 890 lines while
 * connecting flat zero-jargon `ctx` primitives (`ctx.history`, `ctx.send`, `ctx.action`,
 * `ctx.ask`, `ctx.session.run`) to Penguin's live dual-source history, proactive send,
 * capability-guarded actions, interactive questions, and isolated Session runner.
 *
 * Strict DAG: imports ONLY `node:path`, `@prismshadow/penguin-core`, L0 vocabulary,
 * `./controller-ports.js`, `./proactive-ops.js`, `./questions.js`, `./runtime-bridge.js`,
 * and type-only `./extension-manager.js`.
 */
import path from "node:path";
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type {
  WorldExtensionSessionRunResult,
  WorldPlatform,
  WorldQuestionOption,
} from "../shared/vocabulary.js";
import {
  createCommandMenuSyncCoordinator,
  type CommandMenuSyncCoordinator,
} from "./command-menu-sync.js";
import {
  buildProactiveOpsPort,
  buildQuestionsPort,
  type ControllerPortsSource,
} from "./controller-ports.js";
import type { WorldExtensionManager, WorldExtensionManagerDeps } from "./extension-manager.js";
import {
  abortExtensionRunsForScope,
  abortScopeTurnWithExtensions,
  extractJsonFromText,
  hasActiveExtensionRuns,
  registerActiveExtensionRun,
  tryStopExtensionRunsForTextCommand,
  type ActiveExtensionSessionRun,
} from "./extension-interactive-helpers.js";
import { collectExtensionScopes } from "./extension-packages.js";
import { callScopeAction, getScopeHistory, sendProactiveMessage } from "./proactive-ops.js";
import { askUser } from "./questions.js";
import {
  dispatchRunnerTask,
  isWorldPlatform,
  parseScopeKey,
  toFallbackMarkdown,
  type WorldChannelEvent,
  type WorldLiveControllerDeps,
} from "./runtime-bridge.js";

const DEFAULT_SESSION_RUN_TIMEOUT_MS = 90_000;
const PROGRESS_REACTION_TIMEOUT_MS = 1_500;
const JSON_RETRY_PROMPT =
  "你上一次输出不是合法 JSON，请只输出一个严格合法的 JSON 对象或数组，不要包含任何解释文字或 Markdown 围栏。";

export {
  abortExtensionRunsForScope,
  abortScopeTurnWithExtensions,
  hasActiveExtensionRuns,
  tryStopExtensionRunsForTextCommand,
  type CommandMenuSyncCoordinator,
};

/** Observes every `CommandRegistry.syncFromExtensions` call (hydrate/save/reload/rollback/toggle/delete). */
export function attachExtensionCommandSyncHook(
  extensionManager: WorldExtensionManager,
  onCommandsChanged: (reason: string) => void,
): void {
  const registry = extensionManager.getCommandRegistry();
  const originalSync = registry.syncFromExtensions.bind(registry);
  registry.syncFromExtensions = (extensions) => {
    originalSync(extensions);
    onCommandsChanged("extension_changed");
  };
}

/** Creates and wires the debounced command menu sync coordinator to live controller ports & extensions. */
export function wireCommandMenuSync(
  source: ControllerPortsSource,
  opts?: { debounceMs?: number },
): CommandMenuSyncCoordinator {
  const coordinator = createCommandMenuSyncCoordinator({
    worldState: source.deps.worldState,
    transportSupervisor: source.transportSupervisor,
    getCommandRegistry: () => source.extensionManager.getCommandRegistry(),
    isOnline: source.isOnline,
    recordActivity: source.recordActivity,
    log: source.log,
    ...(opts?.debounceMs !== undefined ? { debounceMs: opts.debounceMs } : {}),
  });
  attachExtensionCommandSyncHook(source.extensionManager, (reason) => {
    coordinator.scheduleSync(reason);
  });
  return coordinator;
}

function stripThinkingTags(raw: string): string {
  return raw.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").trim();
}

function normalizeQuestionOptions(rawOptions: readonly unknown[]): WorldQuestionOption[] {
  const out: WorldQuestionOption[] = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const item = rawOptions[i];
    if (typeof item === "string" && item.trim()) {
      out.push({ id: `opt_${i + 1}`, label: item.trim() });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : "";
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `opt_${i + 1}`;
    if (!label) continue;
    const desc = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
    out.push({ id, label, ...(desc ? { description: desc } : {}) });
  }
  return out;
}

async function resolveSessionIdForTask(
  source: ControllerPortsSource,
  args: { extName: string; scopeKey: string; isolate?: boolean },
): Promise<string | null> {
  if (args.isolate === false) {
    const binding = source.deps.worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === args.scopeKey);
    if (binding?.sessionId) return binding.sessionId;
  }
  if (!source.deps.createSession) return null;
  const defaults = await source.deps.resolveDefaultProjectAgent?.();
  const created = await source.deps.createSession({
    projectId: defaults?.projectId ?? "default_project",
    agentId: defaults?.agentId ?? "default_agent",
    ...(defaults?.provider && defaults?.modelId
      ? { provider: defaults.provider, modelId: defaults.modelId }
      : {}),
    ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
    title: `World Ext · ${args.extName}`,
  });
  return created.sessionId;
}

function resolveOriginMessageIdForRun(
  source: ControllerPortsSource,
  scopeKey: string,
  explicitMessageId?: string,
): string | undefined {
  const direct = explicitMessageId?.trim();
  if (direct) return direct;
  if (!scopeKey || scopeKey.includes("*")) return undefined;
  try {
    const recent = source.deps.messagingHistory.query(scopeKey, { limit: 5 });
    for (let i = recent.messages.length - 1; i >= 0; i -= 1) {
      const m = recent.messages[i];
      if (m?.direction === "inbound" && m.eventId?.trim()) return m.eventId.trim();
    }
  } catch {
    // ignore history lookup errors
  }
  return undefined;
}

async function tryAddProgressReaction(
  source: ControllerPortsSource,
  scopeKey: string,
  messageId: string | undefined,
  emoji: string,
): Promise<void> {
  if (!scopeKey || scopeKey.includes("*") || !messageId) return;
  const firstSeg = scopeKey.split("/")[0];
  if (!isWorldPlatform(firstSeg)) return;
  const parsed = parseScopeKey(scopeKey, firstSeg);
  if (!source.transportSupervisor.getTransport(parsed.platform, parsed.botId)) return;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      callScopeAction(buildProactiveOpsPort(source), {
        scopeKey,
        action: "reaction.add",
        args: { messageId, emoji },
      }).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PROGRESS_REACTION_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    // best-effort reaction; silently ignore unsupported platforms
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runSingleIsolatedTurn(
  source: ControllerPortsSource,
  args: {
    sessionId: string;
    prompt: string;
    timeoutMs: number;
    startedAt: number;
    setCancel: (fn: () => void) => void;
    isAborted: () => boolean;
  },
): Promise<WorldExtensionSessionRunResult> {
  if (args.isAborted()) {
    return {
      ok: false,
      text: "",
      sessionId: args.sessionId,
      error: "extension_session_aborted",
      durationMs: Math.max(0, Date.now() - args.startedAt),
    };
  }

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    return await new Promise<WorldExtensionSessionRunResult>((resolve) => {
      let settled = false;
      let inCompaction = false;
      let sawRunning = false;
      let lastText = "";
      let capturedError: string | undefined;

      const finish = (ok: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        resolve({
          ok,
          text: lastText,
          sessionId: args.sessionId,
          ...(error ? { error } : {}),
          durationMs: Math.max(0, Date.now() - args.startedAt),
        });
      };

      args.setCancel(() => finish(false, "extension_session_aborted"));

      unsub = source.deps.channels.get(args.sessionId).subscribe((evt: WorldChannelEvent) => {
        if (settled || typeof evt.data !== "string") return;
        let data: unknown;
        try {
          data = JSON.parse(evt.data);
        } catch {
          return;
        }
        if (evt.event === "server_event") {
          const ev = data as { type?: string; state?: string; message?: string; error?: string };
          if (ev.type === "error") {
            finish(false, ev.message ?? ev.error ?? "session_error");
            return;
          }
          if (ev.type === "task_state" && typeof ev.state === "string") {
            if (ev.state === "running") sawRunning = true;
            else if (ev.state === "error" || ev.state === "failed") {
              finish(false, ev.message ?? ev.error ?? "session_task_failed");
            } else if (ev.state === "idle" && (sawRunning || lastText !== "" || capturedError)) {
              finish(!capturedError, capturedError);
            }
          }
          return;
        }
        const msg = data as AmspRecord;
        if (msg.origin !== undefined && msg.origin.length > 0) return;
        const payload = (msg.payload ?? {}) as { type?: string; role?: string; text?: string; message?: string };
        if (msg.type === "event_msg") {
          if (payload.type === "compaction_begin") inCompaction = true;
          else if (payload.type === "compaction_end") inCompaction = false;
          else if (payload.type === "error") capturedError = payload.message ?? payload.text ?? "session_event_error";
          return;
        }
        if (msg.type === "model_msg" && !inCompaction && payload.type === "text" && payload.role === "assistant") {
          if (typeof payload.text === "string") {
            const cleaned = toFallbackMarkdown(stripThinkingTags(payload.text)).trim();
            if (cleaned) lastText = cleaned;
          }
        }
      });

      timer = setTimeout(() => {
        finish(false, `session_run_timeout:${args.timeoutMs}ms`);
      }, args.timeoutMs);
      timer.unref?.();

      void dispatchRunnerTask(source.deps.runner, args.sessionId, [userText(args.prompt)], {
        queueIfBusy: true,
      }).catch((err: unknown) => {
        finish(false, err instanceof Error ? err.message : String(err));
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (unsub) {
      try {
        (unsub as () => void)();
      } catch {
        // ignore unsubscribe errors
      }
    }
  }
}

async function resolveJsonSessionOutput(
  source: ControllerPortsSource,
  args: {
    sessionId: string;
    firstRes: WorldExtensionSessionRunResult;
    effectiveTimeoutMs: number;
    startedAt: number;
    setCancel: (fn: () => void) => void;
    isAborted: () => boolean;
  },
): Promise<WorldExtensionSessionRunResult> {
  const { sessionId, firstRes, effectiveTimeoutMs, startedAt } = args;
  if (!firstRes.ok) return { ...firstRes, durationMs: Math.max(0, Date.now() - startedAt) };

  const parsed1 = extractJsonFromText(firstRes.text);
  if (parsed1.ok) {
    return { ok: true, text: firstRes.text, data: parsed1.data, sessionId, durationMs: Math.max(0, Date.now() - startedAt) };
  }

  const remainingMs = Math.max(1_000, effectiveTimeoutMs - (Date.now() - startedAt));
  const retryRes = await runSingleIsolatedTurn(source, {
    sessionId,
    prompt: JSON_RETRY_PROMPT,
    timeoutMs: remainingMs,
    startedAt,
    setCancel: args.setCancel,
    isAborted: args.isAborted,
  });
  if (args.isAborted() || retryRes.error === "extension_session_aborted") {
    return {
      ok: false,
      text: retryRes.text,
      sessionId,
      error: "extension_session_aborted",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  if (retryRes.ok) {
    const parsed2 = extractJsonFromText(retryRes.text);
    if (parsed2.ok) {
      return { ok: true, text: retryRes.text, data: parsed2.data, sessionId, durationMs: Math.max(0, Date.now() - startedAt) };
    }
  }
  return {
    ok: false,
    text: retryRes.text || firstRes.text,
    sessionId,
    error: "invalid_json_output",
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

async function executeIsolatedSessionRun(
  source: ControllerPortsSource,
  args: {
    extName: string;
    scopeKey: string;
    prompt: string;
    skillText?: string;
    isolate?: boolean;
    timeoutMs?: number;
    json?: boolean;
    messageId?: string;
  },
): Promise<WorldExtensionSessionRunResult> {
  const startedAt = Date.now();
  if (!source.deps.runner || !source.deps.channels || (!source.deps.createSession && args.isolate !== false)) {
    return { ok: false, text: "", error: "session_runner_unavailable", durationMs: 0 };
  }

  let sessionId: string | null = null;
  try {
    sessionId = await resolveSessionIdForTask(source, args);
  } catch (err) {
    return {
      ok: false,
      text: "",
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  if (!sessionId) {
    return { ok: false, text: "", error: "session_runner_unavailable", durationMs: Math.max(0, Date.now() - startedAt) };
  }

  const fullPrompt = args.skillText?.trim() ? `${args.skillText.trim()}\n\n---\n\n${args.prompt}` : args.prompt;
  const effectiveTimeoutMs = Math.max(500, Math.min(300_000, Math.floor(args.timeoutMs ?? DEFAULT_SESSION_RUN_TIMEOUT_MS)));
  const scopeKey = args.scopeKey.trim();
  const originMessageId = resolveOriginMessageIdForRun(source, scopeKey, args.messageId);

  let aborted = false;
  let activeCancel: () => void = () => {};
  const runnerExt = source.deps.runner as typeof source.deps.runner & {
    abortSession?: (sid: string) => Promise<boolean> | boolean;
  };
  const activeEntry: ActiveExtensionSessionRun = {
    sessionId,
    extName: args.extName,
    cancel: () => {
      aborted = true;
      activeCancel();
    },
    abortRunner: async () => {
      if (typeof runnerExt.abortSession === "function") await runnerExt.abortSession(sessionId!);
      if (typeof source.deps.runner.abortTask === "function") await source.deps.runner.abortTask(sessionId!);
    },
  };

  const unregisterRun = registerActiveExtensionRun(scopeKey, activeEntry);

  try {
    if (source.deps.runner.ensureLoaded) await source.deps.runner.ensureLoaded(sessionId).catch(() => {});
    if (originMessageId) await tryAddProgressReaction(source, scopeKey, originMessageId, "👀");

    const firstRes = await runSingleIsolatedTurn(source, {
      sessionId,
      prompt: fullPrompt,
      timeoutMs: effectiveTimeoutMs,
      startedAt,
      setCancel: (fn) => { activeCancel = fn; },
      isAborted: () => aborted,
    });
    if (!args.json) return { ...firstRes, durationMs: Math.max(0, Date.now() - startedAt) };
    return await resolveJsonSessionOutput(source, {
      sessionId,
      firstRes,
      effectiveTimeoutMs,
      startedAt,
      setCancel: (fn) => { activeCancel = fn; },
      isAborted: () => aborted,
    });
  } finally {
    unregisterRun();
    if (originMessageId && !aborted) await tryAddProgressReaction(source, scopeKey, originMessageId, "✅");
  }
}

/**
 * Builds full `WorldExtensionManagerDeps` wired into `WorldLiveController`'s live ports
 * (dual-source history, proactive send with attachments, actions, askUser, isolated sessions).
 */
export function buildExtensionManagerDeps(
  sourceOrGetter: ControllerPortsSource | (() => ControllerPortsSource),
  deps: WorldLiveControllerDeps,
  helpers?: {
    now?: () => number;
    log?: (line: string) => void;
    recordActivity?: WorldExtensionManagerDeps["recordActivity"];
    isTrustedController?: WorldExtensionManagerDeps["isTrustedController"];
  },
): WorldExtensionManagerDeps {
  const getSource = typeof sourceOrGetter === "function" ? sourceOrGetter : () => sourceOrGetter;
  const extDataRoot =
    deps.dataRoot ?? (deps.credentialStorePath ? path.dirname(deps.credentialStorePath) : undefined);

  return {
    worldState: deps.worldState,
    messagingHistory: deps.messagingHistory,
    ...(extDataRoot ? { dataRoot: extDataRoot } : {}),
    now: helpers?.now ?? deps.now ?? (() => Date.now()),
    log: helpers?.log ?? deps.log ?? (() => {}),
    recordActivity: (input) => (helpers?.recordActivity ?? getSource().recordActivity)(input),
    isTrustedController: (p, b, s) =>
      (helpers?.isTrustedController ?? getSource().isTrustedController)(p, b, s),
    listScopes: (filter) => {
      const src = getSource();
      const isBotOnline = (platform: WorldPlatform, botId: string): boolean => {
        try {
          const st = src.getTransportStatus(platform, botId);
          if (st.state === "connected") return true;
          return Boolean(src.transportSupervisor.getTransport(platform, botId));
        } catch {
          return false;
        }
      };
      return collectExtensionScopes(deps.worldState, filter, isBotOnline);
    },
    readHistory: async (scopeKey, opts) => {
      const src = getSource();
      const limit =
        typeof opts?.limit === "number" && Number.isFinite(opts.limit)
          ? Math.max(1, Math.min(500, Math.floor(opts.limit)))
          : 30;
      const hours =
        typeof opts?.hours === "number" && Number.isFinite(opts.hours) && opts.hours > 0
          ? opts.hours
          : undefined;
      const rawSinceMs =
        typeof opts?.sinceMs === "number" && Number.isFinite(opts.sinceMs) ? opts.sinceMs : undefined;
      const hoursCutoff = hours !== undefined ? src.now() - Math.floor(hours * 3_600_000) : undefined;
      const sinceMs =
        hoursCutoff !== undefined && rawSinceMs !== undefined
          ? Math.max(hoursCutoff, rawSinceMs)
          : (hoursCutoff ?? rawSinceMs);
      const sinceSeq =
        typeof opts?.sinceSeq === "number" && Number.isFinite(opts.sinceSeq)
          ? Math.floor(opts.sinceSeq)
          : undefined;
      const beforeSeq =
        typeof opts?.beforeSeq === "number" && Number.isFinite(opts.beforeSeq)
          ? Math.floor(opts.beforeSeq)
          : undefined;
      const res = await getScopeHistory(buildProactiveOpsPort(src), scopeKey, {
        limit,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(opts?.includeSystemNoise === true ? { includeSystemNoise: true } : {}),
      });
      if (sinceMs === undefined) return res;
      const filtered = res.messages.filter((m) => m.createdAtMs >= sinceMs);
      return { ...res, messages: filtered, count: filtered.length };
    },
    sendProactive: async (scopeKey, text, opts) => {
      const src = getSource();
      return await sendProactiveMessage(buildProactiveOpsPort(src), {
        scopeKey,
        text,
        ...(opts?.markdown !== undefined ? { markdown: opts.markdown } : {}),
        ...(opts?.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      });
    },
    callAction: async (scopeKey, action, args) => {
      const src = getSource();
      return await callScopeAction(buildProactiveOpsPort(src), {
        scopeKey,
        action,
        ...(args ? { args } : {}),
      });
    },
    askUser: async (scopeKey, question, options) => {
      const src = getSource();
      return await askUser(buildQuestionsPort(src), {
        scopeKey,
        question,
        options: normalizeQuestionOptions(options),
      });
    },
    runSessionTask: async (args) => {
      return await executeIsolatedSessionRun(getSource(), args);
    },
    downloadPlatformAttachment: async (platform, botId, req) => {
      return await getSource().transportSupervisor.downloadAttachment(platform, botId, req);
    },
  };
}
