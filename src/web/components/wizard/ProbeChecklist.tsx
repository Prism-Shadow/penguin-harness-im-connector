/**
 * Step 2b & Step 3 of `WorldSetupWizard`:
 * - Inline staged live probe (`WorldDiagnosticCard`) + post-probe save banner
 * - Auto-discover group join policy, autoSession, sessionGranularity, retainHistory
 * - Collapsible offline test group creation, submit button, and troubleshooting guide
 */
import { Badge, Button, FieldLabel, Input, Notice, Switch } from "@prismshadow/penguin-ui";
import type {
  WorldDiagnosticResult,
  WorldGroupJoinPolicy,
  WorldPlatformSetupGuide,
  WorldSessionGranularity,
} from "../../../shared/vocabulary.js";
import { WorldDiagnosticCard } from "../WorldDiagnosticCard";

/** Props for `ProbeChecklist`. */
export interface ProbeChecklistProps {
  guide: WorldPlatformSetupGuide;
  botLabel: string;
  isQrOnlyStep: boolean;
  resolvedBotId: string;
  diagnostic: WorldDiagnosticResult | null;
  testing: boolean;
  canSubmit: boolean;
  busy: boolean;
  groupJoinPolicy: WorldGroupJoinPolicy;
  onChangeGroupJoinPolicy: (next: WorldGroupJoinPolicy) => void;
  autoSession: boolean;
  onChangeAutoSession: (next: boolean) => void;
  sessionGranularity: WorldSessionGranularity;
  onChangeSessionGranularity: (next: WorldSessionGranularity) => void;
  retainHistory: boolean;
  onChangeRetainHistory: (next: boolean) => void;
  initialChatLabel: string;
  onChangeInitialChatLabel: (val: string) => void;
  initialTopicLabel: string;
  onChangeInitialTopicLabel: (val: string) => void;
  onTestConnection: () => void;
  onSubmit: () => void;
}

/** 2-option card selector for how newly joined unfamiliar groups are handled. */
function GroupJoinPolicyCard({
  value,
  onChange,
}: {
  value: WorldGroupJoinPolicy;
  onChange: (next: WorldGroupJoinPolicy) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-medium text-fg">新拉进陌生群时的行为</span>
        <Badge tone={value === "discover_only" ? "success" : "attention"} size="sm">
          {value === "discover_only" ? "先静默发现（防社死）" : "自动建对话回复"}
        </Badge>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          aria-pressed={value === "discover_only"}
          aria-label="先静默发现再通知我（防社死推荐）"
          onClick={() => onChange("discover_only")}
          className={`rounded-lg border p-2.5 text-left transition-colors ${
            value === "discover_only"
              ? "border-accent bg-accent/10"
              : "border-line/70 bg-surface hover:bg-surface-subtle/70"
          }`}
        >
          <div className="text-xs font-medium text-fg">先静默发现再通知我（防社死推荐）</div>
          <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
            陌生群首次发消息时仅静默登记并提醒你确认，绝不在陌生大群突然插话。
          </div>
        </button>
        <button
          type="button"
          aria-pressed={value === "auto_session"}
          aria-label="自动建对话并按规则回复"
          onClick={() => onChange("auto_session")}
          className={`rounded-lg border p-2.5 text-left transition-colors ${
            value === "auto_session"
              ? "border-accent bg-accent/10"
              : "border-line/70 bg-surface hover:bg-surface-subtle/70"
          }`}
        >
          <div className="text-xs font-medium text-fg">自动建对话并按规则回复</div>
          <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
            收到新群消息后立即自动分配 AI 对话并按默认规则开始响应。
          </div>
        </button>
      </div>
    </div>
  );
}

/** 2-option card selector for per-channel vs whole-account session granularity. */
function SessionGranularityCard({
  value,
  onChange,
}: {
  value: WorldSessionGranularity;
  onChange: (next: WorldSessionGranularity) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/35 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-medium text-fg">对话隔离粒度</span>
        <Badge tone={value === "per_account" ? "info" : "neutral"} size="sm">
          {value === "per_account" ? "🧭 整号单会话 · 原路回发" : "🔒 按群独立会话"}
        </Badge>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          aria-pressed={value === "per_channel"}
          aria-label="每个群 / 话题独立对话（默认推荐）"
          onClick={() => onChange("per_channel")}
          className={`rounded-lg border p-2.5 text-left transition-colors ${
            value === "per_channel"
              ? "border-accent bg-accent/10"
              : "border-line/70 bg-surface hover:bg-surface-subtle/70"
          }`}
        >
          <div className="text-xs font-medium text-fg">🔒 每个群 / 话题独立对话（默认推荐）</div>
          <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
            不同群聊、子帖或 Issue 各自独立记忆，互不串话。
          </div>
        </button>
        <button
          type="button"
          aria-pressed={value === "per_account"}
          aria-label="整号共用一个对话（自动原路回发）"
          onClick={() => onChange("per_account")}
          className={`rounded-lg border p-2.5 text-left transition-colors ${
            value === "per_account"
              ? "border-accent bg-accent/10"
              : "border-line/70 bg-surface hover:bg-surface-subtle/70"
          }`}
        >
          <div className="text-xs font-medium text-fg">🧭 整号共用一个对话（自动原路回发）</div>
          <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
            这个机器人收到的所有聊天汇总到同一个 AI 对话里，但回复时依然严格发回发消息的那个群或话题。
          </div>
        </button>
      </div>
    </div>
  );
}

