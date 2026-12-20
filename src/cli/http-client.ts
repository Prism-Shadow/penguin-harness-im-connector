/**
 * Shared types, CLI option parsing, HTTP client, and scope helpers
 * for `penguin world --server <url>`.
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or any sibling command file.
 */
import type { CliCommandStream } from "@prismshadow/penguin-core/cli";
import type {
  WorldAccountRecord,
  WorldApprovalDeliveryResult,
  WorldApprovalRecord,
  WorldAuthAccountSummary,
  WorldAuthChallenge,
  WorldBackMode,
  WorldBindingRecord,
  WorldBotInfo,
  WorldChatKind,
  WorldCompatibilityResult,
  WorldCursorRecord,
  WorldEmitMode,
  WorldExplainResponse,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOnMode,
  WorldOneTimeAuthSubmit,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldRecentSpeakerRecord,
  WorldRelaySessionResult,
  WorldRuntimeReceiverInfo,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldScopeNode,
  WorldStopTurnResult,
  WorldTrustedControllerRecord,
  WorldWorkerRunRecord,
} from "../shared/vocabulary.js";

export type {
  WorldAccountRecord,
  WorldApprovalDeliveryResult,
  WorldApprovalRecord,
  WorldAuthAccountSummary,
  WorldAuthChallenge,
  WorldBackMode,
  WorldBindingRecord,
  WorldBotInfo,
  WorldChatKind,
  WorldCompatibilityResult,
  WorldCursorRecord,
  WorldEmitMode,
  WorldExplainResponse,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOnMode,
  WorldOneTimeAuthSubmit,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldRecentSpeakerRecord,
  WorldRuntimeReceiverInfo,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldScopeNode,
  WorldTrustedControllerRecord,
  WorldWorkerRunRecord,
};

export interface ResolveWorldCliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  moduleDir?: string;
}

export interface WorldCliIo {
  stdout: Pick<CliCommandStream, "write">;
  stderr: Pick<CliCommandStream, "write">;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliPath?: string | null;
  fetchImpl?: typeof fetch;
}

export interface WorldRecipeCard {
  id: string;
  topic: string;
  title: string;
  summary: string;
  whenToUse: string;
  atomicSteps: string[];
  cliExamples: string[];
  safetyNotes?: string[];
}

export interface WorldGuideResponse {
  topic?: string;
  overview: string;
  modelingDocPath: string;
  recipes: WorldRecipeCard[];
}

export type CliWorldStopTurnResult = WorldStopTurnResult & {
  code?: string;
  reason?: string;
};

export type CliWorldRelaySessionResult = WorldRelaySessionResult & {
  code?: string;
  reason?: string;
};

export interface WorldAskResponse {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    reason?: string;
  };
}

export interface WorldActiveSessionSummaryItem {
  scopeKey: string;
  platform: string;
  botId: string;
  chatLabel: string;
  sessionId: string;
  on: string;
  back: string;
  isPassThrough?: boolean;
  activeTurn?: boolean;
  workerStatus?: string;
  workerBranch?: string;
  prUrl?: string;
}

