/**
 * Shared route types, validation helpers, HTML renderers, and response helpers for
 * World Management HTTP routes (`/api/world/...`).
 *
 * Strict DAG: ZERO imports from `./index.js`, `./fallbacks.js`, or sibling route modules.
 * ZERO imports from private `@prismshadow/penguin-library-*` packages.
 */
import os from "node:os";
import path from "node:path";
import type { Context } from "hono";
import {
  HttpError,
  badRequest,
  type AppEnv,
} from "@prismshadow/penguin-server/plugin";
import type {
  MessagingHistory,
  ResolveApprovalGuardedResult,
  WorldState,
} from "../../storage/index.js";
import {
  checkBindingCompatibility,
  PLATFORM_SETUP_GUIDES,
  type BindingCompatibilityInput,
} from "../../capabilities/index.js";
import {
  WorldControllerError,
  type WorldLiveController,
  type WorldResolveGuardedOutcome,
} from "../../engine/index.js";
import type {
  WorldAccountTestRequest,
  WorldApprovalKind,
  WorldBackMode,
  WorldChatKind,
  WorldCompatibilityResult,
  WorldDeliveryState,
  WorldDiagnosticResult,
  WorldEmitMode,
  WorldExplainPreset,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldPlatform,
  WorldBotInfo,
} from "../../shared/vocabulary.js";

export { HttpError, badRequest };

/** Minimal structural shape for optional legacy messaging rows (bridge/compat tests). */
export interface LegacyMessagingBindingRow {
  sessionId: string;
  channel: string;
  accountId: string;
  enabled: boolean;
  config: Record<string, unknown>;
}

/** Optional legacy messaging bindings repository shape. */
export interface LegacyMessagingRepoLike {
  listAll(): readonly LegacyMessagingBindingRow[];
  upsert?(input: {
    sessionId: string;
    channel: string;
    accountId: string;
    config: Record<string, unknown>;
  }): unknown;
}

/** Optional legacy messaging bridge runtime status lookup shape. */
export interface LegacyMessagingBridgeLike {
  statusOf(sessionId: string, channel: string): { state?: string } | undefined;
}

export interface WorldRouteDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  messagingRepo?: LegacyMessagingRepoLike;
  messaging?: LegacyMessagingBridgeLike;
  controller?: WorldLiveController;
  /** Optional Penguin data root directory (`<paths.root>`); used for user-editable filter preset scripts. */
  dataRoot?: string;
  /** Optional path to the 0o600 credential store (used to locate sibling 0o600 webhook secret vault). */
  credentialStorePath?: string;
  /** Optional in-memory webhook secret overrides keyed by `github:<botId>` or account name (never logged). */
  webhookSecrets?: Map<string, string>;
}

export function resolveWorldDataRoot(deps: WorldRouteDeps): string {
  if (deps.dataRoot?.trim()) {
    return path.resolve(deps.dataRoot.trim());
  }
  if (deps.credentialStorePath?.trim()) {
    return path.dirname(path.resolve(deps.credentialStorePath.trim()));
  }
  return path.join(os.tmpdir(), "penguin-world-data");
}

/** Alias preserving plural naming convention alongside `WorldRouteDeps`. */
export type WorldRoutesDeps = WorldRouteDeps;

export interface RouteFallbackState {
  credentialPresence: Map<string, boolean>;
  diagnostics: Map<string, WorldDiagnosticResult>;
  oneTimeAuthTokens: Map<string, { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number }>;
}

export function createRouteFallbackState(): RouteFallbackState {
  return {
    credentialPresence: new Map(),
    diagnostics: new Map(),
    oneTimeAuthTokens: new Map(),
  };
}

