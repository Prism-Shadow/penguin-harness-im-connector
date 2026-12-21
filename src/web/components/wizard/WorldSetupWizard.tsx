/**
 * Unified 3-Step Beginner-Friendly Bot Setup Wizard ("添加机器人"):
 * Composes `PlatformPicker`, `CredentialForm`, and `ProbeChecklist` with live probe
 * diagnostics, automatic Discord/Telegram Bot ID extraction, and optional offline group seeding.
 */
import { useState } from "react";
import { Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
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

/** Props for `WorldSetupWizard`. */
export interface WorldSetupWizardProps {
  overview?: WorldOverviewResponse;
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  initialPlatform?: WizardPlatform;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCreateInitialBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onDone: () => void;
}

/** Builds the account creation payload from current setup wizard form state. */
function buildAccountPayload(params: {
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
  const { platform, botId, fieldValues } = params;
  const cleanLabel =
    params.botLabel.trim() ||
    (botId ? `${params.displayName} 机器人 (${botId})` : `${params.displayName} 机器人`);
  const credentials = buildCredentials(platform, fieldValues);
  const cleanApiBaseUrl = params.apiBaseUrl.trim();
  const cleanGatewayUrl = params.gatewayUrl.trim();
  const githubInstallationId =
    platform === "github" ? (fieldValues.installationId || "").trim() : "";
  const githubRepos = platform === "github" ? parseRepoList(fieldValues.repos) : [];

  return {
    platform,
    botId,
    botLabel: cleanLabel,
    agentId: params.agentId.trim(),
    autoSession: params.autoSession,
    sessionGranularity: params.sessionGranularity,
    groupJoinPolicy: params.groupJoinPolicy,
    defaultOn: "mention",
    defaultBack: platform === "qq" ? "reply" : "send",
    retainHistory: params.retainHistory,
    enabled: true,
    sessionId: params.sessionId,
    ...(credentials ? { credentials } : {}),
    config: {
      checklistCompleted: params.allChecked,
      liveTransport: params.liveTransport,
      sessionGranularity: params.sessionGranularity,
      groupJoinPolicy: params.groupJoinPolicy,
      ...(githubInstallationId ? { installationId: githubInstallationId } : {}),
      ...(githubRepos.length > 0 ? { repos: githubRepos } : {}),
      ...(cleanApiBaseUrl ? { apiBaseUrl: cleanApiBaseUrl } : {}),
      ...(cleanGatewayUrl ? { gatewayUrl: cleanGatewayUrl } : {}),
    },
  };
}

/** Builds an optional offline test group binding payload when the user fills an initial chat label. */
function buildInitialBindingPayload(
  platform: WizardPlatform,
  botId: string,
  sessionId: string,
  initialChatLabel: string,
  initialTopicLabel: string,
  retainHistory: boolean,
): CreateWorldBindingPayload {
  const trimmedLabel = initialChatLabel.trim();
  const chatSlug = trimmedLabel.replace(/\s+/g, "-");
  const topic = initialTopicLabel.trim();
  const scopeKey = topic
    ? `${platform}/${botId}/group/${chatSlug}/topic/${topic.replace(/\s+/g, "-")}`
    : `${platform}/${botId}/group/${chatSlug}`;
  return {
    scopeKey,
    sessionId,
    botId,
    platform,
    chatKind: "group",
    chatLabel: trimmedLabel,
    ...(topic ? { topicLabel: topic } : {}),
    on: "mention",
    observe: false,
    back: platform === "qq" ? "reply" : "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory,
  };
}

/** Hook encapsulating wizard form state, live connection probe, and account submission flow. */
function useSetupWizardState(props: WorldSetupWizardProps) {
  const { overview, sessionId, agents, defaultAgentId, busy, initialPlatform } = props;
  const [platform, setPlatform] = useState<WizardPlatform>(initialPlatform ?? "qq");
  const [qqAuthMode, setQqAuthMode] = useState<QQAuthMode>("qr");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [botLabel, setBotLabel] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [autoSession, setAutoSession] = useState(false);
  const [groupJoinPolicy, setGroupJoinPolicy] = useState<WorldGroupJoinPolicy>("discover_only");
  const [sessionGranularity, setSessionGranularity] =
    useState<WorldSessionGranularity>("per_channel");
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
      if (detectedId && !fieldValues.appId?.trim() && !fieldValues.botId?.trim()) {
        setProbedBotId(detectedId);
      }
      if (res.ok && !botLabel.trim()) {
        const autoName = extractDisplayNameFromIdentityLabel(res.identityLabel);
        if (autoName) setBotLabel(autoName);
      }
      if (res.ok) toastSuccess("连接测试通过！请点击「保存并启用机器人」使其正式上线。");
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
        platform,
        botId: resolvedBotId,
        botLabel,
        displayName: guide.displayName,
        agentId,
        sessionId,
        autoSession,
        sessionGranularity,
        groupJoinPolicy,
        retainHistory,
        allChecked,
        liveTransport,
        apiBaseUrl,
        gatewayUrl,
        fieldValues,
      }),
    );
    if (initialChatLabel.trim() !== "") {
      await props.onCreateInitialBinding(
        buildInitialBindingPayload(
          platform,
          resolvedBotId,
          sessionId,
          initialChatLabel,
          initialTopicLabel,
          retainHistory,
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
    platform, setPlatform, qqAuthMode, setQqAuthMode, fieldValues, setFieldValues,
    botLabel, setBotLabel, agentId, setAgentId, autoSession, setAutoSession,
    groupJoinPolicy, setGroupJoinPolicy, sessionGranularity, setSessionGranularity,
    retainHistory, setRetainHistory, liveTransport, setLiveTransport,
    apiBaseUrl, setApiBaseUrl, gatewayUrl, setGatewayUrl,
    initialChatLabel, setInitialChatLabel, initialTopicLabel, setInitialTopicLabel,
    checked, setChecked, testing, diagnostic, setDiagnostic, setProbedBotId,
    guide, resolvedBotId, isQrOnlyStep, canSubmit, handleTestConnection, handleSubmit,
  };
}

/** Sticky bottom action bar keeping connection test and save actions reachable on short viewports. */
function WizardStickyActionBar({
  isQrOnlyStep,
  testing,
  canSubmit,
  busy,
  diagnosticOk,
  onTestConnection,
  onSubmit,
}: {
  isQrOnlyStep: boolean;
  testing: boolean;
  canSubmit: boolean;
  busy: boolean;
  diagnosticOk: boolean;
  onTestConnection: () => void;
  onSubmit: () => void;
}) {
  const hint = isQrOnlyStep
    ? "扫码模式完成后自动上线；切换手工凭证后可测试并保存"
    : diagnosticOk
      ? "✅ 连接测试已通过，可直接保存并启用"
      : "建议先测试连接，确认无误再保存启用";

  return (
    <div
      data-testid="wizard-sticky-action-bar"
      className="sticky bottom-0 z-10 -mx-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface/95 px-3 py-2 backdrop-blur-sm"
    >
      <span className="text-[11px] text-fg-muted">{hint}</span>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={isQrOnlyStep || testing || busy}
          onClick={onTestConnection}
        >
          {testing ? "测试中…" : "先测试连接"}
        </Button>
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={onSubmit}>
          {busy ? "正在保存…" : "保存并启用机器人"}
        </Button>
      </div>
    </div>
  );
}

/** 3-step onboarding wizard guiding users through platform choice, credentials, live probe, and defaults. */
export function WorldSetupWizard(props: WorldSetupWizardProps) {
  const st = useSetupWizardState(props);

  return (
    <div className="space-y-3">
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

      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <CredentialForm
          platform={st.platform}
          guide={st.guide}
          qqAuthMode={st.qqAuthMode}
          onChangeQqAuthMode={(mode) => {
            st.setQqAuthMode(mode);
            st.setDiagnostic(null);
          }}
          botLabel={st.botLabel}
          onChangeBotLabel={st.setBotLabel}
          agentId={st.agentId}
          onChangeAgentId={st.setAgentId}
          agents={props.agents}
          fieldValues={st.fieldValues}
          onChangeFieldValue={(key, nextVal) => {
            st.setFieldValues((prev) => ({ ...prev, [key]: nextVal }));
            if (key === "botToken" || key === "token" || key === "appId") st.setProbedBotId("");
          }}
          liveTransport={st.liveTransport}
          onChangeLiveTransport={st.setLiveTransport}
          apiBaseUrl={st.apiBaseUrl}
          onChangeApiBaseUrl={st.setApiBaseUrl}
          gatewayUrl={st.gatewayUrl}
          onChangeGatewayUrl={st.setGatewayUrl}
          isQrOnlyStep={st.isQrOnlyStep}
          resolvedBotId={st.resolvedBotId}
        />
      </div>

      <ProbeChecklist
        guide={st.guide}
        botLabel={st.botLabel}
        isQrOnlyStep={st.isQrOnlyStep}
        resolvedBotId={st.resolvedBotId}
        diagnostic={st.diagnostic}
        testing={st.testing}
        canSubmit={st.canSubmit}
        busy={props.busy}
        groupJoinPolicy={st.groupJoinPolicy}
        onChangeGroupJoinPolicy={st.setGroupJoinPolicy}
        autoSession={st.autoSession}
        onChangeAutoSession={st.setAutoSession}
        sessionGranularity={st.sessionGranularity}
        onChangeSessionGranularity={st.setSessionGranularity}
        retainHistory={st.retainHistory}
        onChangeRetainHistory={st.setRetainHistory}
        initialChatLabel={st.initialChatLabel}
        onChangeInitialChatLabel={st.setInitialChatLabel}
        initialTopicLabel={st.initialTopicLabel}
        onChangeInitialTopicLabel={st.setInitialTopicLabel}
        onTestConnection={() => void st.handleTestConnection()}
        onSubmit={() => void st.handleSubmit()}
      />

      <WizardStickyActionBar
        isQrOnlyStep={st.isQrOnlyStep}
        testing={st.testing}
        canSubmit={st.canSubmit}
        busy={props.busy}
        diagnosticOk={Boolean(st.diagnostic?.ok)}
        onTestConnection={() => void st.handleTestConnection()}
        onSubmit={() => void st.handleSubmit()}
      />
    </div>
  );
}