export interface WorldActiveSessionsResponse {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

export const VALID_PLATFORMS = new Set<string>([
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
]);
export const VALID_ON_MODES = new Set<string>(["off", "mention", "all"]);
export const VALID_BACK_MODES = new Set<string>(["off", "reply", "send"]);
export const VALID_EMIT_MODES = new Set<string>(["final", "each"]);
export const VALID_CHAT_KINDS = new Set<string>(["group", "private"]);
export const VALID_MEMBER_TOOL_POLICIES = new Set<string>([
  "chat_only",
  "workspace_readonly",
  "inherit",
]);
export const VALID_APPROVAL_STATUSES = new Set<string>(["pending", "approved", "rejected"]);
export const VALID_GRANULARITIES = new Set<string>(["per_channel", "per_account"]);
export const VALID_GROUP_JOIN_POLICIES = new Set<string>(["discover_only", "auto_session"]);
export const VALID_FILTER_KINDS = new Set<string>(["debounce", "command"]);
export const VALID_FILTER_DIRECTIONS = new Set<string>(["inbound", "outbound"]);
export const VALID_FILTER_ON_ERRORS = new Set<string>(["drop", "dispatch", "send"]);
export const VALID_WORKER_STATUSES = new Set<string>([
  "running",
  "completed",
  "failed",
  "awaiting_human",
]);

/** Options whose immediately following token is a value (not another global flag). */
export const KNOWN_VALUE_OPTIONS = new Set<string>([
  "--scope",
  "--session",
  "--name",
  "--platform",
  "--bot",
  "--bot-id",
  "--chat-kind",
  "--chat-label",
  "--topic",
  "--on",
  "--back",
  "--emit",
  "--limit",
  "--since",
  "--since-seq",
  "--before-seq",
  "--seq",
  "--meta",
  "--to",
  "--title",
  "--preset",
  "--text",
  "--consumer",
  "--event-type",
  "--sender",
  "--action",
  "--args",
  "--event",
  "--label",
  "--chat",
  "--policy",
  "--status",
  "--version",
  "--note",
  "--image",
  "--file",
  "--agent",
  "--app-id",
  "--app-secret",
  "--bot-token",
  "--installation-id",
  "--private-key-path",
  "--repos",
  "--granularity",
  "--group-join-policy",
  "--timeout-sec",
  "--type",
  "--kind",
  "--direction",
  "--binding",
  "--on-error",
  "--inbound-filter",
  "--outbound-filter",
  "--inbound-script",
  "--outbound-script",
  "--window-ms",
  "--max-wait-ms",
  "--command",
  "--timeout-ms",
  "--repo",
  "--branch",
  "--notify",
  "--reason",
  "--from",
  "--question",
  "--options",
  "--account",
]);

export interface ExtractedServerFlags {
  serverUrl?: string;
  token?: string;
  cookie?: string;
  hasServerFlag: boolean;
  rest: string[];
  error?: string;
}

export function extractGlobalServerFlags(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ExtractedServerFlags {
  let serverFlag: string | undefined;
  let tokenFlag: string | undefined;
  let cookieFlag: string | undefined;
  let hasServerFlag = false;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === "--server") {
      hasServerFlag = true;
      if (i + 1 >= args.length) {
        return {
          hasServerFlag: true,
          rest,
          error: "参数 --server 缺少服务端地址，例如：--server http://127.0.0.1:7369",
        };
      }
      serverFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (arg.startsWith("--server=")) {
      hasServerFlag = true;
      serverFlag = arg.slice("--server=".length);
      continue;
    }
    const inAuthSet = rest[0] === "auth" && rest[1] === "set";
    if (!inAuthSet && arg === "--token") {
      if (i + 1 >= args.length) {
        return {
          hasServerFlag,
          rest,
          error: "参数 --token 缺少认证凭据。",
        };
      }
      tokenFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (!inAuthSet && arg.startsWith("--token=")) {
      tokenFlag = arg.slice("--token=".length);
      continue;
    }
    if (inAuthSet && arg === "--token" && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    if (!inAuthSet && arg === "--prompt" && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    if (arg === "--cookie") {
      if (i + 1 >= args.length) {
        return {
          hasServerFlag,
          rest,
          error: "参数 --cookie 缺少 Cookie 字符串。",
        };
      }
      cookieFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (arg.startsWith("--cookie=")) {
      cookieFlag = arg.slice("--cookie=".length);
      continue;
    }
    if (KNOWN_VALUE_OPTIONS.has(arg) && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    rest.push(arg);
  }

  if (hasServerFlag && !serverFlag?.trim()) {
    return {
      hasServerFlag: true,
      rest,
      error: "参数 --server 不能为空，请提供 http:// 或 https:// 开头的服务端地址。",
    };
  }

  const envServer = env.PENGUIN_SERVER_URL?.trim();
  const envToken = env.PENGUIN_AUTH_TOKEN?.trim();
  const envCookie = env.PENGUIN_COOKIE?.trim();
  const resolvedServer = serverFlag?.trim() || envServer || undefined;
  const resolvedToken = tokenFlag?.trim() || envToken || undefined;
  const resolvedCookie = cookieFlag?.trim() || envCookie || undefined;

  return {
    ...(resolvedServer ? { serverUrl: resolvedServer } : {}),
    ...(resolvedToken ? { token: resolvedToken } : {}),
    ...(resolvedCookie ? { cookie: resolvedCookie } : {}),
    hasServerFlag,
    rest,
  };
}

/** Strips any embedded userinfo so error messages never leak URL credentials. */
export function formatSafeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "(无效地址)";
  }
}

/** Ensures sensitive token/cookie/secret strings are never echoed to stdout or stderr. */
export function redactSecret(
  text: string,
  token?: string,
  cookie?: string,
  extraSecrets?: readonly string[],
): string {
  let out = text;
  if (token) out = out.split(token).join("[REDACTED]");
  if (cookie) out = out.split(cookie).join("[REDACTED]");
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length > 0) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  return out;
}

export function normalizeServerBaseUrl(rawUrl: string): { baseUrl: string } | { error: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      error:
        "无效的服务端地址（--server / PENGUIN_SERVER_URL）：请提供 http:// 或 https:// 开头的完整 URL。",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      error: "服务端地址协议不支持：仅支持 http:// 或 https://。",
    };
  }
  return { baseUrl: trimmed.replace(/\/+$/, "") };
}

export function buildAuthHeaders(token?: string, cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  if (token) {
    if (token.includes("=")) {
      headers.Cookie = headers.Cookie ? `${headers.Cookie}; ${token}` : token;
    } else {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

export interface HttpCallOk<T> {
  ok: true;
  status: number;
  data: T;
}

export interface HttpCallErr {
  ok: false;
  status?: number;
  data?: unknown;
  message: string;
}

export function extractApiErrorMessage(payload: unknown, rawText: string): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)) {
      const errObj = obj.error as Record<string, unknown>;
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        return errObj.message.trim();
      }
      if (typeof errObj.code === "string" && errObj.code.trim()) {
        return errObj.code.trim();
      }
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.error.trim();
    }
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
  }
  const cleanText = rawText.trim();
  if (cleanText.length > 0 && cleanText.length <= 300) {
    return cleanText;
  }
  return "请求失败";
}

