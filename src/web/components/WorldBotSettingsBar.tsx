/**
 * Bot Account Settings Bar & Unified Bot Inspector (`WorldBotFallbackCard`):
 * - Top `EntityHeader` (bot name + online `Dot` + `连接自检` button)
 * - Main `SettingsGroup` with ONLY 2 frequent controls: `默认触发` & `进度反馈`
 * - Advanced controls (`群友安全档位`, `进群策略`, `离线重连默认`, `默认会话粒度`, `诊断详情`)
 *   tucked inside `<CollapsibleSection title="高级设置" defaultOpen={false}>`
 */
import {
  Button,
  ChoiceGroup,
  CollapsibleSection,
  Dot,
  EntityHeader,
  GlyphIcon,
  ICONS,
  Notice,
  PrefRow,
  RuledSection,
  SettingsGroup,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldAccountRecord,
  WorldBotInfo,
  WorldDiagnosticResult,
  WorldGroupJoinPolicy,
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldSessionGranularity,
  WorldTurnProgressMode,
} from "../../shared/vocabulary.js";
import type { CreateWorldAccountPayload } from "../api";
import { getTransportBadgeMeta } from "../api-meta";
import {
  BOT_TONE,
  DEFAULT_ON_OPTIONS,
  getPlatformBadgeMeta,
  GRANULARITY_OPTIONS,
  GROUP_JOIN_OPTIONS,
  MEMBER_POLICY_OPTIONS,
  OFFLINE_CATCHUP_OPTIONS,
  resolveBotAccountName,
  resolveBotGranularity,
  resolveBotTurnProgressMode,
  TURN_PROGRESS_OPTIONS,
  useBotAccountSettings,
} from "./bot-settings-helpers";
import { WorldDiagnosticCard } from "./WorldDiagnosticCard";
import { WorldPlatformIcon } from "./WorldPlatformIcon";

export {
  BOT_TONE,
  getPlatformBadgeMeta,
  resolveBotAccountName,
  resolveBotGranularity,
  resolveBotTurnProgressMode,
};

function formatBotAdvancedMeta(st: ReturnType<typeof useBotAccountSettings>): string {
  const policyLabel =
    MEMBER_POLICY_OPTIONS.find((o) => o.value === st.memberPolicy)?.label ?? "纯聊天";
  const offlineLabel =
    OFFLINE_CATCHUP_OPTIONS.find((o) => o.value === st.offlineCatchUp)?.label ?? "跳过";
  return `${policyLabel} · 离线${offlineLabel}`;
}

function BotPrimarySettingsGroup({
  st,
  busy,
  canUpdateAccount,
}: {
  st: ReturnType<typeof useBotAccountSettings>;
  busy: boolean;
  canUpdateAccount: boolean;
}) {
  return (
    <SettingsGroup>
      {canUpdateAccount && (
        <PrefRow
          label="默认触发"
          info="新绑定空间默认使用的唤醒方式：仅 @ 需提及机器人、全量逐条触发、关闭仅旁听。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="默认触发"
            value={st.defaultOn}
            disabled={busy}
            options={DEFAULT_ON_OPTIONS}
            onChange={(v) => {
              const next = v as WorldOnMode;
              if (next !== st.defaultOn) void st.patchAccount({ defaultOn: next });
            }}
          />
        </PrefRow>
      )}

      <PrefRow
        label="进度反馈"
        info="任务运行期间的反馈形式：关闭、表情（👀 → ✅）或实时进度卡（Telegram / Discord / 飞书）。"
        wrapControl
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="进度反馈"
          value={st.turnProgress}
          disabled={!st.accountName || busy || st.savingKey === "progress"}
          options={TURN_PROGRESS_OPTIONS}
          onChange={(v) => void st.handleTurnProgress(v as WorldTurnProgressMode)}
        />
      </PrefRow>
    </SettingsGroup>
  );
}

