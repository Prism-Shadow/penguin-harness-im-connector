/**
 * World Hook Filter Subprocess Executor, Env Sanitizer, Decision Parsers & Debounce Engine.
 *
 * Implements the low-level v2 dual-ended scriptable hook runtime (stdin JSON -> stdout JSON):
 * - Zero secret leakage into child processes (`sanitizeFilterChildEnv`)
 * - Forced timeout enforcement (default 5000ms, clamped 500-30000ms)
 * - Inbound & outbound JSON decision parsers
 * - Zero-assumption debounce coalescing filter (`createDebounceInboundFilter`)
 *
 * Leaf module under `src/engine/` with ZERO imports from sibling engine modules.
 */
import { spawn } from "node:child_process";
import type {
  WorldActivityEntry,
  WorldActivityKind,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterContext,
  WorldInboundFilterDecision,
  WorldInboundFilterFn,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
  WorldPlatform,
} from "../shared/vocabulary.js";

export const PERSISTED_FILTER_PREFIX = "persisted:";
export const DEFAULT_COMMAND_FILTER_TIMEOUT_MS = 5_000;
export const MIN_COMMAND_FILTER_TIMEOUT_MS = 500;
export const MAX_COMMAND_FILTER_TIMEOUT_MS = 30_000;
export const MAX_COMMAND_FILTER_STDIO_BYTES = 256 * 1024;

/** Env key deny-pattern: strips ANY secret/credential/token/key/pem variable before spawning filter scripts. */
const SECRET_ENV_KEY_RE = /TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i;

export type WorldOutboundFilterFn = (
  ctx: WorldOutboundFilterContext,
) => Promise<WorldOutboundFilterDecision> | WorldOutboundFilterDecision;

export type {
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterContext,
  WorldInboundFilterDecision,
  WorldInboundFilterFn,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
};

export interface DeferredScopeMessageItem {
  eventId: string;
  senderId: string;
  senderName?: string;
  text: string;
  timestampMs: number;
}

export interface DeferredScopeBuffer<TLatest = unknown> {
  timer: ReturnType<typeof setTimeout> | null;
  messages: DeferredScopeMessageItem[];
  latest: TLatest;
}

export interface HookFilterActivityReporter {
  (input: {
    kind: WorldActivityKind;
    status: WorldActivityEntry["status"];
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    summary: string;
    detail?: string;
  }): void;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Builds a minimal, secret-free child process environment for external hook scripts.
 * Explicitly strips ANY env var whose key matches
 * `/TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i`.
 */
export function sanitizeFilterChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string | undefined>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  const copyFiltered = (src: Record<string, string | undefined>) => {
    for (const [key, val] of Object.entries(src)) {
      if (typeof val !== "string") continue;
      if (SECRET_ENV_KEY_RE.test(key)) continue;
      safe[key] = val;
    }
  };
  copyFiltered(baseEnv);
  if (extraEnv) {
    copyFiltered(extraEnv);
  }
  return safe;
}

export interface ExecuteExternalHookScriptArgs {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  payload: unknown;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string | undefined>;
  maxStdioBytes?: number;
}

export type ExecuteExternalHookScriptResult =
  | {
      ok: true;
      stdout: string;
      stderr: string;
      parsed: Record<string, unknown>;
    }
  | {
      ok: false;
      errorCode: "spawn_failed" | "timeout" | "process_error" | "non_zero_exit" | "invalid_json";
      detail: string;
      stdout?: string;
      stderr?: string;
    };

function parseJsonObjectFromStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length > 0) {
    return tryParse(lines[lines.length - 1]!);
  }
  return null;
}

/**
 * Spawns an external hook script with sanitized env, stdin JSON payload, forced timeout
 * (default 5000ms, clamped 500-30000ms), and stdout JSON object parser.
 */
