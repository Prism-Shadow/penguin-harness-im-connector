/**
 * World Auth Vault, One-Time Submit Tokens, First-Owner Claim & Auth Flow Challenges.
 *
 * Responsibilities:
 * - Re-exported L1 credential & webhook secret vault helpers (`0o600` atomic writes)
 * - `getWorldAuthChallengeKind`, `buildWorldAuthChallenge` (CLI-first three-surface guides)
 * - 5-minute single-use `OneTimeAuthTokenManager` (zero secrets stored)
 * - First-message pending owner claims (`listPendingOwnerClaims`, `claimFirstOwner`)
 * - Re-exports staged local & live protocol probes from `./auth-probes.js`
 *
 * ZERO imports from `controller.ts`.
 */
import { randomBytes } from "node:crypto";
import type { WorldState } from "../storage/index.js";
import { PLATFORM_SETUP_GUIDES } from "../capabilities/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldSessionGranularity,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldAuthChallengeKind,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDiagnosticResult,
  type WorldOneTimeAuthSubmit,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldTransportStatusInfo,
  type WorldTrustedControllerRecord,
} from "../shared/vocabulary.js";
import {
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  WorldControllerError,
  type MountedReceiverEntry,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldSessionRecord,
} from "./runtime-bridge.js";
import {
  testAccountConnection,
  testLiveConnection,
  type AuthProbeHost,
} from "./auth-probes.js";

export { testAccountConnection, testLiveConnection, type AuthProbeHost };

export const ONETIME_AUTH_TTL_MS = 5 * 60_000;

export const WORLD_AUTH_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

export interface WorldAuthPlatformSummary {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  qrSupported: boolean;
  accountCount: number;
  connectedCount: number;
}

export interface WorldAuthStatusResponse {
  accounts: WorldAuthAccountSummary[];
  pendingOwners: WorldPendingOwnerClaim[];
  platforms: WorldAuthPlatformSummary[];
  [key: string]: unknown;
}

export interface WorldStartAuthFlowResult extends WorldAuthChallenge {
  challenge: WorldAuthChallenge;
  existingAccounts: WorldAuthAccountSummary[];
}

export interface WorldClaimFirstOwnerInput {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface WorldClaimFirstOwnerResult {
  ok: true;
  accountName: string;
  controller: WorldTrustedControllerRecord;
  binding?: WorldBindingRecord;
  sessionId?: string;
  summary: string;
  [key: string]: unknown;
}

// ---- Re-exported L1 Isolated Credential & Webhook Secret Vault ----
import {
  getWebhookSecret,
  hasWebhookSecret,
  loadCredentialVaultFile,
  maskSecretValue,
  mergeLegacyCredentials,
  redactCredentialRecord,
  resolveWebhookSecretVaultPath,
  saveCredentialVaultFile,
  saveWebhookSecret,
} from "../storage/auth-vault.js";
export {
  getWebhookSecret,
  hasWebhookSecret,
  loadCredentialVaultFile,
  maskSecretValue,
  mergeLegacyCredentials,
  redactCredentialRecord,
  resolveWebhookSecretVaultPath,
  saveCredentialVaultFile,
  saveWebhookSecret,
};

// ---- Auth Challenges ----

export function getWorldAuthChallengeKind(platform: WorldPlatform): WorldAuthChallengeKind {
  if (platform === "qq" || platform === "wechat") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

/**
 * Builds a CLI-first, three-surface-compatible auth challenge for `platform` (ZERO secrets).
 * Guides Desktop WebUI, pure IM fallback, and local CLI without ever placing raw tokens in prompts.
 */
export function buildWorldAuthChallenge(
  platform: WorldPlatform,
  opts?: { serverUrl?: string },
): WorldAuthChallenge {
  const serverBase = (opts?.serverUrl?.trim() || "http://127.0.0.1:4096").replace(/\/+$/, "");
  const webUrl = serverBase;
  const guide = PLATFORM_SETUP_GUIDES[platform];
  const platformLabel = PLATFORM_LABELS[platform];
  const fields = (guide?.fields ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    required: f.required,
    ...(f.secret !== undefined ? { secret: f.secret } : {}),
    ...(f.hint ? { hint: f.hint } : {}),
  }));

