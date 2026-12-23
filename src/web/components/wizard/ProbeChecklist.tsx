/**
 * Step 3 of `WorldSetupWizard`:
 * - Staged connection probe rendered via `StepLine` (replacing nested diagnostic cards)
 * - Default group join / session granularity / history retention policies via `SettingsGroup` + `PrefRow`
 * - Collapsible offline test group seeding and platform troubleshooting rows
 */
import {
  Button,
  ChoiceGroup,
  CopyButton,
  Dot,
  Input,
  ListRow,
  PrefRow,
  RuledSection,
  SettingsGroup,
  StepLine,
  Switch,
  type StepLineState,
  type StepLineStep,
} from "@prismshadow/penguin-ui";
import type {
  WorldDiagnosticResult,
  WorldDiagnosticStep,
  WorldGroupJoinPolicy,
  WorldPlatformSetupGuide,
  WorldSessionGranularity,
} from "../../../shared/vocabulary.js";

const DEFAULT_PROBE_STAGES: ReadonlyArray<{ key: string; name: string }> = [
  { key: "credentials", name: "验证密钥" },
  { key: "permissions", name: "检查权限" },
  { key: "connection", name: "连接服务" },
  { key: "inbound", name: "接收消息" },
  { key: "outbound", name: "发送回复" },
];

const STEP_ASIDE_LABEL: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "注意",
  failed: "未通过",
  skipped: "跳过",
};

const DIAGNOSTIC_DOT_TONE = {
  healthy: "success",
  warning: "attention",
  error: "danger",
} as const;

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

/** Maps a diagnostic step status to Penguin `StepLineState`. */
function mapDiagnosticStepState(status: WorldDiagnosticStep["status"]): StepLineState {
  switch (status) {
    case "passed":
      return "done";
    case "failed":
      return "failed";
    case "warning":
      return "stopped";
    case "skipped":
      return "pending";
  }
}

/** Converts live probe results (or idle/testing placeholders) into `StepLineStep[]`. */
function buildProbeSteps(
  diagnostic: WorldDiagnosticResult | null,
  testing: boolean,
): StepLineStep[] {
  if (diagnostic && diagnostic.steps.length > 0) {
    return diagnostic.steps.map((step, idx) => ({
      key: `${step.stage}-${idx}`,
      name: step.stageLabel,
      state: mapDiagnosticStepState(step.status),
      aside: STEP_ASIDE_LABEL[step.status],
      detail:
        step.status === "passed"
          ? undefined
          : [step.detail, step.fixHint].filter(Boolean).join(" · "),
    }));
  }

  return DEFAULT_PROBE_STAGES.map((stage, idx) => ({
    key: stage.key,
    name: stage.name,
    state: testing && idx === 0 ? "current" : "pending",
  }));
}