export const FALLBACK_ONETIME_AUTH_TTL_MS = 5 * 60_000;

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const PLATFORM_HINTS: Readonly<Record<WorldPlatform, string>> = {
  qq: "群聊中通过 @ 机器人触发回复；单次被动回复需在平台时间窗口内完成。",
  feishu: "长连接就绪后可在私聊或群聊中直接对话，支持 Markdown 卡片排版。",
  telegram: "若需群内全量观察，请在 @BotFather 中关闭群组隐私模式（/setprivacy → Disable）。",
  discord: "请确保已在开发者后台开启 Message Content Intent 并授予频道读取与回复权限。",
  wechat: "微信机器人受平台主动消息窗口限制，建议通过互动触发及时回复。",
  github: "配置 GitHub App（App ID、Installation ID、私钥与目标仓库）后，可在 Issue 与 PR 评论中实时响应并拉取上下文。",
};

export const AUTH_PLATFORMS_ORDER: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

// ---- Request Validation Helpers (standalone, matching host HttpError contract) ----

export interface StringRule {
  minLen?: number;
  maxLen?: number;
  pattern?: RegExp;
  label?: string;
}

export function requireString(
  obj: Record<string, unknown>,
  key: string,
  rule: StringRule = {},
): string {
  const v = obj[key];
  const label = rule.label ?? key;
  if (typeof v !== "string") throw badRequest(`${label} must be a string.`);
  if (rule.minLen !== undefined && v.length < rule.minLen) {
    throw badRequest(`${label} must be at least ${rule.minLen} characters.`);
  }
  if (rule.maxLen !== undefined && v.length > rule.maxLen) {
    throw badRequest(`${label} must be at most ${rule.maxLen} characters.`);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(v)) {
    throw badRequest(`${label} has an invalid format.`);
  }
  return v;
}

export function optionalString(
  obj: Record<string, unknown>,
  key: string,
  rule: StringRule = {},
): string | undefined {
  if (obj[key] === undefined) return undefined;
  return requireString(obj, key, rule);
}

export function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  label = key,
): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw badRequest(`${label} must be a boolean.`);
  return v;
}

