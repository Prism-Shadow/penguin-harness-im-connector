/**
 * Unified 3-Step Bot Setup Wizard ("接入平台"):
 * Renders inside Penguin `PagedDialog` (3 rail steps: 1. 选择平台 / 2. 填写凭据 / 3. 测试并保存)
 * when `open` is provided, and falls back to a clean ruled inline layout when `open` is omitted.
 */
import { useEffect, useState } from "react";
import {
  Button,
  PagedDialog,
  PagedDialogFoot,
  toastError,
  toastSuccess,
  type PagedDialogGroup,
} from "@prismshadow/penguin-ui";
import type {
  WorldDiagnosticResult,
  WorldGroupJoinPolicy,
  WorldOverviewResponse,
  WorldSessionGranularity,
} from "../../../shared/vocabulary.js";
import {
  testWorldAccountConnection,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
} from "../../api";
import { friendlyWorldError } from "../../api-meta";
import { CredentialForm } from "./CredentialForm";
import { PlatformPicker } from "./PlatformPicker";
import { ProbeChecklist } from "./ProbeChecklist";
import {
  buildCredentials,
  decodeDiscordBotIdFromToken,
  extractBotId,
  extractDisplayNameFromIdentityLabel,
  extractIdFromIdentityLabel,
  parseRepoList,
  resolveWizardGuide,
  type QQAuthMode,
  type WizardPlatform,
} from "./wizard-guides";

export { decodeDiscordBotIdFromToken, extractBotId };

type WizardStepKey = "platform" | "credentials" | "probe";

const WIZARD_RAIL_GROUPS: ReadonlyArray<PagedDialogGroup<WizardStepKey>> = [
  {
    key: "steps",
    items: [
      { key: "platform", label: "1. 选择平台", info: "支持 QQ、飞书、Telegram、Discord、微信与 GitHub 代码仓。" },
      { key: "credentials", label: "2. 填写凭据", info: "凭据仅保存在本机保险库，不进入聊天上下文。" },
      { key: "probe", label: "3. 测试并保存", info: "先探测通道连通性并配置默认新群策略，确认后保存上线。" },
    ],
  },
];

/** Props for `WorldSetupWizard`. */
export interface WorldSetupWizardProps {
  /** Controls `PagedDialog` visibility; omit to render inline (for standalone / test mounting). */
  open?: boolean;
  onClose?: () => void;
  overview?: WorldOverviewResponse;
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  initialPlatform?: WizardPlatform;
  initialGranularity?: WorldSessionGranularity;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCreateInitialBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onDone: () => void;
}