export interface WorldServerRequestConfig {
  baseUrl: string;
  token?: string;
  cookie?: string;
  fetchImpl: typeof fetch;
}

export async function worldServerFetch<T>(
  config: WorldServerRequestConfig,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  apiPath: string,
  body?: unknown,
  extraSecrets?: readonly string[],
): Promise<HttpCallOk<T> | HttpCallErr> {
  const url = `${config.baseUrl}${apiPath}`;
  const headers = buildAuthHeaders(config.token, config.cookie);
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    response = await config.fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = redactSecret(rawReason, config.token, config.cookie, extraSecrets);
    return {
      ok: false,
      message: `无法连接到 Penguin Server（${formatSafeBaseUrl(config.baseUrl)}）：${reason}`,
    };
  }

  const rawText = await response.text();
  let parsed: unknown = undefined;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const detail = redactSecret(
      extractApiErrorMessage(parsed, rawText),
      config.token,
      config.cookie,
      extraSecrets,
    );
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `鉴权失败（HTTP ${response.status}）：${detail}（请检查 --token、--cookie 或 PENGUIN_AUTH_TOKEN）`,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `资源不存在（HTTP 404）：${detail}`,
      };
    }
    if (response.status === 422) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `规则不兼容或校验未通过（HTTP 422）：${detail}`,
      };
    }
    return {
      ok: false,
      status: response.status,
      data: parsed,
      message: `服务端返回错误（HTTP ${response.status}）：${detail}`,
    };
  }

  if (parsed === undefined) {
    return {
      ok: false,
      message: `服务端返回了非 JSON 响应（HTTP ${response.status}）。`,
    };
  }

  return { ok: true, status: response.status, data: parsed as T };
}

export const requestWorldApi = worldServerFetch;

export interface DerivedScopeParts {
  platform?: WorldPlatform | "board";
  botId?: string;
  chatKind?: WorldChatKind;
  chatLabel?: string;
  topicLabel?: string;
}

/**
 * Derives `platform`, `botId`, `chatKind`, `chatLabel`, and `topicLabel` from a standard
 * World `scopeKey` such as `qq/bot1/group/12345` or `telegram/tg1/group/-1001/topic/42`.
 */