/** Read the JSON request body (parse failure / non-object -> 400). */
export async function readJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw badRequest("Request body must be valid JSON.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

export async function readOptionalJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("请求体必须为合法的 JSON 对象。");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("请求体必须为 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

// ---- HTML Renderers for One-Time Local Secure Auth Submit ----

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderOneTimeAuthFormHtml(
  code: string,
  platform: WorldPlatform,
  expiresAtIso: string,
): string {
  const guide = PLATFORM_SETUP_GUIDES[platform];
  const platformLabel = PLATFORM_LABELS[platform];
  const fields = guide?.fields ?? [];
  const fieldBlocks = fields
    .map((f) => {
      const inputType = f.secret ? "password" : "text";
      const requiredAttr = f.required ? "required" : "";
      return `
        <div class="field">
          <label for="f_${escapeHtml(f.key)}">${escapeHtml(f.label)}${f.required ? " *" : ""}</label>
          <input id="f_${escapeHtml(f.key)}" name="${escapeHtml(f.key)}" type="${inputType}" placeholder="${escapeHtml(f.placeholder)}" autocomplete="off" ${requiredAttr} />
          ${f.hint ? `<p class="hint">${escapeHtml(f.hint)}</p>` : ""}
        </div>`;
    })
    .join("\n");
  const extraBotIdField =
    platform === "wechat"
      ? `
        <div class="field">
          <label for="f_botId">机器人标识（botId，可选）</label>
          <input id="f_botId" name="botId" type="text" placeholder="例如 wx-bot-1（留空自动生成）" autocomplete="off" />
        </div>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>本机安全提交凭证 · ${escapeHtml(platformLabel)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 520px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .notice { background: #172554; border: 1px solid #1d4ed8; color: #bfdbfe; border-radius: 8px; padding: 12px; font-size: 13px; line-height: 1.5; margin: 14px 0 18px; }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #f8fafc; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
    .hint { font-size: 12px; color: #94a3b8; margin: 5px 0 0; }
    button { width: 100%; padding: 11px 16px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; margin-top: 8px; }
    button:hover { background: #1d4ed8; }
    .meta { font-size: 12px; color: #94a3b8; margin-top: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>本机安全提交 ${escapeHtml(platformLabel)} 凭证</h1>
    <div class="notice">
      <strong>安全保证：</strong>此处填写的密钥仅会直接写入本机凭证保险库，绝不会进入聊天记录或大模型上下文。本一次性链接提交一次后立即失效。
    </div>
    <form method="POST" action="/api/world/auth/onetime/${encodeURIComponent(code)}" autocomplete="off">
      ${fieldBlocks}
      ${extraBotIdField}
      <div class="field">
        <label for="f_botLabel">机器人显示名称（可选）</label>
        <input id="f_botLabel" name="botLabel" type="text" placeholder="例如 我的 ${escapeHtml(platformLabel)} 助手" autocomplete="off" />
      </div>
      <button type="submit">安全写入本机保险库并启用</button>
    </form>
    <p class="meta">链接有效期至：${escapeHtml(expiresAtIso)}</p>
  </main>
</body>
</html>`;
}

export function renderOneTimeAuthGoneHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>一次性链接已失效</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 480px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
    h1 { font-size: 18px; margin: 0 0 10px; color: #fca5a5; }
    p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>一次性安全链接已过期或已使用</h1>
    <p>出于安全保护，每个一次性提交链接仅可使用一次且 5 分钟内有效。如需重新配置，请在终端或对话中重新生成新的提交链接。</p>
  </main>
</body>
</html>`;
}

export function renderOneTimeAuthResultHtml(input: {
  ok: boolean;
  platformLabel: string;
  botId?: string;
  title: string;
  summary: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(input.title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 500px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
    h1 { font-size: 19px; margin: 0 0 10px; color: ${input.ok ? "#86efac" : "#fca5a5"}; }
    p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0 0 8px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(input.title)}</h1>
    <p>平台：${escapeHtml(input.platformLabel)}${input.botId ? `（Bot ID: ${escapeHtml(input.botId)}）` : ""}</p>
    <p>${escapeHtml(input.summary)}</p>
    <p>本一次性链接已立即销毁，页面不回显任何原始密钥，您可以安全关闭此窗口。</p>
  </main>
</body>
</html>`;
}

// ---- Credentials & Identity Parsers ----

export function parseReposList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const out = raw
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    return out.length > 0 ? [...new Set(out)] : undefined;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const out = raw
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
    return out.length > 0 ? [...new Set(out)] : undefined;
  }
  return undefined;
}

export function parseCredentialsInput(raw: unknown): WorldAccountTestRequest["credentials"] | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pick = (key: string) => {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
    return undefined;
  };
  const appId = pick("appId");
  const appSecret = pick("appSecret");
  const token = pick("token");
  const botToken = pick("botToken");
  const installationId = pick("installationId");
  const privateKeyPath =
    typeof obj.privateKeyPath === "string" && obj.privateKeyPath.trim() !== ""
      ? obj.privateKeyPath.trim()
      : undefined;
  const privateKeyPem =
    typeof obj.privateKeyPem === "string" && obj.privateKeyPem.trim() !== ""
      ? obj.privateKeyPem.trim()
      : undefined;
  const webhookSecret = pick("webhookSecret");
  const repos = parseReposList(obj.repos);
  if (
    !appId &&
    !appSecret &&
    !token &&
    !botToken &&
    !installationId &&
    !privateKeyPath &&
    !privateKeyPem &&
    !webhookSecret &&
    !repos
  ) {
    return undefined;
  }
  return {
    ...(appId ? { appId } : {}),
    ...(appSecret ? { appSecret } : {}),
    ...(token ? { token } : {}),
    ...(botToken ? { botToken } : {}),
    ...(installationId ? { installationId } : {}),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(privateKeyPem ? { privateKeyPem } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
    ...(repos ? { repos } : {}),
  };
}

export function hasSecretCredential(creds?: WorldAccountTestRequest["credentials"]): boolean {
  if (!creds) return false;
  return Boolean(
    creds.appSecret ||
      creds.token ||
      creds.botToken ||
      creds.privateKeyPath ||
      creds.privateKeyPem,
  );
}