/** Builds the account creation payload from current setup wizard form state. */
function buildAccountPayload(p: {
  platform: WizardPlatform;
  botId: string;
  botLabel: string;
  displayName: string;
  agentId: string;
  sessionId: string;
  autoSession: boolean;
  sessionGranularity: WorldSessionGranularity;
  groupJoinPolicy: WorldGroupJoinPolicy;
  retainHistory: boolean;
  allChecked: boolean;
  liveTransport: boolean;
  apiBaseUrl: string;
  gatewayUrl: string;
  fieldValues: Record<string, string>;
}): CreateWorldAccountPayload {
  const credentials = buildCredentials(p.platform, p.fieldValues);
  const apiBaseUrl = p.apiBaseUrl.trim();
  const gatewayUrl = p.gatewayUrl.trim();
  const installationId = p.platform === "github" ? (p.fieldValues.installationId || "").trim() : "";
  const repos = p.platform === "github" ? parseRepoList(p.fieldValues.repos) : [];
  const defaultLabel = p.botId ? `${p.displayName} 机器人 (${p.botId})` : `${p.displayName} 机器人`;

  return {
    platform: p.platform,
    botId: p.botId,
    botLabel: p.botLabel.trim() || defaultLabel,
    agentId: p.agentId.trim(),
    autoSession: p.autoSession,
    sessionGranularity: p.sessionGranularity,
    groupJoinPolicy: p.groupJoinPolicy,
    defaultOn: "mention",
    defaultBack: p.platform === "qq" ? "reply" : "send",
    retainHistory: p.retainHistory,
    enabled: true,
    sessionId: p.sessionId,
    ...(credentials ? { credentials } : {}),
    config: {
      checklistCompleted: p.allChecked,
      liveTransport: p.liveTransport,
      sessionGranularity: p.sessionGranularity,
      groupJoinPolicy: p.groupJoinPolicy,
      ...(installationId ? { installationId } : {}),
      ...(repos.length > 0 ? { repos } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    },
  };
}

/** Builds an optional offline test group binding payload when the user fills an initial chat label. */
function buildInitialBindingPayload(
  platform: WizardPlatform,
  botId: string,
  sessionId: string,
  chatLabel: string,
  topicLabel: string,
  retainHistory: boolean,
): CreateWorldBindingPayload {
  const cleanChat = chatLabel.trim();
  const cleanTopic = topicLabel.trim();
  const chatSlug = cleanChat.replace(/\s+/g, "-");
  const scopeKey = cleanTopic
    ? `${platform}/${botId}/group/${chatSlug}/topic/${cleanTopic.replace(/\s+/g, "-")}`
    : `${platform}/${botId}/group/${chatSlug}`;
  return {
    scopeKey,
    sessionId,
    botId,
    platform,
    chatKind: "group",
    chatLabel: cleanChat,
    ...(cleanTopic ? { topicLabel: cleanTopic } : {}),
    on: "mention",
    observe: false,
    back: platform === "qq" ? "reply" : "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory,
  };
}

/** Hook encapsulating wizard form state, scenario preset syncing, live probe, and submission. */
function useSetupWizardState(props: WorldSetupWizardProps) {
  const { open, overview, sessionId, agents, defaultAgentId, busy, initialPlatform, initialGranularity } = props;
  const [step, setStep] = useState<WizardStepKey>("platform");
  const [platform, setPlatform] = useState<WizardPlatform>(initialPlatform ?? "qq");
  const [qqAuthMode, setQqAuthMode] = useState<QQAuthMode>("qr");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [botLabel, setBotLabel] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [autoSession, setAutoSession] = useState(initialGranularity === "per_account");
  const [groupJoinPolicy, setGroupJoinPolicy] = useState<WorldGroupJoinPolicy>("discover_only");
  const [sessionGranularity, setSessionGranularity] = useState<WorldSessionGranularity>(
    initialGranularity ?? "per_channel",
  );
  const [retainHistory, setRetainHistory] = useState(false);
  const [liveTransport, setLiveTransport] = useState(true);
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [initialChatLabel, setInitialChatLabel] = useState("");
  const [initialTopicLabel, setInitialTopicLabel] = useState("");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [diagnostic, setDiagnostic] = useState<WorldDiagnosticResult | null>(null);
  const [probedBotId, setProbedBotId] = useState("");

  useEffect(() => {
    if (!open) return;
    if (initialPlatform) {
      setPlatform(initialPlatform);
      setDiagnostic(null);
      setProbedBotId("");
    }
    if (initialGranularity) {
      setSessionGranularity(initialGranularity);
      if (initialGranularity === "per_account") setAutoSession(true);
    }
    setStep("platform");
  }, [open, initialPlatform, initialGranularity]);

  const guide = resolveWizardGuide(platform, overview);
  const resolvedBotId = extractBotId(platform, fieldValues, probedBotId);
  const hasTokenCredential = Boolean((fieldValues.botToken || fieldValues.token || "").trim());
  const allChecked = guide.checklist.every((item) => checked[item.id]);
  const isQrOnlyStep = platform === "wechat" || (platform === "qq" && qqAuthMode === "qr");
  const canSubmit =
    !isQrOnlyStep &&
    (resolvedBotId !== "" || (platform === "discord" && hasTokenCredential)) &&
    agentId.trim() !== "" &&
    !busy;

  const handleTestConnection = async () => {
    const credentials = buildCredentials(platform, fieldValues);
    if (!resolvedBotId && !(platform === "discord" && credentials?.botToken)) {
      toastError("请先填写机器人 ID 或密钥，再点击测试连接。");
      return;
    }
    setTesting(true);
    try {
      const res = await testWorldAccountConnection({
        platform,
        botId: resolvedBotId,
        botLabel: botLabel.trim() || `${guide.displayName} 机器人`,
        agentId: agentId.trim(),
        ...(credentials ? { credentials, liveProbe: true } : {}),
        ...(apiBaseUrl.trim() ? { apiBaseUrl: apiBaseUrl.trim() } : {}),
        ...(gatewayUrl.trim() ? { gatewayUrl: gatewayUrl.trim() } : {}),
      });
      setDiagnostic(res);
      const detectedId =
        (res.botId && res.botId !== "discord-pending" ? res.botId.trim() : "") ||
        extractIdFromIdentityLabel(res.identityLabel);
      if (detectedId && !fieldValues.appId?.trim() && !fieldValues.botId?.trim()) setProbedBotId(detectedId);
      if (res.ok && !botLabel.trim()) {
        const autoName = extractDisplayNameFromIdentityLabel(res.identityLabel);
        if (autoName) setBotLabel(autoName);
      }
      if (res.ok) toastSuccess("连接测试通过，可点击保存并启用机器人。");
      else toastError(res.fixHint || res.summary);
    } catch (err) {
      toastError(friendlyWorldError(err, "连接测试失败，请检查填写内容后重试。"));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async () => {
    await props.onCreateAccount(
      buildAccountPayload({
        platform, botId: resolvedBotId, botLabel, displayName: guide.displayName,
        agentId, sessionId, autoSession, sessionGranularity, groupJoinPolicy,
        retainHistory, allChecked, liveTransport, apiBaseUrl, gatewayUrl, fieldValues,
      }),
    );
    if (initialChatLabel.trim() !== "") {
      await props.onCreateInitialBinding(
        buildInitialBindingPayload(
          platform, resolvedBotId, sessionId, initialChatLabel, initialTopicLabel, retainHistory,
        ),
      );
    }
    setFieldValues({});
    setBotLabel("");
    setApiBaseUrl("");
    setGatewayUrl("");
    setInitialChatLabel("");
    setInitialTopicLabel("");
    setDiagnostic(null);
    props.onDone();
  };

  return {
    step, setStep, platform, setPlatform, qqAuthMode, setQqAuthMode,
    fieldValues, setFieldValues, botLabel, setBotLabel, agentId, setAgentId,
    autoSession, setAutoSession, groupJoinPolicy, setGroupJoinPolicy,
    sessionGranularity, setSessionGranularity, retainHistory, setRetainHistory,
    liveTransport, setLiveTransport, apiBaseUrl, setApiBaseUrl,
    gatewayUrl, setGatewayUrl, initialChatLabel, setInitialChatLabel,
    initialTopicLabel, setInitialTopicLabel, checked, setChecked,
    testing, diagnostic, setDiagnostic, setProbedBotId,
    guide, resolvedBotId, isQrOnlyStep, canSubmit, handleTestConnection, handleSubmit,
  };
}

/** Sticky action bar rendered at the bottom of the dialog pane or inline layout. */
function WizardActionBar(p: {
  mode: "dialog" | "inline";
  step: WizardStepKey;
  isQrOnlyStep: boolean;
  testing: boolean;
  canSubmit: boolean;
  busy: boolean;
  diagnosticOk: boolean;
  onSelectStep: (next: WizardStepKey) => void;
  onTestConnection: () => void;
  onSubmit: () => void;
}) {
  const statusText = p.isQrOnlyStep ? "扫码模式" : p.diagnosticOk ? "测试已通过" : "未测试";
  const testBtn = (
    <Button
      variant="secondary"
      size="sm"
      disabled={p.isQrOnlyStep || p.testing || p.busy}
      onClick={() => {
        if (p.mode === "dialog" && p.step === "credentials") p.onSelectStep("probe");
        p.onTestConnection();
      }}
    >
      {p.testing ? "测试中…" : "先测试连接"}
    </Button>
  );

  const content = (
    <div data-testid="wizard-sticky-action-bar" className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-fg-muted">{statusText}</span>
      <div className="flex flex-wrap items-center gap-2">
        {p.mode === "dialog" && p.step === "platform" && (
          <Button variant="primary" size="sm" onClick={() => p.onSelectStep("credentials")}>
            下一步：填写凭据
          </Button>
        )}
        {p.mode === "dialog" && p.step === "credentials" && (
          <>
            <Button variant="secondary" size="sm" onClick={() => p.onSelectStep("platform")}>
              上一步
            </Button>
            {!p.isQrOnlyStep && testBtn}
            <Button variant="primary" size="sm" onClick={() => p.onSelectStep("probe")}>
              下一步：测试并保存
            </Button>
          </>
        )}
        {(p.mode === "inline" || p.step === "probe") && (
          <>
            {p.mode === "dialog" && (
              <Button variant="secondary" size="sm" onClick={() => p.onSelectStep("credentials")}>
                上一步
              </Button>
            )}
            {testBtn}
            <Button variant="primary" size="sm" disabled={!p.canSubmit} onClick={p.onSubmit}>
              {p.busy ? "保存中…" : "保存并启用机器人"}
            </Button>
          </>
        )}
      </div>
    </div>
  );

  if (p.mode === "dialog") {
    return <PagedDialogFoot className="mt-6">{content}</PagedDialogFoot>;
  }
  return (
    <div className="sticky bottom-0 z-10 border-t border-line bg-surface/95 py-2.5 backdrop-blur-sm">
      {content}
    </div>
  );
}

/** 3-step onboarding wizard supporting both `PagedDialog` modal mode and inline rendering. */
export function WorldSetupWizard(props: WorldSetupWizardProps) {
  const st = useSetupWizardState(props);
  const runTest = () => void st.handleTestConnection();
  const runSubmit = () => void st.handleSubmit();

  const platformPane = (
    <PlatformPicker
      platform={st.platform}
      guide={st.guide}
      checked={st.checked}
      onSelectPlatform={(next) => {
        st.setPlatform(next);
        st.setDiagnostic(null);
        st.setProbedBotId("");
      }}
      onToggleChecklist={(id, next) => st.setChecked((prev) => ({ ...prev, [id]: next }))}
    />
  );

  const credentialsPane = (
    <CredentialForm
      platform={st.platform} guide={st.guide}
      qqAuthMode={st.qqAuthMode}
      onChangeQqAuthMode={(mode) => { st.setQqAuthMode(mode); st.setDiagnostic(null); }}
      botLabel={st.botLabel} onChangeBotLabel={st.setBotLabel}
      agentId={st.agentId} onChangeAgentId={st.setAgentId} agents={props.agents}
      fieldValues={st.fieldValues}
      onChangeFieldValue={(key, nextVal) => {
        st.setFieldValues((prev) => ({ ...prev, [key]: nextVal }));
        if (key === "botToken" || key === "token" || key === "appId") st.setProbedBotId("");
      }}
      liveTransport={st.liveTransport} onChangeLiveTransport={st.setLiveTransport}
      apiBaseUrl={st.apiBaseUrl} onChangeApiBaseUrl={st.setApiBaseUrl}
      gatewayUrl={st.gatewayUrl} onChangeGatewayUrl={st.setGatewayUrl}
      isQrOnlyStep={st.isQrOnlyStep} resolvedBotId={st.resolvedBotId}
    />
  );

  const probePane = (
    <ProbeChecklist
      guide={st.guide} botLabel={st.botLabel}
      isQrOnlyStep={st.isQrOnlyStep} resolvedBotId={st.resolvedBotId}
      diagnostic={st.diagnostic} testing={st.testing} canSubmit={st.canSubmit} busy={props.busy}
      groupJoinPolicy={st.groupJoinPolicy} onChangeGroupJoinPolicy={st.setGroupJoinPolicy}
      autoSession={st.autoSession} onChangeAutoSession={st.setAutoSession}
      sessionGranularity={st.sessionGranularity} onChangeSessionGranularity={st.setSessionGranularity}
      retainHistory={st.retainHistory} onChangeRetainHistory={st.setRetainHistory}
      initialChatLabel={st.initialChatLabel} onChangeInitialChatLabel={st.setInitialChatLabel}
      initialTopicLabel={st.initialTopicLabel} onChangeInitialTopicLabel={st.setInitialTopicLabel}
      onTestConnection={runTest} onSubmit={runSubmit}
    />
  );

  const actionProps = {
    step: st.step, isQrOnlyStep: st.isQrOnlyStep, testing: st.testing,
    canSubmit: st.canSubmit, busy: props.busy, diagnosticOk: Boolean(st.diagnostic?.ok),
    onSelectStep: st.setStep, onTestConnection: runTest, onSubmit: runSubmit,
  };

  if (props.open !== undefined) {
    return (
      <PagedDialog<WizardStepKey>
        open={props.open}
        onClose={props.onClose ?? props.onDone}
        title="接入平台"
        groups={WIZARD_RAIL_GROUPS}
        active={st.step}
        onSelect={st.setStep}
      >
        {st.step === "platform" && platformPane}
        {st.step === "credentials" && credentialsPane}
        {st.step === "probe" && probePane}
        <WizardActionBar mode="dialog" {...actionProps} />
      </PagedDialog>
    );
  }

  return (
    <div className="space-y-6">
      {platformPane}
      {credentialsPane}
      {probePane}
      <WizardActionBar mode="inline" {...actionProps} />
    </div>
  );
}
