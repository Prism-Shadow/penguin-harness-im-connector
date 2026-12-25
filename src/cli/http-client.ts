/**
 * Shared types, CLI option parsing, HTTP client, and scope helpers
 * for `penguin world [--server <url>]`.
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
  WorldExtensionRunInput,
  WorldExtensionRunResult,
  WorldFilterRevisionRecord,
  WorldFilterTestResult,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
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
  WorldExtensionRunInput,
  WorldExtensionRunResult,
  WorldFilterRevisionRecord,
  WorldFilterTestResult,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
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

/** Runtime IO surface injected into `runWorldCli` (streams, env, and fetch override). */
export interface WorldCliIo {
  stdout: Pick<CliCommandStream, "write">;
  stderr: Pick<CliCommandStream, "write">;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  cwd?: string;
  env?: NodeJS.ProcessEnv;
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
  "web_readonly",
  "workspace_readonly",
  "inherit",
]);
export const VALID_APPROVAL_STATUSES = new Set<string>(["pending", "approved", "rejected"]);
export const VALID_GRANULARITIES = new Set<string>(["per_channel", "per_account"]);
export const VALID_GROUP_JOIN_POLICIES = new Set<string>(["discover_only", "auto_session"]);
export const VALID_FILTER_KINDS = new Set<string>(["debounce", "command"]);
export const VALID_FILTER_DIRECTIONS = new Set<string>(["inbound", "outbound"]);
export const VALID_FILTER_ON_ERRORS = new Set<string>(["drop", "dispatch", "send"]);
export const VALID_OFFLINE_CATCHUP_MODES = new Set<string>([
  "skip_to_now",
  "digest_batch",
  "replay_recent",
]);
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
  "--json-sample",
  "--offline-catchup",
  "--template",
  "--mode",
  "--prefix",
  "--description",
  "--sub-type",
  "--outbound-text",
  "--schedule",
  "--rev",
  "--revision",
  "--read",
  "--set",
  "--pack",
  "--scopes",
  "--format",
  "--out",
]);

export interface ExtractedServerFlags {
  serverUrl?: string;
  token?: string;
  cookie?: string;
  hasServerFlag: boolean;
  rest: string[];
  error?: string;
}

function tryConsumeFlagArg(
  args: readonly string[],
  idx: number,
  flagName: string,
  missingError: string,
): { matched: true; value: string; nextIdx: number; error?: string } | { matched: false } {
  const arg = args[idx]!;
  if (arg === flagName) {
    if (idx + 1 >= args.length) return { matched: true, value: "", nextIdx: idx, error: missingError };
    return { matched: true, value: args[idx + 1]!, nextIdx: idx + 1 };
  }
  const prefix = `${flagName}=`;
  if (arg.startsWith(prefix)) {
    return { matched: true, value: arg.slice(prefix.length), nextIdx: idx };
  }
  return { matched: false };
}