/** Collapsible troubleshooting list derived from the active platform's setup guide. */
function TroubleshootingAccordion({
  troubleshooting,
}: {
  troubleshooting: WorldPlatformSetupGuide["troubleshooting"];
}) {
  if (troubleshooting.length === 0) return null;
  return (
    <details className="rounded-xl border border-line/80 bg-surface-subtle/40 px-3 py-2 text-xs">
      <summary className="cursor-pointer select-none font-medium text-fg-subtle">
        常见卡壳问题排查（{troubleshooting.length} 条）
      </summary>
      <div className="mt-2 space-y-2">
        {troubleshooting.map((item, idx) => (
          <div
            key={`${item.symptom}-${idx}`}
            className="space-y-0.5 rounded-lg border border-line/60 bg-surface px-2.5 py-2"
          >
            <div className="font-medium text-fg">问题：{item.symptom}</div>
            <div className="text-[11px] text-fg-muted">原因：{item.cause}</div>
            <div className="text-[11px] text-accent">解决：{item.fix}</div>
          </div>
        ))}
      </div>
    </details>
  );
}

/** Renders the live connection probe, step 3 default policies, save trigger, and troubleshooting tips. */
export function ProbeChecklist({
  guide,
  botLabel,
  isQrOnlyStep,
  resolvedBotId,
  diagnostic,
  testing,
  canSubmit,
  busy,
  groupJoinPolicy,
  onChangeGroupJoinPolicy,
  autoSession,
  onChangeAutoSession,
  sessionGranularity,
  onChangeSessionGranularity,
  retainHistory,
  onChangeRetainHistory,
  initialChatLabel,
  onChangeInitialChatLabel,
  initialTopicLabel,
  onChangeInitialTopicLabel,
  onTestConnection,
  onSubmit,
}: ProbeChecklistProps) {
  return (
    <div className="space-y-3">
      {!isQrOnlyStep && (
        <div className="space-y-2.5">
          <WorldDiagnosticCard
            botLabel={botLabel.trim() || `${guide.displayName} 新机器人`}
            diagnostic={diagnostic}
            testing={testing}
            testButtonLabel="先测试连接"
            onRunTest={onTestConnection}
          />

          {diagnostic?.ok && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ok/35 bg-ok/10 px-2.5 py-2 text-xs">
              <div className="min-w-0 text-ok">
                ✅ <strong>连接测试已通过！</strong>
                <span className="ml-1 text-fg-subtle">
                  还未保存生效，点右侧按钮立即上线
                  {resolvedBotId ? `（已识别机器人 ID：${resolvedBotId}）` : ""}。
                </span>
              </div>
              <Button variant="primary" size="sm" disabled={!canSubmit} onClick={onSubmit}>
                {busy ? "正在保存…" : "立即保存并启用机器人"}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <div className="text-xs font-semibold text-fg">第 3 步：群聊怎么自动出现？</div>

        <Notice tone="info">
          <strong>不用手填复杂的群 ID！</strong>
          保存后把机器人拉进群发一句话，那个群就会自动出现在「我的机器人与群」里（默认不会乱插嘴，等你绑定对话后才会开始回复）。
        </Notice>

        <GroupJoinPolicyCard value={groupJoinPolicy} onChange={onChangeGroupJoinPolicy} />

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">新群 / 新话题自动开启对话</div>
            <div className="text-[11px] text-fg-muted">
              关闭时更安全（新群先等你确认再回复）；开启后收到消息会自动分配 AI 对话。
            </div>
          </div>
          <Switch
            aria-label="新群自动开独立对话"
            checked={autoSession}
            onChange={onChangeAutoSession}
          />
        </div>

        {autoSession && (
          <SessionGranularityCard
            value={sessionGranularity}
            onChange={onChangeSessionGranularity}
          />
        )}

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">默认保存本机聊天记录</div>
            <div className="text-[11px] text-fg-muted">
              默认关闭以保护隐私；打开后会在本机电脑保存最近聊天记录方便回看。
            </div>
          </div>
          <Switch checked={retainHistory} onChange={onChangeRetainHistory} />
        </div>

        {!isQrOnlyStep && (
          <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-2 text-xs">
            <summary className="cursor-pointer select-none font-medium text-fg-subtle">
              高级：先提前建一个测试群（离线体验用）
            </summary>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <FieldLabel>测试群名称（可选）</FieldLabel>
                <Input
                  value={initialChatLabel}
                  onChange={(e) => onChangeInitialChatLabel(e.target.value)}
                  placeholder="例如：产品讨论群"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel>话题 / 子线程（可选）</FieldLabel>
                <Input
                  value={initialTopicLabel}
                  onChange={(e) => onChangeInitialTopicLabel(e.target.value)}
                  placeholder="例如：发布讨论"
                />
              </div>
            </div>
          </details>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {isQrOnlyStep ? (
            <span className="text-[11px] text-fg-muted">
              通过上方本机安全录入表或终端扫码完成后，机器人会自动上线。
            </span>
          ) : (
            <Button variant="primary" size="sm" disabled={!canSubmit} onClick={onSubmit}>
              {busy ? "正在保存…" : "保存并启用机器人"}
            </Button>
          )}
        </div>
      </div>

      <TroubleshootingAccordion troubleshooting={guide.troubleshooting} />
    </div>
  );
}
