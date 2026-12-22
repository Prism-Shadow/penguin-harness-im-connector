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
  buildProactiveOpsPort,
  buildQuestionsPort,
  type ControllerPortsSource,
} from "./controller-ports.js";
import type { WorldExtensionManagerDeps } from "./extension-manager.js";
import { collectExtensionScopes } from "./extension-packages.js";
import { callScopeAction, getScopeHistory, sendProactiveMessage } from "./proactive-ops.js";
import { askUser } from "./questions.js";
import {
  dispatchRunnerTask,
  toFallbackMarkdown,
  type WorldChannelEvent,
  type WorldLiveControllerDeps,
} from "./runtime-bridge.js";

const DEFAULT_SESSION_RUN_TIMEOUT_MS = 90_000;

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

async function executeIsolatedSessionRun(
  source: ControllerPortsSource,
  args: {
    extName: string;
    scopeKey: string;
    prompt: string;
    skillText?: string;
    isolate?: boolean;
    timeoutMs?: number;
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
    return {
      ok: false,
      text: "",
      error: "session_runner_unavailable",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const fullPrompt = args.skillText?.trim()
    ? `${args.skillText.trim()}\n\n---\n\n${args.prompt}`
    : args.prompt;
  const effectiveTimeoutMs = Math.max(
    500,
    Math.min(300_000, Math.floor(args.timeoutMs ?? DEFAULT_SESSION_RUN_TIMEOUT_MS)),
  );

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    if (source.deps.runner.ensureLoaded) {
      await source.deps.runner.ensureLoaded(sessionId).catch(() => {});
    }

    const result = await new Promise<WorldExtensionSessionRunResult>((resolve) => {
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
          sessionId: sessionId!,
          ...(error ? { error } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      };

      unsub = source.deps.channels.get(sessionId!).subscribe((evt: WorldChannelEvent) => {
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
        finish(false, `session_run_timeout:${effectiveTimeoutMs}ms`);
      }, effectiveTimeoutMs);
      timer.unref?.();

      void dispatchRunnerTask(source.deps.runner, sessionId!, [userText(fullPrompt)], {
        queueIfBusy: true,
      }).catch((err: unknown) => {
        finish(false, err instanceof Error ? err.message : String(err));
      });
    });

    return result;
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
  };
}