export function deriveScopeParts(scopeKey: string): DerivedScopeParts {
  const parts = scopeKey
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return {};

  const rawPlatform = parts[0]!.toLowerCase();
  const platform: WorldPlatform | "board" | undefined = VALID_PLATFORMS.has(rawPlatform)
    ? (rawPlatform as WorldPlatform)
    : rawPlatform === "board"
      ? "board"
      : undefined;

  const botId = parts[1] || undefined;
  if (platform === "github") {
    if (parts[2] === "repo" && parts[3] && parts[4]) {
      const repoLabel = `${parts[3]}/${parts[4]}`;
      const topicLabel =
        (parts[5] === "issue" ||
          parts[5] === "pr" ||
          parts[5] === "discussion" ||
          parts[5] === "thread" ||
          parts[5] === "topic") &&
        parts[6]
          ? parts[5] === "discussion"
            ? `Discussion #${parts[6]}`
            : `#${parts[6]}`
          : undefined;
      return {
        platform: "github",
        ...(botId ? { botId } : {}),
        chatKind: "group",
        chatLabel: repoLabel,
        ...(topicLabel ? { topicLabel } : {}),
      };
    }
    if (
      (parts[2] === "group" || parts[2] === "private") &&
      parts[3] &&
      parts[4] &&
      (parts[5] === "thread" || parts[5] === "topic") &&
      parts[6]
    ) {
      return {
        platform: "github",
        ...(botId ? { botId } : {}),
        chatKind: parts[2] === "private" ? "private" : "group",
        chatLabel: `${parts[3]}/${parts[4]}`,
        topicLabel: `#${parts[6]}`,
      };
    }
  }
  const kindToken = parts[2]?.toLowerCase();
  const chatKind: WorldChatKind | undefined =
    kindToken === "private" || kindToken === "dm" || kindToken === "c2c" || kindToken === "direct"
      ? "private"
      : kindToken
        ? "group"
        : undefined;
  const chatLabel = parts[3] || undefined;
  const topicLabel =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;

  return {
    ...(platform ? { platform } : {}),
    ...(botId ? { botId } : {}),
    ...(chatKind ? { chatKind } : {}),
    ...(chatLabel ? { chatLabel } : {}),
    ...(topicLabel ? { topicLabel } : {}),
  };
}

export interface ParsedSubcommandArgs {
  positionals: string[];
  strings: Record<string, string>;
  stringLists: Record<string, string[]>;
  booleans: Record<string, boolean>;
  error?: string;
}

export function parseSubcommandArgs(
  args: readonly string[],
  spec: {
    stringFlags?: readonly string[];
    repeatableStringFlags?: readonly string[];
    booleanFlags?: readonly string[];
    negatableBooleans?: readonly string[];
  },
): ParsedSubcommandArgs {
  const stringSet = new Set(spec.stringFlags ?? []);
  const repeatSet = new Set(spec.repeatableStringFlags ?? []);
  const boolSet = new Set(spec.booleanFlags ?? []);
  const negSet = new Set(spec.negatableBooleans ?? []);
  const positionals: string[] = [];
  const strings: Record<string, string> = {};
  const stringLists: Record<string, string[]> = {};
  const booleans: Record<string, boolean> = {};

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      booleans.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const rawName = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const inlineValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    if (repeatSet.has(rawName)) {
      let val: string;
      if (inlineValue !== undefined) {
        val = inlineValue;
      } else {
        if (i + 1 >= args.length) {
          return {
            positionals,
            strings,
            stringLists,
            booleans,
            error: `参数 --${rawName} 缺少值。`,
          };
        }
        val = args[i + 1]!;
        i += 1;
      }
      const list = stringLists[rawName] ?? [];
      list.push(val);
      stringLists[rawName] = list;
      continue;
    }

    if (stringSet.has(rawName)) {
      if (inlineValue !== undefined) {
        strings[rawName] = inlineValue;
      } else {
        if (i + 1 >= args.length) {
          return {
            positionals,
            strings,
            stringLists,
            booleans,
            error: `参数 --${rawName} 缺少值。`,
          };
        }
        strings[rawName] = args[i + 1]!;
        i += 1;
      }
      continue;
    }

    if (boolSet.has(rawName)) {
      if (inlineValue === undefined || inlineValue === "true" || inlineValue === "1") {
        booleans[rawName] = true;
      } else if (inlineValue === "false" || inlineValue === "0") {
        booleans[rawName] = false;
      } else {
        return {
          positionals,
          strings,
          stringLists,
          booleans,
          error: `布尔参数 --${rawName} 的值无效（仅支持 true 或 false）。`,
        };
      }
      continue;
    }

    if (rawName.startsWith("no-") && negSet.has(rawName.slice(3))) {
      const target = rawName.slice(3);
      booleans[target] = false;
      continue;
    }

    return {
      positionals,
      strings,
      stringLists,
      booleans,
      error: `未知参数：--${rawName}`,
    };
  }

  return { positionals, strings, stringLists, booleans };
}

/** Parses a script command string such as `node scripts/prob30.mjs --rate 0.3` into command + args. */
export function parseCommandScriptString(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        cur += trimmed[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  if (tokens.length === 0) return null;
  return { command: tokens[0]!, args: tokens.slice(1) };
}