export function legacyRowHasCredentials(channel: string, config: Record<string, unknown>): boolean {
  if (channel === "qq" || channel === "feishu") {
    return typeof config.appSecret === "string" && config.appSecret.trim().length > 0;
  }
  if (channel === "telegram" || channel === "wechat") {
    return typeof config.botToken === "string" && config.botToken.trim().length > 0;
  }
  return false;
}

export function persistLegacyCredentials(
  deps: WorldRouteDeps,
  platform: WorldPlatform,
  botId: string,
  sessionId: string | undefined,
  credentials: WorldAccountTestRequest["credentials"] | undefined,
): void {
  if (!sessionId || !credentials || !deps.messagingRepo?.upsert) return;
  if (platform === "qq" && credentials.appSecret) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "qq",
      accountId: credentials.appId ?? botId,
      config: {
        appId: credentials.appId ?? botId,
        appSecret: credentials.appSecret,
      },
    });
  } else if (platform === "feishu" && credentials.appSecret) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "feishu",
      accountId: credentials.appId ?? botId,
      config: {
        appId: credentials.appId ?? botId,
        appSecret: credentials.appSecret,
      },
    });
  } else if (platform === "telegram" && (credentials.botToken || credentials.token)) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "telegram",
      accountId: botId,
      config: {
        botToken: credentials.botToken ?? credentials.token,
      },
    });
  }
}

export function decodeDiscordBotIdFromToken(rawToken: string): string | undefined {
  const trimmed = rawToken.trim().replace(/^Bot\s+/i, "");
  const firstDot = trimmed.indexOf(".");
  if (firstDot <= 0) return undefined;
  const seg = trimmed.slice(0, firstDot).replace(/-/g, "+").replace(/_/g, "/");
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, "base64").toString("utf8").trim();
    return /^\d{15,22}$/.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function deriveBotIdFromCredentials(
  platform: WorldPlatform,
  credentials?: WorldAccountTestRequest["credentials"],
): string | undefined {
  if (!credentials) return undefined;
  if (credentials.appId?.trim()) return credentials.appId.trim();
  const tok = (credentials.botToken ?? credentials.token ?? "").trim();
  if (!tok) return undefined;
  if (platform === "telegram") {
    const colon = tok.indexOf(":");
    if (colon > 0) {
      const id = tok.slice(0, colon).trim();
      if (id) return id;
    }
  }
  if (platform === "discord") {
    return decodeDiscordBotIdFromToken(tok);
  }
  return undefined;
}

// ---- Vocabulary Type Guards & Helpers ----

export function isWorldPlatform(v: unknown): v is WorldPlatform {
  return (
    v === "qq" ||
    v === "feishu" ||
    v === "telegram" ||
    v === "discord" ||
    v === "wechat" ||
    v === "github"
  );
}

export function isWorldOnMode(v: unknown): v is WorldOnMode {
  return v === "off" || v === "mention" || v === "all";
}

export function isWorldBackMode(v: unknown): v is WorldBackMode {
  return v === "off" || v === "reply" || v === "send";
}

export function isWorldEmitMode(v: unknown): v is WorldEmitMode {
  return v === "final" || v === "each";
}

export function isWorldChatKind(v: unknown): v is WorldChatKind {
  return v === "private" || v === "group";
}

export function isWorldApprovalKind(v: unknown): v is WorldApprovalKind {
  return (
    v === "cross_group_share" ||
    v === "group_reopen" ||
    v === "file_send" ||
    v === "github_pr_merge" ||
    v === "extension_write"
  );
}

export function isWorldExplainPreset(v: unknown): v is WorldExplainPreset {
  return (
    v === "plain_group" ||
    v === "mention_group" ||
    v === "rich_parts" ||
    v === "channel_button" ||
    v === "topic_button" ||
    v === "board_event"
  );
}

export function isWorldDeliveryState(v: unknown): v is WorldDeliveryState {
  return (
    v === "waiting" ||
    v === "running_deferred" ||
    v === "delivered" ||
    v === "reply_expired" ||
    v === "blocked_target_changed" ||
    v === "uncertain"
  );
}