function buildExtractedServerFlags(
  flags: { serverFlag?: string; tokenFlag?: string; cookieFlag?: string; hasServerFlag: boolean; rest: string[] },
  env: NodeJS.ProcessEnv,
): ExtractedServerFlags {
  if (flags.hasServerFlag && !flags.serverFlag?.trim()) {
    return {
      hasServerFlag: true,
      rest: flags.rest,
      error: "参数 --server 不能为空，请提供 http:// 或 https:// 开头的服务端地址。",
    };
  }
  const out: ExtractedServerFlags = { hasServerFlag: flags.hasServerFlag, rest: flags.rest };
  const resolvedServer = flags.serverFlag?.trim() || env.PENGUIN_SERVER_URL?.trim();
  const resolvedToken = flags.tokenFlag?.trim() || env.PENGUIN_AUTH_TOKEN?.trim();
  const resolvedCookie = flags.cookieFlag?.trim() || env.PENGUIN_COOKIE?.trim();
  if (resolvedServer) out.serverUrl = resolvedServer;
  if (resolvedToken) out.token = resolvedToken;
  if (resolvedCookie) out.cookie = resolvedCookie;
  return out;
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
    const serverOpt = tryConsumeFlagArg(
      args, i, "--server", "参数 --server 缺少服务端地址，例如：--server http://127.0.0.1:7369",
    );
    if (serverOpt.matched) {
      hasServerFlag = true;
      if (serverOpt.error) return { hasServerFlag: true, rest, error: serverOpt.error };
      serverFlag = serverOpt.value;
      i = serverOpt.nextIdx;
      continue;
    }
    const inAuthSet = rest[0] === "auth" && rest[1] === "set";
    if (!inAuthSet) {
      const tokenOpt = tryConsumeFlagArg(args, i, "--token", "参数 --token 缺少认证凭据。");
      if (tokenOpt.matched) {
        if (tokenOpt.error) return { hasServerFlag, rest, error: tokenOpt.error };
        tokenFlag = tokenOpt.value;
        i = tokenOpt.nextIdx;
        continue;
      }
    }
    const cookieOpt = tryConsumeFlagArg(args, i, "--cookie", "参数 --cookie 缺少 Cookie 字符串。");
    if (cookieOpt.matched) {
      if (cookieOpt.error) return { hasServerFlag, rest, error: cookieOpt.error };
      cookieFlag = cookieOpt.value;
      i = cookieOpt.nextIdx;
      continue;
    }
    const passThroughPair =
      (inAuthSet && arg === "--token") || (!inAuthSet && arg === "--prompt") || KNOWN_VALUE_OPTIONS.has(arg);
    if (passThroughPair && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    rest.push(arg);
  }

  return buildExtractedServerFlags({ serverFlag, tokenFlag, cookieFlag, hasServerFlag, rest }, env);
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

export async function runExtensionCommand(
  config: WorldServerRequestConfig,
  input: Pick<
    WorldExtensionRunInput,
    "commandText" | "name" | "command" | "args" | "scopeKey" | "deliver"
  >,
): Promise<HttpCallOk<WorldExtensionRunResult> | HttpCallErr> {
  return await requestWorldApi<WorldExtensionRunResult>(
    config,
    "POST",
    "/api/world/extensions/run",
    input,
  );
}

export interface DerivedScopeParts {
  platform?: WorldPlatform | "board";
  botId?: string;
  chatKind?: WorldChatKind;
  chatLabel?: string;
  topicLabel?: string;
}

const GITHUB_SCOPE_THREAD_SEGS = new Set(["issue", "pr", "discussion", "thread", "topic"]);
const PRIVATE_CHAT_TOKENS = new Set(["private", "dm", "c2c", "direct"]);

function deriveGitHubScopeParts(parts: string[], botId?: string): DerivedScopeParts | null {
  const kindSeg = parts[2];
  const owner = parts[3];
  const repo = parts[4];
  if (!owner || !repo) return null;
  const subSeg = parts[5];
  const numSeg = parts[6];

  if (kindSeg === "repo") {
    const topicLabel =
      subSeg && GITHUB_SCOPE_THREAD_SEGS.has(subSeg) && numSeg
        ? subSeg === "discussion"
          ? `Discussion #${numSeg}`
          : `#${numSeg}`
        : undefined;
    return {
      platform: "github",
      ...(botId ? { botId } : {}),
      chatKind: "group",
      chatLabel: `${owner}/${repo}`,
      ...(topicLabel ? { topicLabel } : {}),
    };
  }
  if ((kindSeg === "group" || kindSeg === "private") && (subSeg === "thread" || subSeg === "topic") && numSeg) {
    return {
      platform: "github",
      ...(botId ? { botId } : {}),
      chatKind: kindSeg,
      chatLabel: `${owner}/${repo}`,
      topicLabel: `#${numSeg}`,
    };
  }
  return null;
}

/**
 * Derives `platform`, `botId`, `chatKind`, `chatLabel`, and `topicLabel` from a standard
 * World `scopeKey` such as `qq/bot1/group/12345` or `telegram/tg1/group/-1001/topic/42`.
 */
export function deriveScopeParts(scopeKey: string): DerivedScopeParts {
  const parts = scopeKey.split("/").map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length === 0) return {};

  const rawPlatform = parts[0]!.toLowerCase();
  const platform: WorldPlatform | "board" | undefined = VALID_PLATFORMS.has(rawPlatform)
    ? (rawPlatform as WorldPlatform)
    : rawPlatform === "board"
      ? "board"
      : undefined;

  const botId = parts[1] || undefined;
  if (platform === "github") {
    const ghParts = deriveGitHubScopeParts(parts, botId);
    if (ghParts) return ghParts;
  }

  const kindToken = parts[2]?.toLowerCase();
  const chatKind: WorldChatKind | undefined = kindToken
    ? PRIVATE_CHAT_TOKENS.has(kindToken) ? "private" : "group"
    : undefined;
  const chatLabel = parts[3] || undefined;
  const topicLabel = (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;

  const out: DerivedScopeParts = {};
  if (platform) out.platform = platform;
  if (botId) out.botId = botId;
  if (chatKind) out.chatKind = chatKind;
  if (chatLabel) out.chatLabel = chatLabel;
  if (topicLabel) out.topicLabel = topicLabel;
  return out;
}

export interface ParsedSubcommandArgs {
  positionals: string[];
  strings: Record<string, string>;
  stringLists: Record<string, string[]>;
  booleans: Record<string, boolean>;
  error?: string;
}

function readSubcommandValue(
  args: readonly string[],
  idx: number,
  rawName: string,
  inlineValue: string | undefined,
): { ok: true; value: string; nextIdx: number } | { ok: false; error: string } {
  if (inlineValue !== undefined) return { ok: true, value: inlineValue, nextIdx: idx };
  if (idx + 1 >= args.length) return { ok: false, error: `参数 --${rawName} 缺少值。` };
  return { ok: true, value: args[idx + 1]!, nextIdx: idx + 1 };
}

function parseBooleanInlineValue(rawName: string, inlineValue: string | undefined): { ok: true; value: boolean } | { ok: false; error: string } {
  if (inlineValue === undefined || inlineValue === "true" || inlineValue === "1") return { ok: true, value: true };
  if (inlineValue === "false" || inlineValue === "0") return { ok: true, value: false };
  return { ok: false, error: `布尔参数 --${rawName} 的值无效（仅支持 true 或 false）。` };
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
      const val = readSubcommandValue(args, i, rawName, inlineValue);
      if (!val.ok) return { positionals, strings, stringLists, booleans, error: val.error };
      i = val.nextIdx;
      (stringLists[rawName] ??= []).push(val.value);
      continue;
    }
    if (stringSet.has(rawName)) {
      const val = readSubcommandValue(args, i, rawName, inlineValue);
      if (!val.ok) return { positionals, strings, stringLists, booleans, error: val.error };
      i = val.nextIdx;
      strings[rawName] = val.value;
      continue;
    }
    if (boolSet.has(rawName)) {
      const val = parseBooleanInlineValue(rawName, inlineValue);
      if (!val.ok) return { positionals, strings, stringLists, booleans, error: val.error };
      booleans[rawName] = val.value;
      continue;
    }
    if (rawName.startsWith("no-") && negSet.has(rawName.slice(3))) {
      booleans[rawName.slice(3)] = false;
      continue;
    }
    return { positionals, strings, stringLists, booleans, error: `未知参数：--${rawName}` };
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
