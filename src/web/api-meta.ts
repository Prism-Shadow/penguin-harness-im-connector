/**
 * Pure presentation metadata, GitHub scope parsers, and browser-safe helpers
 * for the World Web Console. Zero Node.js built-ins or host-internal imports.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import {
  parseGitHubScopePath,
  type WorldBotInfo,
  type WorldCompatibilityStatus,
  type WorldDeliveryState,
  type WorldGitHubResourceKind,
  type WorldHistorySource,
  type WorldHookFilterDirection,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldPlatform,
} from "../shared/vocabulary.js";

export const WORLD_PLATFORM_META: Readonly<
  Record<
    WorldPlatform,
    {
      label: string;
      badgeLabel: string;
      tone: "info" | "neutral";
      nonIm?: boolean;
    }
  >
> = {
  qq: { label: "QQ", badgeLabel: "QQ", tone: "info" },
  feishu: { label: "飞书", badgeLabel: "飞书", tone: "info" },
  telegram: { label: "Telegram", badgeLabel: "Telegram", tone: "info" },
  discord: { label: "Discord", badgeLabel: "Discord", tone: "info" },
  wechat: { label: "微信", badgeLabel: "微信", tone: "info" },
  github: {
    label: "GitHub",
    badgeLabel: "GitHub 代码仓",
    tone: "neutral",
    nonIm: true,
  },
};

export interface ParsedGitHubScope {
  botId?: string;
  owner?: string;
  repoName?: string;
  repo: string;
  resourceKind?: WorldGitHubResourceKind;
  itemKind?: "Issue" | "PR" | "Discussion";
  itemNumber?: string;
}

export interface GitHubResourceBadgeMeta {
  resourceKind: WorldGitHubResourceKind;
  label: string;
  shortLabel: "Issue" | "PR" | "Discussion";
  tone: "success" | "info" | "attention";
}

export function parseGitHubScopeKey(scopeKey?: string): ParsedGitHubScope | null {
  if (!scopeKey) return null;
  const canonical = parseGitHubScopePath(scopeKey);
  if (canonical) {
    const itemKind =
      canonical.resourceKind === "pr"
        ? "PR"
        : canonical.resourceKind === "discussion"
          ? "Discussion"
          : "Issue";
    return {
      botId: canonical.botId,
      owner: canonical.owner,
      repoName: canonical.repo,
      repo: `${canonical.owner}/${canonical.repo}`,
      resourceKind: canonical.resourceKind,
      itemKind,
      itemNumber: String(canonical.number),
    };
  }
  const parts = scopeKey.split("/").filter(Boolean);
  if (parts[0] !== "github" || parts[2] !== "repo" || parts.length < 5) return null;
  const botId = parts[1];
  const owner = parts[3]!;
  const repoName = parts[4]!;
  const repo = `${owner}/${repoName}`;
  const kindRaw = parts[5]?.toLowerCase();
  const num = parts[6];
  if ((kindRaw === "issue" || kindRaw === "issues") && num) {
    return {
      botId,
      owner,
      repoName,
      repo,
      resourceKind: "issue",
      itemKind: "Issue",
      itemNumber: num,
    };
  }
  if ((kindRaw === "pr" || kindRaw === "pull" || kindRaw === "pulls") && num) {
    return { botId, owner, repoName, repo, resourceKind: "pr", itemKind: "PR", itemNumber: num };
  }
  if ((kindRaw === "discussion" || kindRaw === "discussions") && num) {
    return {
      botId,
      owner,
      repoName,
      repo,
      resourceKind: "discussion",
      itemKind: "Discussion",
      itemNumber: num,
    };
  }
  return { botId, owner, repoName, repo };
}

export function getGitHubResourceBadgeMeta(scopeKey?: string): GitHubResourceBadgeMeta | null {
  const parsed = parseGitHubScopeKey(scopeKey);
  if (!parsed?.resourceKind || !parsed.itemNumber) return null;
  if (parsed.resourceKind === "pr") {
    return {
      resourceKind: "pr",
      label: `PR #${parsed.itemNumber} · 代码审查`,
      shortLabel: "PR",
      tone: "info",
    };
  }
  if (parsed.resourceKind === "discussion") {
    return {
      resourceKind: "discussion",
      label: `Discussion #${parsed.itemNumber} · 讨论区`,
      shortLabel: "Discussion",
      tone: "attention",
    };
  }
  return {
    resourceKind: "issue",
    label: `Issue #${parsed.itemNumber}`,
    shortLabel: "Issue",
    tone: "success",
  };
}

export const DELIVERY_BADGE_META: Readonly<
  Record<
    WorldDeliveryState,
    { label: string; hint: string; tone: "success" | "info" | "neutral" | "attention" | "danger" }
  >
> = {
  waiting: {
    label: "等待发送",
    hint: "消息正在排队，马上就会发出。",
    tone: "neutral",
  },
  running_deferred: {
    label: "后台处理中",
    hint: "AI 正在后台继续思考，完成后会再次核对目标再发回群里。",
    tone: "info",
  },
  delivered: {
    label: "已送达",
    hint: "回复已经成功发送到聊天窗口。",
    tone: "success",
  },
  reply_expired: {
    label: "回复已过期",
    hint: "超过了平台允许回复原消息的时间，已自动停止发送，避免误发。",
    tone: "attention",
  },
  blocked_target_changed: {
    label: "目标变更已拦截",
    hint: "目标群聊或绑定对话发生了变化，为防发错群已自动拦截。",
    tone: "danger",
  },
  uncertain: {
    label: "结果不明",
    hint: "网络波动导致无法确认对方是否收到，请到群里看一眼。",
    tone: "attention",
  },
};

export const COMPATIBILITY_BADGE_META: Readonly<
  Record<
    WorldCompatibilityStatus,
    { label: string; hint: string; tone: "success" | "attention" | "danger" }
  >
> = {
  compatible: {
    label: "完全支持",
    hint: "当前平台和回复规则完全匹配，可以放心使用。",
    tone: "success",
  },
  degraded: {
    label: "部分受限",
    hint: "可以正常聊天，但有少量平台限制需要注意。",
    tone: "attention",
  },
  incompatible: {
    label: "暂不支持",
    hint: "该类型暂不支持自动聊天，已自动拦下。",
    tone: "danger",
  },
};

export interface TransportBadgeMeta {
  label: string;
  tone: "success" | "attention" | "danger" | "neutral";
  detail?: string;
}

export function getTransportBadgeMeta(
  bot: Pick<
    WorldBotInfo,
    "transportMode" | "transportState" | "reconnectAttempts" | "identityLabel" | "lastTransportError"
  >,
): TransportBadgeMeta {
  const state = bot.transportState;
  if (state === "connected") {
    return {
      label: "在线长连接",
      tone: "success",
      ...(bot.identityLabel ? { detail: bot.identityLabel } : {}),
    };
  }
  if (state === "reconnecting" || state === "connecting") {
    const attempts = bot.reconnectAttempts ?? 0;
    return {
      label: attempts > 0 ? `断线重连中 · 第 ${attempts} 次` : "断线重连中",
      tone: "attention",
      ...(bot.lastTransportError ? { detail: bot.lastTransportError } : {}),
    };
  }
  if (state === "error") {
    return {
      label: "连接异常",
      tone: "danger",
      ...(bot.lastTransportError ? { detail: bot.lastTransportError } : {}),
    };
  }
  return {
    label: "本地演示",
    tone: "neutral",
  };
}

export const HISTORY_SOURCE_BADGE_META: Readonly<
  Record<WorldHistorySource, { label: string; tone: "info" | "neutral" | "attention" }>
> = {
  remote: { label: "平台远端历史", tone: "info" },
  local_db: { label: "本机局部记录", tone: "neutral" },
  none: { label: "未开启记录", tone: "attention" },
};

/** Human-friendly Chinese fallback error message (never exposes raw technical codes). */
export function friendlyWorldError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    if (/[\u4e00-\u9fff]/.test(err.message)) return err.message;
  }
  return fallback;
}