  if (platform === "qq") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入 QQ 机器人（支持扫码或开放平台凭证）",
      summary: "桌面端/WebUI 支持扫码登录，也支持通过本机 CLI 提交 QQ 开放平台 App ID 与 App Secret。",
      steps: [
        `方式 A（本机安全录入 / 扫码）：打开 Penguin 桌面端（${webUrl}）左侧「World 远程控制」面板、直接在聊天内安全接入卡（WorldOnboardCard）或 5 分钟一次性安全链接（/api/world/auth/onetime/:token）提交凭证，也可通过扫码接口（/api/world/auth/qr/qq）绑定。`,
        "方式 B（正式开放平台 Bot）：在终端执行下方 `penguin world` CLI 命令安全提交 App ID 与 App Secret。",
        "接入上线后，向机器人发一句「你好」，随后即可通过首消息一键认主，无需手抄 OpenID。",
      ],
      cliCommand: "penguin world --server auth set qq --bot-id <appId> --app-secret <secret>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/world/auth/qr/qq",
      fields,
      securityNotice:
        "安全提示：严禁将 App Secret、Bot Token 或私钥直接粘贴进第三方聊天记录或大模型对话中；请始终通过本机终端 CLI 或本机 WebUI 保险库提交。",
    };
  }

  if (platform === "wechat") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入微信机器人（支持扫码登录或本机凭证）",
      summary: "支持通过本机扫码流程连接微信，或通过本机 CLI 提交 Bot Token，凭证仅存本机 0o600 保险库。",
      steps: [
        `方式 A（本机安全录入 / 扫码）：打开 Penguin 桌面端（${webUrl}）左侧「World 远程控制」面板、在聊天内安全接入卡（WorldOnboardCard）或 5 分钟一次性安全链接（/api/world/auth/onetime/:token）提交凭证，也可通过扫码接口（/api/world/auth/qr/wechat）发起扫码登录。`,
        "方式 B（CLI 提交）：在终端运行下方 `penguin world` 命令写入本机凭证保险库并自动探活。",
        "连上后在手机端发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
      ],
      cliCommand: "penguin world --server auth set wechat --bot-id <botId> --token <token>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/world/auth/qr/wechat",
      fields,
      securityNotice:
        "安全提示：严禁将微信 Token 或扫码凭证发到第三方群聊或大模型上下文中；请在终端或本机 WebUI 完成授权。",
    };
  }

  if (platform === "github") {
    return {
      platform,
      platformLabel,
      kind: "app_key",
      title: "接入 GitHub App（本地 .pem 私钥 RS256 签发）",
      summary: "只需提供 GitHub App ID、Installation ID、本机 .pem 私钥路径与目标仓库，私钥绝不离开本机。",
      steps: [
        "在 GitHub Settings → Developer settings → GitHub Apps 创建或选择应用，记录 App ID、Installation ID 并下载 .pem 私钥文件到本地。",
        "在终端执行下方 CLI 命令（传入本地 --private-key-path），系统会自动验签并探活目标仓库权限。",
        "上线后可配置 per_account 作为轻量 Router，配合精确 PR Scope 绑定实现 Worker 直通。",
      ],
      cliCommand:
        "penguin world --server auth set github --app-id <appId> --installation-id <installationId> --private-key-path <pemPath> --repos owner/repo",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 .pem 私钥明文粘贴进任何聊天窗口或大模型 Prompt 中；请仅传递本机文件路径 --private-key-path 或在本机 WebUI 提交。",
    };
  }

  if (platform === "telegram") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Telegram 机器人（BotFather Token）",
      summary: "2 步完成接入：获取 BotFather Token 后通过本机 CLI 或本机 WebUI 安全提交，自动识别 Bot ID 与身份。",
      steps: [
        "在 Telegram 中找到 @BotFather，发送 /newbot 创建机器人并复制 Bot Token（如需群内全量旁听，再执行 /setprivacy → Disable）。",
        `在本机终端运行下方 \`penguin world\` CLI 命令，或打开桌面端（${webUrl}）「World 远程控制」面板、聊天内安全接入卡（WorldOnboardCard）及 5 分钟一次性安全链接（/api/world/auth/onetime/:token）提交 Token。`,
        "上线后给机器人私聊发一句「你好」，即可通过首消息自动认主并绑定私聊。",
      ],
      cliCommand: "penguin world --server auth set telegram",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Telegram Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 安全表单提交。",
    };
  }

  if (platform === "discord") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Discord 机器人（Bot Token）",
      summary: "开启 Message Content Intent 后通过本机 CLI 或 WebUI 提交 Bot Token，自动解析 Bot ID 并检测权限。",
      steps: [
        "在 Discord Developer Portal 创建应用，打开 Bot → Privileged Gateway Intents → 启用 Message Content Intent，复制 Bot Token。",
        `在本机终端运行下方 \`penguin world\` CLI 命令，或打开桌面端（${webUrl}）「World 远程控制」面板、聊天内安全接入卡（WorldOnboardCard）及 5 分钟一次性安全链接（/api/world/auth/onetime/:token）安全保存 Token。`,
        "邀请机器人进服务器并在频道或私聊发一句「你好」，随后可一键认主。",
      ],
      cliCommand: "penguin world --server auth set discord",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Discord Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 提交。",
    };
  }

  return {
    platform: "feishu",
    platformLabel,
    kind: "credential_input",
    title: "接入飞书应用机器人（App ID + App Secret）",
    summary: "开启飞书长连接订阅后，通过本机 CLI 或本机 WebUI 提交 App ID 与 App Secret，自动换令牌探活。",
    steps: [
      "在飞书开放平台创建企业自建应用，开启「机器人」能力与「长连接接收事件（im.message.receive_v1）」，发布版本并复制 App ID 与 App Secret。",
      `在本机终端运行下方 \`penguin world\` CLI 命令，或打开桌面端（${webUrl}）「World 远程控制」面板、聊天内安全接入卡（WorldOnboardCard）及 5 分钟一次性安全链接（/api/world/auth/onetime/:token）安全提交凭证。`,
      "上线后给飞书机器人私聊发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
    ],
    cliCommand: "penguin world --server auth set feishu",
    webUrl,
    qrSupported: false,
    fields,
    securityNotice:
      "安全提示：严禁将飞书 App Secret 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 保险库提交。",
  };
}

