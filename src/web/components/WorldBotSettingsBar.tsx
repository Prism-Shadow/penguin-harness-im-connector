/**
 * Bot Account Settings Bar & Fallback Inspector:
 * Uses Penguin native RuledSection + SettingsGroup + PrefRow + ChoiceGroup.
 * Preserves exported helpers for test compatibility.
 */
import { useState } from "react";
import {
  Button,
  ChoiceGroup,
  CollapsibleSection,
  Dot,
  EntityHeader,
  Notice,
  PrefRow,
  RuledSection,
  SettingsGroup,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBotInfo,
  type WorldDiagnosticResult,
  type WorldGroupJoinPolicy,
  type WorldPlatform,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../../shared/vocabulary.js";
import { updateAccountProgressMode, type CreateWorldAccountPayload } from "../api";
import { friendlyWorldError, getTransportBadgeMeta, WORLD_PLATFORM_META } from "../api-meta";
import { WorldDiagnosticCard } from "./WorldDiagnosticCard";

/** Tone mapping for bot lifecycle state. */
export const BOT_TONE = {
  connected: "success",
  configured: "info",
  disconnected: "neutral",
  attention: "attention",
} as const;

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

/** Resolves effective session granularity (`per_channel` vs `per_account`) for a bot. */
export function resolveBotGranularity(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldSessionGranularity {
  if (bot.sessionGranularity === "per_account" || bot.sessionGranularity === "per_channel") {
    return bot.sessionGranularity;
  }
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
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
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
  if (acc?.turnProgressMode) {
    return normalizeWorldTurnProgressMode(acc.turnProgressMode);
  }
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
  return (
    bot.accountName ??
    accounts.find((a) => a.platform === bot.platform && a.botId === bot.botId)?.name
  );
}

function resolveBotGroupJoinPolicy(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldGroupJoinPolicy {
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
  const policy = acc?.groupJoinPolicy ?? bot.groupJoinPolicy;
  if (policy === "auto_session" || policy === "discover_only") return policy;
  return (acc?.autoSession ?? bot.autoSession) ? "auto_session" : "discover_only";
}

function buildAccountUpdatePayload(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
  patch: {
    sessionGranularity?: WorldSessionGranularity;
    groupJoinPolicy?: WorldGroupJoinPolicy;
    autoSession?: boolean;
  },
): CreateWorldAccountPayload {
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
  const granularity = patch.sessionGranularity ?? resolveBotGranularity(bot, accounts);
  const joinPolicy = patch.groupJoinPolicy ?? resolveBotGroupJoinPolicy(bot, accounts);
  const autoSession = patch.autoSession ?? joinPolicy === "auto_session";
  return {
    ...(acc?.name ? { name: acc.name } : bot.accountName ? { name: bot.accountName } : {}),
    platform: bot.platform,
    botId: bot.botId,
    botLabel: acc?.botLabel ?? bot.label,
    agentId: acc?.agentId ?? bot.agentId ?? "default_agent",
    autoSession,
    sessionGranularity: granularity,
    groupJoinPolicy: joinPolicy,
    defaultOn: acc?.defaultOn ?? "mention",
    defaultBack: acc?.defaultBack ?? (bot.platform === "qq" ? "reply" : "send"),
    retainHistory: acc?.retainHistory ?? false,
    enabled: acc?.enabled ?? true,
    config: {
      ...(acc?.config ?? {}),
      sessionGranularity: granularity,
      groupJoinPolicy: joinPolicy,
    },
  };
}

const GRANULARITY_OPTIONS = [
  { value: "per_channel", label: "按群独立" },
  { value: "per_account", label: "整号共用" },
] as const;

const TURN_PROGRESS_OPTIONS = [
  { value: "reaction", label: "表情" },
  { value: "live_edit", label: "实时进度卡片（TG / Discord / 飞书）" },
  { value: "off", label: "关闭" },
] as const;

const GROUP_JOIN_OPTIONS = [
  { value: "discover_only", label: "静默发现" },
  { value: "auto_session", label: "自动建会话" },
] as const;

export interface WorldBotSettingsBarProps {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  busy: boolean;
  showTransportStrip?: boolean;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldBotSettingsBar({
  bot,
  accounts,
  busy,
  showTransportStrip = false,
  onUpdateAccount,
  onOpenSession,
  onRefresh,
}: WorldBotSettingsBarProps) {
  const [savingProgressBotKey, setSavingProgressBotKey] = useState<string | null>(null);

  const botKey = `${bot.platform}:${bot.botId}`;
  const transport = getTransportBadgeMeta(bot);
  const granularity = resolveBotGranularity(bot, accounts);
  const turnProgress = resolveBotTurnProgressMode(bot, accounts);
  const joinPolicy = resolveBotGroupJoinPolicy(bot, accounts);
  const accountName = resolveBotAccountName(bot, accounts);

  const handleChangeGranularity = async (next: WorldSessionGranularity) => {
    if (!onUpdateAccount || next === granularity) return;
    await onUpdateAccount(buildAccountUpdatePayload(bot, accounts, { sessionGranularity: next }));
  };

  const handleChangeJoinPolicy = async (next: WorldGroupJoinPolicy) => {
    if (!onUpdateAccount || next === joinPolicy) return;
    await onUpdateAccount(
      buildAccountUpdatePayload(bot, accounts, {
        groupJoinPolicy: next,
        autoSession: next === "auto_session",
      }),
    );
  };

  const handleChangeTurnProgress = async (nextMode: WorldTurnProgressMode) => {
    if (!accountName) {
      toastError("请先保存该机器人账号，再调整过程反馈。");
      return;
    }
    if (nextMode === turnProgress) return;
    setSavingProgressBotKey(botKey);
    try {
      await updateAccountProgressMode(accountName, nextMode);
      const chosen = TURN_PROGRESS_OPTIONS.find((o) => o.value === nextMode);
      toastSuccess(`已切换过程反馈：${chosen?.label ?? nextMode}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新过程反馈失败，请稍后重试。"));
    } finally {
      setSavingProgressBotKey(null);
    }
  };

  return (
    <RuledSection
      title="机器人默认设置"
      level={3}
      info="作用于该机器人账号下的全部群聊与私聊。"
      actions={
        showTransportStrip ? (
          <span className="flex items-center gap-1.5 text-xs text-fg-subtle">
            <Dot tone={transport.tone} />
            <span>{transport.label}</span>
          </span>
        ) : undefined
      }
    >
      <SettingsGroup>
        {onUpdateAccount && (
          <PrefRow
            label="对话隔离"
            info="按群独立时每个群使用独立 AI 记忆；整号共用时所有群共用一个对话，回复自动原路回发到对应群。"
            hint={
              granularity === "per_account" && bot.accountSessionId && onOpenSession ? (
                <TextAction onClick={() => onOpenSession(bot.accountSessionId!)}>
                  打开共用对话
                </TextAction>
              ) : undefined
            }
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="对话隔离"
              value={granularity}
              disabled={busy}
              options={GRANULARITY_OPTIONS}
              onChange={(v) => void handleChangeGranularity(v as WorldSessionGranularity)}
            />
          </PrefRow>
        )}

        <PrefRow
          label="过程反馈"
          info="任务运行期间的反馈形式：表情（👀 接单 → ✅ 完成）、实时进度卡片（Telegram / Discord / 飞书支持刷新与停止按钮）或关闭。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="过程反馈"
            value={turnProgress}
            disabled={!accountName || busy || savingProgressBotKey === botKey}
            options={TURN_PROGRESS_OPTIONS}
            onChange={(v) => void handleChangeTurnProgress(v as WorldTurnProgressMode)}
          />
        </PrefRow>

        {onUpdateAccount && (
          <PrefRow
            label="进群默认"
            info="机器人首次进入新群时的默认动作：静默发现仅记录列表等待绑定，自动建会话则直接创建独立对话。"
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="进群默认"
              value={joinPolicy}
              disabled={busy}
              options={GROUP_JOIN_OPTIONS}
              onChange={(v) => void handleChangeJoinPolicy(v as WorldGroupJoinPolicy)}
            />
          </PrefRow>
        )}
      </SettingsGroup>
    </RuledSection>
  );
}

export interface WorldBotFallbackCardProps {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  diagnostic: WorldDiagnosticResult | null;
  testing: boolean;
  busy: boolean;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
}

export function WorldBotFallbackCard({
  bot,
  accounts,
  diagnostic,
  testing,
  busy,
  onUpdateAccount,
  onOpenSession,
  onRefresh,
  onTestBot,
}: WorldBotFallbackCardProps) {
  const transport = getTransportBadgeMeta(bot);
  const platform = getPlatformBadgeMeta(bot.platform, bot.platformLabel);

  return (
    <div className="space-y-5">
      <EntityHeader
        name={bot.label}
        level={2}
        meta={
          <>
            <Dot tone={transport.tone} pulse={bot.transportState === "reconnecting"} />
            <span>
              {platform.label} · {transport.label}
              {bot.transportState === "connected" && bot.identityLabel
                ? ` · ${bot.identityLabel}`
                : ""}
            </span>
          </>
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            disabled={testing}
            onClick={() => void onTestBot(bot)}
          >
            {testing ? "检测中…" : "测试连接"}
          </Button>
        }
      />

      {bot.transportState === "error" && bot.lastTransportError && (
        <Notice tone="danger">{bot.lastTransportError}</Notice>
      )}

      <WorldBotSettingsBar
        bot={bot}
        accounts={accounts}
        busy={busy}
        showTransportStrip={false}
        onUpdateAccount={onUpdateAccount}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />

      <CollapsibleSection
        title="连接体检"
        meta={diagnostic ? diagnostic.statusLabel : bot.statusLabel}
        defaultOpen={Boolean(diagnostic)}
      >
        <div className="p-3">
          <WorldDiagnosticCard
            botLabel={bot.label}
            botStatusLabel={bot.statusLabel}
            diagnostic={diagnostic}
            testing={testing}
            onRunTest={() => void onTestBot(bot)}
          />
        </div>
      </CollapsibleSection>
    </div>
  );
}
