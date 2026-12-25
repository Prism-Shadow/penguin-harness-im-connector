/**
 * Pure resolvers, option catalogs, and state hook for `WorldBotSettingsBar` / `WorldBotFallbackCard`.
 */
import { useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldOfflineCatchUpMode,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBotInfo,
  type WorldGroupJoinPolicy,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldOnMode,
  type WorldPlatform,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../../shared/vocabulary.js";
import {
  updateAccountProgressMode,
  updateWorldAccountSecurity,
  type CreateWorldAccountPayload,
} from "../api";
import { friendlyWorldError, WORLD_PLATFORM_META } from "../api-meta";

/** Tone mapping for bot lifecycle state. */
export const BOT_TONE = {
  connected: "success",
  configured: "info",
  disconnected: "neutral",
  attention: "attention",
} as const;

export const DEFAULT_ON_OPTIONS = [
  { value: "mention", label: "仅 @" },
  { value: "all", label: "全量" },
  { value: "off", label: "关闭" },
] as const;

export const TURN_PROGRESS_OPTIONS = [
  { value: "off", label: "关闭" },
  { value: "reaction", label: "表情" },
  { value: "live_edit", label: "实时进度卡" },
] as const;

export const MEMBER_POLICY_OPTIONS = [
  { value: "chat_only", label: "纯聊天" },
  { value: "web_readonly", label: "仅联网" },
  { value: "workspace_readonly", label: "工作区只读" },
  { value: "inherit", label: "跟随电脑端" },
] as const;

export const GROUP_JOIN_OPTIONS = [
  { value: "discover_only", label: "静默发现" },
  { value: "auto_session", label: "自动建会话" },
] as const;

export const OFFLINE_CATCHUP_OPTIONS = [
  { value: "skip_to_now", label: "跳过" },
  { value: "digest_batch", label: "合批摘要" },
  { value: "replay_recent", label: "回放最近" },
] as const;

export const GRANULARITY_OPTIONS = [
  { value: "per_channel", label: "按群独立" },
  { value: "per_account", label: "整号共用" },
] as const;

/** Returns display label and badge tone for a platform pill. */
export function getPlatformBadgeMeta(
  platform: WorldPlatform,
  platformLabel?: string,
): { label: string; tone: "info" | "neutral" } {
  const meta = WORLD_PLATFORM_META[platform];
  if (platform === "github") {
    return { label: meta.badgeLabel, tone: "neutral" };
  }
  return { label: platformLabel || meta.badgeLabel, tone: meta.tone };
}

function findBotAccount(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldAccountRecord | undefined {
  return accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
}

/** Resolves effective session granularity (`per_channel` vs `per_account`) for a bot. */
export function resolveBotGranularity(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldSessionGranularity {
  if (bot.sessionGranularity === "per_account" || bot.sessionGranularity === "per_channel") {
    return bot.sessionGranularity;
  }
  const acc = findBotAccount(bot, accounts);
  if (acc?.sessionGranularity === "per_account") return "per_account";
  if (acc?.config?.sessionGranularity === "per_account") return "per_account";
  return "per_channel";
}

/** Resolves effective turn progress indicator mode (`reaction`, `live_edit`, or `off`). */
export function resolveBotTurnProgressMode(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldTurnProgressMode {
  if (
    bot.turnProgressMode === "off" ||
    bot.turnProgressMode === "reaction" ||
    bot.turnProgressMode === "live_edit"
  ) {
    return bot.turnProgressMode;
  }
  const acc = findBotAccount(bot, accounts);
  if (acc?.turnProgressMode) return normalizeWorldTurnProgressMode(acc.turnProgressMode);
  if (acc?.config?.turnProgressMode !== undefined) {
    return normalizeWorldTurnProgressMode(acc.config.turnProgressMode);
  }
  return "reaction";
}

/** Looks up the canonical account name corresponding to a `WorldBotInfo` entry. */
export function resolveBotAccountName(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): string | undefined {
  return bot.accountName ?? findBotAccount(bot, accounts)?.name;
}

function resolveBotGroupJoinPolicy(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldGroupJoinPolicy {
  const acc = findBotAccount(bot, accounts);
  const policy = acc?.groupJoinPolicy ?? bot.groupJoinPolicy;
  if (policy === "auto_session" || policy === "discover_only") return policy;
  return (acc?.autoSession ?? bot.autoSession) ? "auto_session" : "discover_only";
}

function resolveBotDefaultOn(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldOnMode {
  return findBotAccount(bot, accounts)?.defaultOn ?? "mention";
}

function resolveBotOfflineCatchUp(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldOfflineCatchUpMode {
  const acc = findBotAccount(bot, accounts);
  return (
    normalizeWorldOfflineCatchUpMode(acc?.offlineCatchUp) ??
    normalizeWorldOfflineCatchUpMode(acc?.config?.offlineCatchUp) ??
    "skip_to_now"
  );
}

export interface BotAccountPatchInput {
  defaultOn?: WorldOnMode;
  offlineCatchUp?: WorldOfflineCatchUpMode;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  autoSession?: boolean;
}

function buildAccountUpdatePayload(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
  patch: BotAccountPatchInput,
): CreateWorldAccountPayload {
  const acc = findBotAccount(bot, accounts);
  const granularity = patch.sessionGranularity ?? resolveBotGranularity(bot, accounts);
  const joinPolicy = patch.groupJoinPolicy ?? resolveBotGroupJoinPolicy(bot, accounts);
  const autoSession = patch.autoSession ?? joinPolicy === "auto_session";
  const defaultOn = patch.defaultOn ?? resolveBotDefaultOn(bot, accounts);
  const offlineCatchUp = patch.offlineCatchUp ?? resolveBotOfflineCatchUp(bot, accounts);
  return {
    ...(acc?.name ? { name: acc.name } : bot.accountName ? { name: bot.accountName } : {}),
    platform: bot.platform,
    botId: bot.botId,
    botLabel: acc?.botLabel ?? bot.label,
    agentId: acc?.agentId ?? bot.agentId ?? "default_agent",
    autoSession,
    sessionGranularity: granularity,
    groupJoinPolicy: joinPolicy,
    offlineCatchUp,
    defaultOn,
    defaultBack: acc?.defaultBack ?? (bot.platform === "qq" ? "reply" : "send"),
    retainHistory: acc?.retainHistory ?? false,
    enabled: acc?.enabled ?? true,
    config: {
      ...(acc?.config ?? {}),
      sessionGranularity: granularity,
      groupJoinPolicy: joinPolicy,
      offlineCatchUp,
    },
  };
}

/** Shared state and mutation callbacks for bot account settings controls. */
export function useBotAccountSettings({
  bot,
  accounts,
  onUpdateAccount,
  onRefresh,
}: {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const accountName = resolveBotAccountName(bot, accounts);
  const defaultOn = resolveBotDefaultOn(bot, accounts);
  const turnProgress = resolveBotTurnProgressMode(bot, accounts);
  const memberPolicy: WorldMemberToolPolicy = bot.memberToolPolicy ?? "chat_only";
  const joinPolicy = resolveBotGroupJoinPolicy(bot, accounts);
  const offlineCatchUp = resolveBotOfflineCatchUp(bot, accounts);
  const granularity = resolveBotGranularity(bot, accounts);

  const patchAccount = async (patch: BotAccountPatchInput) => {
    if (!onUpdateAccount) return;
    await onUpdateAccount(buildAccountUpdatePayload(bot, accounts, patch));
  };

  const handleTurnProgress = async (next: WorldTurnProgressMode) => {
    if (!accountName) {
      toastError("请先保存该机器人账号，再调整进度反馈。");
      return;
    }
    if (next === turnProgress) return;
    setSavingKey("progress");
    try {
      await updateAccountProgressMode(accountName, next);
      const label = TURN_PROGRESS_OPTIONS.find((o) => o.value === next)?.label ?? next;
      toastSuccess(`已切换进度反馈：${label}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新进度反馈失败，请稍后重试。"));
    } finally {
      setSavingKey(null);
    }
  };

  const handleMemberPolicy = async (next: WorldMemberToolPolicy) => {
    if (!accountName) {
      toastError("请先保存该机器人账号，再调整群友安全档位。");
      return;
    }
    if (next === memberPolicy) return;
    setSavingKey("policy");
    try {
      await updateWorldAccountSecurity(accountName, { memberToolPolicy: next });
      const label = MEMBER_POLICY_OPTIONS.find((o) => o.value === next)?.label ?? next;
      toastSuccess(`已切换群友安全档位：${label}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新群友安全档位失败，请稍后重试。"));
    } finally {
      setSavingKey(null);
    }
  };

  const policyLabel =
    MEMBER_POLICY_OPTIONS.find((o) => o.value === memberPolicy)?.label ?? "纯聊天";
  const granularityLabel =
    GRANULARITY_OPTIONS.find((o) => o.value === granularity)?.label ?? "按群独立";

  return {
    accountName,
    defaultOn,
    turnProgress,
    memberPolicy,
    joinPolicy,
    offlineCatchUp,
    granularity,
    savingKey,
    advancedMeta: `${policyLabel} · ${granularityLabel}`,
    patchAccount,
    handleTurnProgress,
    handleMemberPolicy,
  };
}