function BotAdvancedSettingsRows({
  bot,
  st,
  busy,
  canUpdateAccount,
  onOpenSession,
}: {
  bot: WorldBotInfo;
  st: ReturnType<typeof useBotAccountSettings>;
  busy: boolean;
  canUpdateAccount: boolean;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <div className="space-y-3">
      <SettingsGroup>
        <PrefRow
          label="群友安全档位"
          info="普通群友触发 AI 时的本机工具权限：纯聊天、只读资料或跟随电脑端。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="群友安全档位"
            value={st.memberPolicy}
            disabled={!st.accountName || busy || st.savingKey === "policy"}
            options={MEMBER_POLICY_OPTIONS}
            onChange={(v) => void st.handleMemberPolicy(v as WorldMemberToolPolicy)}
          />
        </PrefRow>

        {canUpdateAccount && (
          <PrefRow
            label="进群策略"
            info="机器人首次进入新群时的默认动作：静默发现仅记录列表等待绑定，自动建会话则直接创建独立对话。"
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="进群策略"
              value={st.joinPolicy}
              disabled={busy}
              options={GROUP_JOIN_OPTIONS}
              onChange={(v) => {
                const next = v as WorldGroupJoinPolicy;
                if (next !== st.joinPolicy) {
                  void st.patchAccount({
                    groupJoinPolicy: next,
                    autoSession: next === "auto_session",
                  });
                }
              }}
            />
          </PrefRow>
        )}

        {canUpdateAccount && (
          <PrefRow
            label="离线重连默认"
            info="账号重新上线后对离线积压消息的默认处理策略，可被单个空间覆盖。"
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="离线重连默认"
              value={st.offlineCatchUp}
              disabled={busy}
              options={OFFLINE_CATCHUP_OPTIONS}
              onChange={(v) => {
                const next = v as WorldOfflineCatchUpMode;
                if (next !== st.offlineCatchUp) void st.patchAccount({ offlineCatchUp: next });
              }}
            />
          </PrefRow>
        )}

        {canUpdateAccount && (
          <PrefRow
            label="默认会话粒度"
            info="按群独立时每个群使用独立 AI 记忆；整号共用时所有群共用一个对话，回复自动原路回发。"
            hint={
              st.granularity === "per_account" && bot.accountSessionId && onOpenSession ? (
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
              aria-label="默认会话粒度"
              value={st.granularity}
              disabled={busy}
              options={GRANULARITY_OPTIONS}
              onChange={(v) => {
                const next = v as WorldSessionGranularity;
                if (next !== st.granularity) void st.patchAccount({ sessionGranularity: next });
              }}
            />
          </PrefRow>
        )}
      </SettingsGroup>

      {st.memberPolicy === "inherit" && (
        <Notice tone="attention">
          普通群友当前与电脑端共享工具权限；公开群建议切回「纯聊天」。
        </Notice>
      )}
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
  const transport = getTransportBadgeMeta(bot);
  const st = useBotAccountSettings({ bot, accounts, onUpdateAccount, onRefresh });

  return (
    <div className="space-y-4">
      <RuledSection
        title="常用设置"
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
        <BotPrimarySettingsGroup st={st} busy={busy} canUpdateAccount={Boolean(onUpdateAccount)} />
      </RuledSection>

      <CollapsibleSection
        leading={<GlyphIcon d={ICONS.sliders} size={14} className="text-fg-muted" />}
        title="高级设置"
        meta={formatBotAdvancedMeta(st)}
        defaultOpen={false}
      >
        <div className="p-3">
          <BotAdvancedSettingsRows
            bot={bot}
            st={st}
            busy={busy}
            canUpdateAccount={Boolean(onUpdateAccount)}
            onOpenSession={onOpenSession}
          />
        </div>
      </CollapsibleSection>
    </div>
  );
}

export interface WorldBotFallbackCardProps {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  boundSessionCount?: number;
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
  boundSessionCount = 0,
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
  const st = useBotAccountSettings({ bot, accounts, onUpdateAccount, onRefresh });

  return (
    <div className="space-y-4">
      <EntityHeader
        media={<WorldPlatformIcon platform={bot.platform} size={26} showTitle={false} />}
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
              {boundSessionCount > 0 ? ` · 全局配置（影响 ${boundSessionCount} 个对话）` : ""}
            </span>
          </>
        }
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={testing}
              onClick={() => void onTestBot(bot)}
            >
              <GlyphIcon d={ICONS.refresh} size={13} />
              <span>{testing ? "检测中…" : "检测连接"}</span>
            </Button>
            {bot.accountSessionId && onOpenSession && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOpenSession(bot.accountSessionId!)}
              >
                <GlyphIcon d={ICONS.externalLink} size={13} />
                <span>打开对话</span>
              </Button>
            )}
          </>
        }
      />

      {bot.transportState === "error" && bot.lastTransportError && (
        <Notice tone="danger">{bot.lastTransportError}</Notice>
      )}

      <BotPrimarySettingsGroup st={st} busy={busy} canUpdateAccount={Boolean(onUpdateAccount)} />

      <CollapsibleSection
        leading={<GlyphIcon d={ICONS.sliders} size={14} className="text-fg-muted" />}
        title="高级设置"
        meta={formatBotAdvancedMeta(st)}
        defaultOpen={false}
      >
        <div className="space-y-4 p-4">
          <BotAdvancedSettingsRows
            bot={bot}
            st={st}
            busy={busy}
            canUpdateAccount={Boolean(onUpdateAccount)}
            onOpenSession={onOpenSession}
          />

          <RuledSection title="诊断详情" level={3}>
            <WorldDiagnosticCard
              botLabel={bot.label}
              botStatusLabel={bot.statusLabel}
              diagnostic={diagnostic}
              testing={testing}
              testButtonLabel="连接自检"
              onRunTest={() => void onTestBot(bot)}
            />
          </RuledSection>
        </div>
      </CollapsibleSection>
    </div>
  );
}