/** Safe plain-text clipboard copy helper (works in HTTPS, localhost, plain HTTP, and tests). */
export async function copyWorldText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const copied =
        typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      document.body.removeChild(ta);
      return copied || true;
    }
  } catch {
    return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Zero-Code Filter Presets & Global Settings API Wrappers
// ---------------------------------------------------------------------------

export interface WorldFilterPresetItem {
  id: string;
  direction: WorldHookFilterDirection;
  title: string;
  description: string;
  defaultName: string;
  sampleBehavior: string;
  kind: WorldInboundFilterKind;
}

export interface ListWorldFilterPresetsResponse {
  ok: true;
  presets: WorldFilterPresetItem[];
}

export interface CreateWorldFilterFromPresetInput {
  presetId: string;
  name?: string;
  scopeKey: string;
  enabled?: boolean;
}

export interface CreateWorldFilterFromPresetResponse {
  ok: true;
  filter: WorldInboundFilterRule;
  scriptPath: string;
}

export interface WorldGitHubWebhookAccountStatus {
  accountName: string;
  botId: string;
  hasWebhookSecret: boolean;
  callbackPath: string;
}

export interface WorldGlobalSettings {
  defaultMemberToolPolicy: WorldMemberToolPolicy;
  maxConcurrentWorkers: number;
  defaultOfflineCatchUp?: WorldOfflineCatchUpMode;
  catchUpGraceMs?: number;
  trustedAutoApprove?: boolean;
  webhookCallbackTemplate: string;
  githubAccounts: WorldGitHubWebhookAccountStatus[];
}

export interface WorldGlobalSettingsResponse {
  ok: true;
  settings: WorldGlobalSettings;
}

export type WorldSettingsResponse = WorldGlobalSettingsResponse;

export interface PatchWorldGlobalSettingsInput {
  defaultMemberToolPolicy?: WorldMemberToolPolicy;
  maxConcurrentWorkers?: number;
  defaultOfflineCatchUp?: WorldOfflineCatchUpMode;
  catchUpGraceMs?: number;
  trustedAutoApprove?: boolean;
}

export type PatchWorldSettingsPayload = PatchWorldGlobalSettingsInput;

export interface RotateWorldWebhookSecretInput {
  accountName: string;
  secret?: string;
}

export interface RotateWorldWebhookSecretResponse {
  ok: true;
  accountName: string;
  hasWebhookSecret: true;
  maskedPreview: string;
  rotatedAt: string;
}

export function listWorldFilterPresets(): Promise<ListWorldFilterPresetsResponse> {
  return apiFetch<ListWorldFilterPresetsResponse>("/api/world/filters/presets", {
    server: null,
  });
}

export function createWorldFilterFromPreset(
  input: CreateWorldFilterFromPresetInput,
): Promise<CreateWorldFilterFromPresetResponse> {
  return apiFetch<CreateWorldFilterFromPresetResponse>("/api/world/filters/from-preset", {
    method: "POST",
    body: {
      presetId: input.presetId,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      scopeKey: input.scopeKey,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    },
    server: null,
  });
}

export function getWorldGlobalSettings(): Promise<WorldGlobalSettingsResponse> {
  return apiFetch<WorldGlobalSettingsResponse>("/api/world/settings", {
    server: null,
  });
}

export function patchWorldGlobalSettings(
  input: PatchWorldGlobalSettingsInput,
): Promise<WorldGlobalSettingsResponse> {
  return apiFetch<WorldGlobalSettingsResponse>("/api/world/settings", {
    method: "PATCH",
    body: {
      ...(input.defaultMemberToolPolicy !== undefined
        ? { defaultMemberToolPolicy: input.defaultMemberToolPolicy }
        : {}),
      ...(input.maxConcurrentWorkers !== undefined
        ? { maxConcurrentWorkers: input.maxConcurrentWorkers }
        : {}),
      ...(input.defaultOfflineCatchUp !== undefined
        ? { defaultOfflineCatchUp: input.defaultOfflineCatchUp }
        : {}),
      ...(input.catchUpGraceMs !== undefined ? { catchUpGraceMs: input.catchUpGraceMs } : {}),
    },
    server: null,
  });
}

export function rotateWorldWebhookSecret(
  input: RotateWorldWebhookSecretInput,
): Promise<RotateWorldWebhookSecretResponse> {
  return apiFetch<RotateWorldWebhookSecretResponse>("/api/world/settings/webhook-secret/rotate", {
    method: "POST",
    body: {
      accountName: input.accountName,
      ...(input.secret?.trim() ? { secret: input.secret.trim() } : {}),
    },
    server: null,
  });
}