export function executeExternalHookScript(
  args: ExecuteExternalHookScriptArgs,
): Promise<ExecuteExternalHookScriptResult> {
  const command = args.command.trim();
  const argv = (args.args ?? []).map((item) => String(item));
  const rawTimeout = Number(args.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(
          MIN_COMMAND_FILTER_TIMEOUT_MS,
          Math.min(MAX_COMMAND_FILTER_TIMEOUT_MS, Math.floor(rawTimeout)),
        )
      : DEFAULT_COMMAND_FILTER_TIMEOUT_MS;
  const maxStdio = args.maxStdioBytes ?? MAX_COMMAND_FILTER_STDIO_BYTES;
  const cwd = asNonEmpty(args.cwd);
  const childEnv = sanitizeFilterChildEnv(args.env ?? process.env, args.extraEnv);

  return new Promise<ExecuteExternalHookScriptResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: ExecuteExternalHookScriptResult) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(res);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, argv, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
        ...(cwd ? { cwd } : {}),
      });
    } catch (err) {
      finish({
        ok: false,
        errorCode: "spawn_failed",
        detail: `spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      finish({
        ok: false,
        errorCode: "timeout",
        detail: `timeout after ${timeoutMs}ms`,
        stdout,
        stderr,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < maxStdio) {
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < maxStdio) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE when filter exits before reading stdin completely.
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        errorCode: "process_error",
        detail: `process_error: ${err.message}`,
        stdout,
        stderr,
      });
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          errorCode: "timeout",
          detail: `timeout after ${timeoutMs}ms`,
          stdout,
          stderr,
        });
        return;
      }
      if (code !== 0) {
        const errSnippet = stderr.trim().slice(0, 180);
        finish({
          ok: false,
          errorCode: "non_zero_exit",
          detail: `exit_code=${code ?? "null"}${signal ? ` signal=${signal}` : ""}${errSnippet ? ` stderr=${errSnippet}` : ""}`,
          stdout,
          stderr,
        });
        return;
      }
      const parsed = parseJsonObjectFromStdout(stdout);
      if (!parsed) {
        finish({
          ok: false,
          errorCode: "invalid_json",
          detail: "invalid_json_decision",
          stdout,
          stderr,
        });
        return;
      }
      finish({ ok: true, stdout, stderr, parsed });
    });

    try {
      child.stdin?.end(JSON.stringify(args.payload));
    } catch {
      // Ignore stdin write errors; close/error handler will settle.
    }
  });
}

export function parseInboundDecisionObject(
  obj: Record<string, unknown>,
): WorldInboundFilterDecision | null {
  const action = obj.action;
  const reason = asNonEmpty(obj.reason);
  if (action === "drop") {
    return { action: "drop", ...(reason ? { reason } : {}) };
  }
  if (action === "defer") {
    const rawDelay = Number(obj.delayMs);
    const delayMs =
      Number.isFinite(rawDelay) && rawDelay > 0
        ? Math.max(1, Math.min(60_000, Math.floor(rawDelay)))
        : 1_000;
    return { action: "defer", delayMs, ...(reason ? { reason } : {}) };
  }
  if (action === "dispatch") {
    const textOverride = typeof obj.textOverride === "string" ? obj.textOverride : undefined;
    return {
      action: "dispatch",
      ...(textOverride !== undefined ? { textOverride } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return null;
}

export function parseOutboundDecisionObject(
  obj: Record<string, unknown>,
): WorldOutboundFilterDecision | null {
  const action = obj.action;
  const reason = asNonEmpty(obj.reason);
  if (action === "drop") {
    return { action: "drop", ...(reason ? { reason } : {}) };
  }
  if (action === "send") {
    const textOverride = typeof obj.textOverride === "string" ? obj.textOverride : undefined;
    const markdown = typeof obj.markdown === "boolean" ? obj.markdown : undefined;
    return {
      action: "send",
      ...(textOverride !== undefined ? { textOverride } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return null;
}

/**
 * Minimal, zero-business-assumption reference InboundFilter that coalesces rapid bursts
 * of messages on the same `scopeKey` within `windowMs` (capped at `maxWaitMs`), then
 * dispatches once with the combined newline-joined `textOverride`.
 */
export function createDebounceInboundFilter(opts?: {
  windowMs?: number;
  maxWaitMs?: number;
}): WorldInboundFilterFn {
  const windowMs = Math.max(0, Math.floor(opts?.windowMs ?? 1_500));
  const maxWaitMs = Math.max(windowMs, Math.floor(opts?.maxWaitMs ?? Math.max(windowMs * 4, 8_000)));
  const scopeWindows = new Map<string, { firstAt: number; lastAt: number; lastEventId: string }>();

  return (ctx: WorldInboundFilterContext): WorldInboundFilterDecision => {
    if (windowMs <= 0) {
      return { action: "dispatch" };
    }
    const now = Date.now();
    const state = scopeWindows.get(ctx.scopeKey);
    const isTimerWakeup = Boolean(
      ctx.deferredMessages &&
        ctx.deferredMessages.some((m) => m.eventId === ctx.eventId) &&
        state?.lastEventId === ctx.eventId,
    );

    if (isTimerWakeup) {
      scopeWindows.delete(ctx.scopeKey);
      const combined = (ctx.deferredMessages ?? [])
        .map((m) => m.text.trim())
        .filter((t) => t.length > 0)
        .join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_flushed",
      };
    }

    const firstAt = state ? state.firstAt : now;
    const waited = now - firstAt;
    if (state && waited >= maxWaitMs) {
      scopeWindows.delete(ctx.scopeKey);
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const m of [...(ctx.deferredMessages ?? []), { eventId: ctx.eventId, text: ctx.text }]) {
        if (seen.has(m.eventId)) continue;
        seen.add(m.eventId);
        const t = m.text.trim();
        if (t) parts.push(t);
      }
      const combined = parts.join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_max_wait",
      };
    }

    scopeWindows.set(ctx.scopeKey, { firstAt, lastAt: now, lastEventId: ctx.eventId });
    const remaining = Math.max(1, Math.min(windowMs, maxWaitMs - waited));
    return {
      action: "defer",
      delayMs: remaining,
      reason: "debounce_wait",
    };
  };
}