// ---- 5-Minute Single-Use One-Time Auth Token Manager ----

export interface OneTimeAuthTokenEntry {
  platform: WorldPlatform;
  createdAtMs: number;
  expiresAtMs: number;
}

export class OneTimeAuthTokenManager {
  private readonly tokens = new Map<string, OneTimeAuthTokenEntry>();

  constructor(private readonly now: () => number) {}

  purgeExpired(): void {
    const nowMs = this.now();
    for (const [code, entry] of this.tokens.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.tokens.delete(code);
      }
    }
  }

  create(
    platform: WorldPlatform,
    opts?: { serverUrl?: string; observedServerOrigin?: string },
  ): WorldOneTimeAuthSubmit {
    if (!isWorldPlatform(platform)) {
      throw new WorldControllerError(
        400,
        "invalid_platform",
        "platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
      );
    }
    this.purgeExpired();
    const code = randomBytes(24).toString("base64url");
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + ONETIME_AUTH_TTL_MS;
    this.tokens.set(code, { platform, createdAtMs, expiresAtMs });
    const base = (
      opts?.serverUrl?.trim() ||
      opts?.observedServerOrigin ||
      "http://127.0.0.1:4096"
    ).replace(/\/+$/, "");
    return {
      code,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      url: `${base}/api/world/auth/onetime/${code}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      securityNotice:
        "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
    };
  }

  peek(code: string): OneTimeAuthTokenEntry | null {
    this.purgeExpired();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.tokens.get(trimmed);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.tokens.delete(trimmed);
      return null;
    }
    return entry;
  }

  consume(code: string): OneTimeAuthTokenEntry | null {
    this.purgeExpired();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.tokens.get(trimmed);
    if (!entry) return null;
    this.tokens.delete(trimmed);
    if (this.now() >= entry.expiresAtMs) {
      return null;
    }
    return entry;
  }
}

// ---- Auth Status & First-Owner Claim ----

export interface AuthVaultHost extends AuthProbeHost {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  botDiagnostics: Map<string, WorldDiagnosticResult>;
  getObservedServerOrigin: () => string | undefined;
  getTransportStatus: (platform: WorldPlatform, botId: string) => WorldTransportStatusInfo;
  listBotControllers: (platform: WorldPlatform, botId: string) => WorldTrustedControllerRecord[];
  grantAccountController: (
    accountName: string,
    input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string },
  ) => { controllers: WorldTrustedControllerRecord[] };
  createOneTimeAuthSubmit: (platform: WorldPlatform, opts?: { serverUrl?: string }) => WorldOneTimeAuthSubmit;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  sync: () => void;
}

/** Lists unclaimed bots' recent real speakers prioritized by private chat first. */
export function listPendingOwnerClaims(host: AuthVaultHost): WorldPendingOwnerClaim[] {
  const accounts = host.worldState.listAccounts();
  const discoveredByScope = new Map(
    host.worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
  );
  const out: WorldPendingOwnerClaim[] = [];
  const seenKeys = new Set<string>();

  for (const acc of accounts) {
    if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
    if (host.listBotControllers(acc.platform, acc.botId).length > 0) continue;

    const speakers = host.worldState.listRecentSpeakers({
      platform: acc.platform,
      botId: acc.botId,
    });

    for (const sp of speakers) {
      const sid = sp.senderId.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const dedupeKey = `${acc.platform}:${acc.botId}:${sid}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const discovered = discoveredByScope.get(sp.scopeKey);
      const parsed = parseScopeKey(sp.scopeKey, acc.platform, acc.botId);
      const chatKind: WorldChatKind = discovered?.chatKind ?? parsed.chatKind;
      out.push({
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        accountName: acc.name,
        botLabel: acc.botLabel,
        senderId: sid,
        ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
        scopeKey: sp.scopeKey,
        chatKind,
        chatLabel: sp.chatLabel || discovered?.chatLabel || (chatKind === "private" ? "私聊" : "群聊"),
        ...(discovered?.firstMessagePreview
          ? { firstMessagePreview: discovered.firstMessagePreview }
          : {}),
        messageCount: sp.messageCount,
        lastSeenAt: sp.lastSeenAt,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.chatKind !== b.chatKind) {
      return a.chatKind === "private" ? -1 : 1;
    }
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

/** Summarizes connected bot accounts, pending owner claims, and per-platform auth status. */
export function getAuthStatus(host: AuthVaultHost): WorldAuthStatusResponse {
  const accounts: WorldAuthAccountSummary[] = host.worldState.listAccounts().map((acc) => {
    const ts = host.getTransportStatus(acc.platform, acc.botId);
    const controllers = host.listBotControllers(acc.platform, acc.botId);
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    return {
      name: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      botId: acc.botId,
      botLabel: acc.botLabel,
      enabled: acc.enabled,
      hasCredentials: host.hasBotCredentials(acc.platform, acc.botId),
      connected: ts.state === "connected",
      transportState: ts.state,
      ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
      controllerCount: controllers.length,
      sessionGranularity,
    };
  });

  const pendingOwners = listPendingOwnerClaims(host);
  const platforms: WorldAuthPlatformSummary[] = WORLD_AUTH_PLATFORMS.map((platform) => {
    const matching = accounts.filter((a) => a.platform === platform);
    return {
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      kind: getWorldAuthChallengeKind(platform),
      qrSupported: platform === "qq" || platform === "wechat",
      accountCount: matching.length,
      connectedCount: matching.filter((a) => a.connected).length,
    };
  });

  return { accounts, pendingOwners, platforms };
}

/** Initiates a platform auth challenge with a single-use 5-minute submission link. */
export function startAuthFlow(
  host: AuthVaultHost,
  platform: WorldPlatform,
  opts?: { serverUrl?: string },
): WorldStartAuthFlowResult {
  const observed = host.getObservedServerOrigin();
  const effectiveOpts = opts?.serverUrl?.trim()
    ? opts
    : observed
      ? { ...opts, serverUrl: observed }
      : opts;
  const baseChallenge = buildWorldAuthChallenge(platform, effectiveOpts);
  const oneTime = host.createOneTimeAuthSubmit(platform, effectiveOpts);
  const challenge: WorldAuthChallenge = {
    ...baseChallenge,
    oneTimeUrl: oneTime.url,
  };
  const existingAccounts = getAuthStatus(host).accounts.filter(
    (a) => a.platform === platform,
  );
  return {
    ...challenge,
    challenge,
    existingAccounts,
  };
}

/** Grants trusted owner control to a speaker and optionally auto-binds their private chat. */
export async function claimFirstOwner(
  host: AuthVaultHost,
  input: WorldClaimFirstOwnerInput,
): Promise<WorldClaimFirstOwnerResult> {
  const senderId = input.senderId.trim();
  if (!senderId) {
    throw new WorldControllerError(400, "invalid_sender_id", "senderId 不能为空。");
  }
  const matchingAccounts = host.worldState
    .listAccounts()
    .filter((a) => a.platform === input.platform && a.botId === input.botId);
  const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
  if (!account) {
    throw new WorldControllerError(
      404,
      "world_account_not_found",
      `未找到 ${PLATFORM_LABELS[input.platform]} 机器人账号（botId=${input.botId}）。`,
    );
  }

  const recentSpeaker = host.worldState
    .listRecentSpeakers({ platform: account.platform, botId: account.botId })
    .find((sp) => sp.senderId === senderId);
  const label = input.label?.trim() || recentSpeaker?.senderLabel;
  const sourceScopeKey = recentSpeaker?.scopeKey;
  const sourceChatLabel = recentSpeaker?.chatLabel;

  const granted = host.grantAccountController(account.name, {
    senderId,
    ...(label ? { label } : {}),
    ...(sourceScopeKey ? { sourceScopeKey } : {}),
    ...(sourceChatLabel ? { sourceChatLabel } : {}),
  });
  const controller =
    granted.controllers.find((c) => c.senderId === senderId) ??
    granted.controllers[granted.controllers.length - 1]!;

  let binding: WorldBindingRecord | undefined;
  let sessionId: string | undefined;

  if (input.bindPrivateChat !== false) {
    const parsedSource = sourceScopeKey
      ? parseScopeKey(sourceScopeKey, account.platform, account.botId)
      : null;
    const privateScopeKey =
      parsedSource && parsedSource.chatKind === "private"
        ? sourceScopeKey!
        : `${account.platform}/${account.botId}/private/${senderId}`;

    const existingPrivate = host.worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === privateScopeKey);

    if (existingPrivate) {
      binding = existingPrivate;
      sessionId = existingPrivate.sessionId;
    } else {
      const chatLabel = label
        ? `${label}（主人私聊）`
        : `${PLATFORM_LABELS[account.platform]} 主人私聊`;
      if (host.createSession) {
        const defaults = await host.resolveDefaultProjectAgent?.(account.agentId);
        const created = await host.createSession({
          projectId: defaults?.projectId ?? "default_project",
          agentId: account.agentId || defaults?.agentId || "default_agent",
          ...(defaults?.provider && defaults?.modelId
            ? { provider: defaults.provider, modelId: defaults.modelId }
            : {}),
          ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
          title: `${PLATFORM_LABELS[account.platform]} · ${chatLabel}`,
        });
        sessionId = created.sessionId;
      } else {
        sessionId = `sess_owner_${sanitizeSlug(`${account.platform}-${account.botId}`)}`;
      }

      const bindingName = sanitizeSlug(
        `owner-${account.platform}-${account.botId.slice(-8)}-${sha256Hex(privateScopeKey).slice(0, 6)}`,
      );
      binding = host.worldState.upsertBinding({
        name: bindingName,
        scopeKey: privateScopeKey,
        sessionId,
        botId: account.botId,
        platform: account.platform,
        chatKind: "private",
        chatLabel,
        on: "all",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: account.retainHistory,
        allowProactiveTool: true,
        enabled: true,
      });
      host.worldState.deleteDiscoveredScope(privateScopeKey);
      host.sync();
    }
  }

  const displayName = label ? `${label} (${senderId})` : senderId;
  const summary = binding
    ? `已将「${displayName}」设为「${account.botLabel}」的可信主人，并自动绑定私聊会话（${sessionId}），现在可直接从手机私聊指挥 Penguin。`
    : `已将「${displayName}」设为「${account.botLabel}」的可信主人。`;

  return {
    ok: true,
    accountName: account.name,
    controller,
    ...(binding ? { binding } : {}),
    ...(sessionId ? { sessionId } : {}),
    summary,
  };
}
