/**
 * Bot Account Settings Bar & Fallback Inspector Card:
 * - Session granularity toggle (对话隔离粒度: per_channel vs per_account)
 * - Turn progress mode selector (任务过程反馈: reaction / live_edit / off)
 * - Connection transport strip & fallback bot inspector card
 */
import { useState } from "react";
import { Badge, Button, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBotInfo,
  type WorldDiagnosticResult,
  type WorldPlatform,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../../shared/vocabulary.js";
import { updateAccountProgressMode, type CreateWorldAccountPayload } from "../api";
import { friendlyWorldError, getTransportBadgeMeta, WORLD_PLATFORM_META } from "../api-meta";
import { WorldDiagnosticCard } from "./WorldDiagnosticCard";

/** Badge tone mapping for bot lifecycle state. */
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

const TURN_PROGRESS_MODE_OPTIONS: ReadonlyArray<{
  value: WorldTurnProgressMode;
  label: string;
  shortLabel: string;
  tone: "success" | "info" | "neutral";
}> = [
  {
    value: "reaction",
    label: "表情提示（👀 接单 → ✅ 完成）",
    shortLabel: "表情提示",
    tone: "success",
  },
  {
    value: "live_edit",
    label: "实时刷新进度与「停止」按钮（TG / Discord）",
    shortLabel: "实时进度",
    tone: "info",
  },
  {
    value: "off",
    label: "关闭过程提示（仅发最终回复）",
    shortLabel: "已关闭",
    tone: "neutral",
  },
];

/** Selector strip for switching a bot account's turn progress indicator mode. */
function BotTurnProgressRow({
  mode,
  disabled,
  onChange,
}: {
  mode: WorldTurnProgressMode;
  disabled: boolean;
  onChange: (next: WorldTurnProgressMode) => void;
}) {
  const activeMeta =
    TURN_PROGRESS_MODE_OPTIONS.find((o) => o.value === mode) ?? TURN_PROGRESS_MODE_OPTIONS[0]!;
  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="font-medium text-fg-subtle">任务过程反馈</span>
        <Badge tone={activeMeta.tone} size="sm">
          {activeMeta.shortLabel}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {TURN_PROGRESS_MODE_OPTIONS.map((opt) => {
          const active = opt.value === mode;
          return (
            <Button
              key={opt.value}
              variant={active ? "primary" : "secondary"}
              size="sm"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(opt.value)}
            >
              {opt.label}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

function BotGranularityRow({
  granularity,
  accountSessionId,
  busy,
  onChange,
  onOpenSession,
}: {
  granularity: WorldSessionGranularity;
  accountSessionId?: string;
  busy: boolean;
  onChange: (next: WorldSessionGranularity) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-fg-subtle">对话隔离粒度</span>
          <Badge tone={granularity === "per_account" ? "info" : "neutral"} size="sm">
            {granularity === "per_account" ? "🧭 整号单会话 · 原路回发" : "🔒 按群独立会话"}
          </Badge>
        </div>
        {granularity === "per_account" && accountSessionId && onOpenSession && (
          <Button variant="secondary" size="sm" onClick={() => onOpenSession(accountSessionId)}>
            打开整号共用对话 →
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant={granularity === "per_channel" ? "primary" : "secondary"}
          size="sm"
          disabled={busy || granularity === "per_channel"}
          onClick={() => onChange("per_channel")}
        >
          🔒 按群独立会话
        </Button>
        <Button
          variant={granularity === "per_account" ? "primary" : "secondary"}
          size="sm"
          disabled={busy || granularity === "per_account"}
          onClick={() => onChange("per_account")}
        >
          🧭 整号单会话 · 原路回发
        </Button>
      </div>
    </div>
  );
}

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
  const accountName = resolveBotAccountName(bot, accounts);

  const handleChangeBotGranularity = async (nextGranularity: WorldSessionGranularity) => {
    if (!onUpdateAccount) return;
    const acc = accounts.find(
      (a) =>
        (bot.accountName && a.name === bot.accountName) ||
        (a.platform === bot.platform && a.botId === bot.botId),
    );
    const groupJoinPolicy = acc?.groupJoinPolicy ?? bot.groupJoinPolicy;
    await onUpdateAccount({
      ...(acc?.name ? { name: acc.name } : bot.accountName ? { name: bot.accountName } : {}),
      platform: bot.platform,
      botId: bot.botId,
      botLabel: acc?.botLabel ?? bot.label,
      agentId: acc?.agentId ?? bot.agentId ?? "default_agent",
      autoSession: acc?.autoSession ?? bot.autoSession,
      sessionGranularity: nextGranularity,
      ...(groupJoinPolicy ? { groupJoinPolicy } : {}),
      defaultOn: acc?.defaultOn ?? "mention",
      defaultBack: acc?.defaultBack ?? (bot.platform === "qq" ? "reply" : "send"),
      retainHistory: acc?.retainHistory ?? false,
      enabled: acc?.enabled ?? true,
      config: {
        ...(acc?.config ?? {}),
        sessionGranularity: nextGranularity,
      },
    });
  };

  const handleChangeTurnProgressMode = async (nextMode: WorldTurnProgressMode) => {
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再调整任务过程反馈。");
      return;
    }
    if (nextMode === turnProgress) return;
    setSavingProgressBotKey(botKey);
    try {
      await updateAccountProgressMode(accountName, nextMode);
      const chosen = TURN_PROGRESS_MODE_OPTIONS.find((o) => o.value === nextMode);
      toastSuccess(`已切换任务过程反馈：${chosen?.label ?? nextMode}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新任务过程反馈失败，请稍后重试。"));
    } finally {
      setSavingProgressBotKey(null);
    }
  };

  return (
    <div className="space-y-2">
      {showTransportStrip && (
        <div className="space-y-1 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="shrink-0 font-medium text-fg-subtle">连接通道</span>
              <Badge tone={transport.tone} size="sm">
                {transport.label}
              </Badge>
              {bot.transportState === "connected" && bot.identityLabel && (
                <span className="truncate text-[11px] font-medium text-fg">
                  {bot.identityLabel}
                </span>
              )}
            </div>
            <span className="shrink-0 text-[11px] text-fg-muted">{bot.label}</span>
          </div>
          {bot.transportState === "error" && bot.lastTransportError && (
            <div className="break-words text-[11px] leading-relaxed text-red-700 dark:text-red-300">
              {bot.lastTransportError}
            </div>
          )}
        </div>
      )}
      {onUpdateAccount && (
        <BotGranularityRow
          granularity={granularity}
          accountSessionId={bot.accountSessionId}
          busy={busy}
          onChange={(next) => void handleChangeBotGranularity(next)}
          onOpenSession={onOpenSession}
        />
      )}
      <BotTurnProgressRow
        mode={turnProgress}
        disabled={!accountName || busy || savingProgressBotKey === botKey}
        onChange={(next) => void handleChangeTurnProgressMode(next)}
      />
    </div>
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
  const activeTransport = getTransportBadgeMeta(bot);
  const activePlatformBadge = getPlatformBadgeMeta(bot.platform, bot.platformLabel);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge tone={activePlatformBadge.tone} size="sm">
            {activePlatformBadge.label}
          </Badge>
          <span className="truncate text-sm font-medium text-fg">{bot.label}</span>
          {bot.transportState === "connected" && bot.identityLabel && (
            <span className="truncate text-xs text-fg-muted">{bot.identityLabel}</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Badge tone={activeTransport.tone} size="sm">
            {activeTransport.label}
          </Badge>
          <Badge tone={BOT_TONE[bot.state]} size="sm">
            {bot.statusLabel}
          </Badge>
        </div>
      </div>
      <WorldBotSettingsBar
        bot={bot}
        accounts={accounts}
        busy={busy}
        showTransportStrip={false}
        onUpdateAccount={onUpdateAccount}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />
      {bot.transportState === "error" && bot.lastTransportError && (
        <Notice tone="danger">{bot.lastTransportError}</Notice>
      )}
      <Notice tone="info">
        把机器人拉进任意群聊发一句话，那个群就会自动出现在上方列表里，不用手填复杂的群 ID。
      </Notice>
      <WorldDiagnosticCard
        botLabel={bot.label}
        botStatusLabel={bot.statusLabel}
        diagnostic={diagnostic}
        testing={testing}
        onRunTest={() => void onTestBot(bot)}
      />
    </div>
  );
}