function ProbeDefaultPoliciesSection({
  guide,
  isQrOnlyStep,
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
}: Pick<
  ProbeChecklistProps,
  | "guide"
  | "isQrOnlyStep"
  | "groupJoinPolicy"
  | "onChangeGroupJoinPolicy"
  | "autoSession"
  | "onChangeAutoSession"
  | "sessionGranularity"
  | "onChangeSessionGranularity"
  | "retainHistory"
  | "onChangeRetainHistory"
  | "initialChatLabel"
  | "onChangeInitialChatLabel"
  | "initialTopicLabel"
  | "onChangeInitialTopicLabel"
>) {
  return (
    <RuledSection
      title="默认策略"
      level={3}
      info="保存后将机器人拉入群聊并发送消息即可自动发现，无需手动填群 ID。"
    >
      <div className="space-y-4">
        <SettingsGroup>
          <PrefRow
            label="新群策略"
            info="先静默发现：新群首次发言只登记并提醒确认，不自动插话；自动建对话：立即按默认规则开始响应。"
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="新群策略"
              value={groupJoinPolicy}
              onChange={(val) => onChangeGroupJoinPolicy(val as WorldGroupJoinPolicy)}
              options={[
                { value: "discover_only", label: "先静默发现再通知我" },
                { value: "auto_session", label: "自动建对话" },
              ]}
            />
          </PrefRow>

          <PrefRow
            label="新群自动开对话"
            info="关闭时新群先等你确认后再回复；开启后收到消息会自动分配 AI 对话。"
          >
            <Switch
              aria-label="新群自动开独立对话"
              checked={autoSession}
              onChange={onChangeAutoSession}
            />
          </PrefRow>

          {autoSession && (
            <PrefRow
              label="会话隔离粒度"
              info="按群独立：不同群或话题各自独立记忆；整号单会话：汇总到同一对话，但回复仍严格原路发回原群或话题。"
              wrapControl
            >
              <ChoiceGroup
                shape="chip"
                size="sm"
                aria-label="会话隔离粒度"
                value={sessionGranularity}
                onChange={(val) => onChangeSessionGranularity(val as WorldSessionGranularity)}
                options={[
                  { value: "per_channel", label: "按群独立" },
                  { value: "per_account", label: "整号单会话" },
                ]}
              />
            </PrefRow>
          )}

          <PrefRow
            label="本机留存记录"
            info="默认关闭以保护隐私；开启后在本机保存最近聊天记录便于回看与游标拉取。"
          >
            <Switch
              aria-label="默认保存本机聊天记录"
              checked={retainHistory}
              onChange={onChangeRetainHistory}
            />
          </PrefRow>
        </SettingsGroup>

        {!isQrOnlyStep && (
          <details className="border-t border-line-muted pt-3 text-xs">
            <summary className="cursor-pointer select-none font-medium text-fg-muted hover:text-fg">
              高级：预建离线测试群
            </summary>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Input
                label="测试群名称"
                value={initialChatLabel}
                onChange={(e) => onChangeInitialChatLabel(e.target.value)}
                placeholder="例如：产品讨论群"
              />
              <Input
                label="话题 / 子线程"
                value={initialTopicLabel}
                onChange={(e) => onChangeInitialTopicLabel(e.target.value)}
                placeholder="例如：发布讨论"
              />
            </div>
          </details>
        )}

        {guide.troubleshooting.length > 0 && (
          <details className="border-t border-line-muted pt-3 text-xs">
            <summary className="cursor-pointer select-none font-medium text-fg-muted hover:text-fg">
              常见排查（{guide.troubleshooting.length}）
            </summary>
            <div className="mt-2">
              {guide.troubleshooting.map((item, idx) => (
                <ListRow
                  key={`${item.symptom}-${idx}`}
                  title={item.symptom}
                  description={`${item.cause} · ${item.fix}`}
                />
              ))}
            </div>
          </details>
        )}
      </div>
    </RuledSection>
  );
}

/** Renders the staged connection probe `StepLine`, default policies, and collapsible options. */
export function ProbeChecklist(props: ProbeChecklistProps) {
  const {
    isQrOnlyStep,
    resolvedBotId,
    diagnostic,
    testing,
    canSubmit,
    busy,
    onTestConnection,
    onSubmit,
  } = props;
  const probeSteps = buildProbeSteps(diagnostic, testing);
  const probeTone = diagnostic ? DIAGNOSTIC_DOT_TONE[diagnostic.status] : "neutral";

  return (
    <div className="space-y-6">
      {!isQrOnlyStep && (
        <RuledSection
          title="连接测试"
          level={3}
          info="按阶段校验密钥、权限与通道连通性，不会向任何群聊发送公开消息。"
          actions={
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={testing || busy}
                onClick={onTestConnection}
              >
                {testing ? "测试中…" : "先测试连接"}
              </Button>
              {diagnostic && (
                <CopyButton text={diagnostic.copyText} label="复制诊断信息" size="sm" />
              )}
            </>
          }
        >
          <div className="space-y-3">
            {diagnostic && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 text-fg">
                  <Dot tone={probeTone} size="xs" />
                  <span className="font-medium">{diagnostic.statusLabel}</span>
                  <span className="text-fg-muted">
                    · {diagnostic.probeMode === "live" ? "实时探测" : "本地检查"}
                    {resolvedBotId ? ` · ID ${resolvedBotId}` : ""}
                  </span>
                </span>
                {diagnostic.ok && (
                  <Button variant="primary" size="sm" disabled={!canSubmit} onClick={onSubmit}>
                    {busy ? "保存中…" : "保存并启用机器人"}
                  </Button>
                )}
              </div>
            )}

            <StepLine
              variant={testing ? "default" : "checklist"}
              label="连接测试步骤"
              steps={probeSteps}
            />
          </div>
        </RuledSection>
      )}

      <ProbeDefaultPoliciesSection {...props} />
    </div>
  );
}