export function isWorldHookFilterDirection(v: unknown): v is WorldHookFilterDirection {
  return v === "inbound" || v === "outbound";
}

export function isWorldHookFilterOnError(v: unknown): v is WorldHookFilterOnError {
  return v === "drop" || v === "dispatch" || v === "send";
}

export function isWorldOfflineCatchUpMode(v: unknown): v is WorldOfflineCatchUpMode {
  return v === "skip_to_now" || v === "digest_batch" || v === "replay_recent";
}

export function validateFilterOnErrorForDirection(
  rawOnError: unknown,
  direction: WorldHookFilterDirection,
): WorldHookFilterOnError | undefined {
  if (rawOnError === undefined) return undefined;
  if (!isWorldHookFilterOnError(rawOnError)) {
    throw badRequest('onError 必须为 "drop"、"dispatch" 或 "send"。');
  }
  if (direction === "inbound" && rawOnError === "send") {
    throw badRequest('入站过滤器（direction="inbound"）的 onError 仅支持 "drop" 或 "dispatch"。');
  }
  if (direction === "outbound" && rawOnError === "dispatch") {
    throw badRequest('出站过滤器（direction="outbound"）的 onError 仅支持 "drop" 或 "send"。');
  }
  return rawOnError;
}

export function evaluateCompatibility(
  deps: WorldRouteDeps,
  input: BindingCompatibilityInput,
): WorldCompatibilityResult {
  return deps.controller
    ? deps.controller.checkCompatibility(input)
    : checkBindingCompatibility(input);
}

export function mergeCompatibility(
  a: WorldCompatibilityResult | undefined,
  b: WorldCompatibilityResult,
): WorldCompatibilityResult {
  if (!a) return b;
  const rank = (s: WorldCompatibilityResult["status"]) =>
    s === "incompatible" ? 2 : s === "degraded" ? 1 : 0;
  const worst = rank(b.status) > rank(a.status) ? b : a;
  const warnings = [...new Set([...a.warnings, ...b.warnings])];
  return {
    status: worst.status,
    code: worst.code,
    reason: worst.reason,
    warnings,
  };
}

export function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function rethrowControllerError(err: unknown): never {
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  throw err;
}

export function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `item-${Date.now().toString(36)}`;
}

export function friendlyBotState(
  state: string | undefined,
  enabled: boolean,
): { state: WorldBotInfo["state"]; statusLabel: string } {
  if (!enabled) return { state: "disconnected", statusLabel: "未开启" };
  if (state === "connected") return { state: "connected", statusLabel: "已连接" };
  if (state === "connecting") return { state: "configured", statusLabel: "连接中" };
  if (state === "error") return { state: "attention", statusLabel: "需要检查配置" };
  return { state: "configured", statusLabel: "已配置待激活" };
}

export function respondApprovalGuardedOutcome(
  c: Context<AppEnv>,
  outcome: WorldResolveGuardedOutcome | ResolveApprovalGuardedResult,
) {
  if (outcome.status === "not_found") {
    throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
  }
  if (outcome.status === "duplicate") {
    const effect =
      "effect" in outcome
        ? outcome.effect
        : "cachedEffect" in outcome
          ? outcome.cachedEffect
          : undefined;
    return c.json({
      approval: outcome.approval,
      ...(effect ? { effect } : {}),
      duplicate: true,
      guardStatus: "duplicate",
    });
  }
  if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
    const currentViewVersion =
      outcome.status === "stale_view"
        ? outcome.currentViewVersion
        : (outcome.approval.viewVersion ?? 1);
    return c.json(
      {
        error: {
          code: outcome.status,
          message: outcome.reason,
          details: {
            currentViewVersion: String(currentViewVersion),
            status: outcome.approval.status,
          },
        },
        approval: outcome.approval,
      },
      409,
    );
  }
  const effect = "effect" in outcome ? outcome.effect : undefined;
  return c.json({
    approval: outcome.approval,
    ...(effect ? { effect } : {}),
    duplicate: false,
    guardStatus: "accepted",
  });
}
