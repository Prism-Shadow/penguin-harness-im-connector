/**
 * Unified 3-Step Beginner-Friendly Bot Setup Wizard ("添加机器人") — thin orchestrator (<= 230 lines):
 * Composes `PlatformPicker`, `CredentialForm`, and `ProbeChecklist`.
 */
import { useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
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

export interface WorldSetupWizardProps {
  overview?: WorldOverviewResponse;
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCreateInitialBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onDone: () => void;
}

export function WorldSetupWizard({
  overview,
  sessionId,
  agents,
  defaultAgentId,
  busy,
  onCreateAccount,
  onCreateInitialBinding,
  onDone,
}: WorldSetupWizardProps) {
  const [platform, setPlatform] = useState<WizardPlatform>("qq");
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

  const handlePlatformChange = (next: WizardPlatform) => {
    setPlatform(next);
    setDiagnostic(null);
    setProbedBotId("");
  };

  const handleChangeFieldValue = (key: string, nextVal: string) => {
    setFieldValues((prev) => ({ ...prev, [key]: nextVal }));
    if (key === "botToken" || key === "token" || key === "appId") {
      setProbedBotId("");
    }
  };

  const handleTestConnection = async () => {
    const credentials = buildCredentials(platform, fieldValues);
    if (!resolvedBotId && !(platform === "discord" && credentials?.botToken)) {
      toastError("请先填写机器人 ID 或密钥，再点击测试连接。");
      return;
    }
    setTesting(true);
    try {
      const cleanApiBaseUrl = apiBaseUrl.trim();
      const cleanGatewayUrl = gatewayUrl.trim();
      const res = await testWorldAccountConnection({
        platform,
        botId: resolvedBotId,
        botLabel: botLabel.trim() || `${guide.displayName} 机器人`,
        agentId: agentId.trim(),
        ...(credentials ? { credentials, liveProbe: true } : {}),
        ...(cleanApiBaseUrl ? { apiBaseUrl: cleanApiBaseUrl } : {}),
        ...(cleanGatewayUrl ? { gatewayUrl: cleanGatewayUrl } : {}),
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
      if (res.ok) {
        toastSuccess("连接测试通过！请点击「保存并启用机器人」使其正式上线。");
      } else {
        toastError(res.fixHint || res.summary);
      }
    } catch (err) {
      toastError(friendlyWorldError(err, "连接测试失败，请检查填写内容后重试。"));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async () => {
    const cleanBotId = resolvedBotId;
    const cleanLabel =
      botLabel.trim() ||
      (cleanBotId ? `${guide.displayName} 机器人 (${cleanBotId})` : `${guide.displayName} 机器人`);
    const credentials = buildCredentials(platform, fieldValues);
    const cleanApiBaseUrl = apiBaseUrl.trim();
    const cleanGatewayUrl = gatewayUrl.trim();
    const githubInstallationId =
      platform === "github" ? (fieldValues.installationId || "").trim() : "";
    const githubRepos = platform === "github" ? parseRepoList(fieldValues.repos) : [];

    await onCreateAccount({
      platform,
      botId: cleanBotId,
      botLabel: cleanLabel,
      agentId: agentId.trim(),
      autoSession,
      sessionGranularity,
      groupJoinPolicy,
      defaultOn: "mention",
      defaultBack: platform === "qq" ? "reply" : "send",
      retainHistory,
      enabled: true,
      sessionId,
      ...(credentials ? { credentials } : {}),
      config: {
        checklistCompleted: allChecked,
        liveTransport,
        sessionGranularity,
        groupJoinPolicy,
        ...(githubInstallationId ? { installationId: githubInstallationId } : {}),
        ...(githubRepos.length > 0 ? { repos: githubRepos } : {}),
        ...(cleanApiBaseUrl ? { apiBaseUrl: cleanApiBaseUrl } : {}),
        ...(cleanGatewayUrl ? { gatewayUrl: cleanGatewayUrl } : {}),
      },
    });

    if (initialChatLabel.trim() !== "") {
      const chatSlug = initialChatLabel.trim().replace(/\s+/g, "-");
      const topic = initialTopicLabel.trim();
      const scopeKey = topic
        ? `${platform}/${cleanBotId}/group/${chatSlug}/topic/${topic.replace(/\s+/g, "-")}`
        : `${platform}/${cleanBotId}/group/${chatSlug}`;
      await onCreateInitialBinding({
        scopeKey,
        sessionId,
        botId: cleanBotId,
        platform,
        chatKind: "group",
        chatLabel: initialChatLabel.trim(),
        ...(topic ? { topicLabel: topic } : {}),
        on: "mention",
        observe: false,
        back: platform === "qq" ? "reply" : "send",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory,
      });
    }

    setFieldValues({});
    setBotLabel("");
    setApiBaseUrl("");
    setGatewayUrl("");
    setInitialChatLabel("");
    setInitialTopicLabel("");
    setDiagnostic(null);
    onDone();
  };

  return (
    <div className="space-y-3">
      <PlatformPicker
        platform={platform}
        guide={guide}
        checked={checked}
        onSelectPlatform={handlePlatformChange}
        onToggleChecklist={(id, next) => setChecked((prev) => ({ ...prev, [id]: next }))}
      />

      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <CredentialForm
          platform={platform}
          guide={guide}
          qqAuthMode={qqAuthMode}
          onChangeQqAuthMode={(mode) => {
            setQqAuthMode(mode);
            setDiagnostic(null);
          }}
          botLabel={botLabel}
          onChangeBotLabel={setBotLabel}
          agentId={agentId}
          onChangeAgentId={setAgentId}
          agents={agents}
          fieldValues={fieldValues}
          onChangeFieldValue={handleChangeFieldValue}
          liveTransport={liveTransport}
          onChangeLiveTransport={setLiveTransport}
          apiBaseUrl={apiBaseUrl}
          onChangeApiBaseUrl={setApiBaseUrl}
          gatewayUrl={gatewayUrl}
          onChangeGatewayUrl={setGatewayUrl}
          isQrOnlyStep={isQrOnlyStep}
          resolvedBotId={resolvedBotId}
        />
      </div>

      <ProbeChecklist
        guide={guide}
        botLabel={botLabel}
        isQrOnlyStep={isQrOnlyStep}
        resolvedBotId={resolvedBotId}
        diagnostic={diagnostic}
        testing={testing}
        canSubmit={canSubmit}
        busy={busy}
        groupJoinPolicy={groupJoinPolicy}
        onChangeGroupJoinPolicy={setGroupJoinPolicy}
        autoSession={autoSession}
        onChangeAutoSession={setAutoSession}
        sessionGranularity={sessionGranularity}
        onChangeSessionGranularity={setSessionGranularity}
        retainHistory={retainHistory}
        onChangeRetainHistory={setRetainHistory}
        initialChatLabel={initialChatLabel}
        onChangeInitialChatLabel={setInitialChatLabel}
        initialTopicLabel={initialTopicLabel}
        onChangeInitialTopicLabel={setInitialTopicLabel}
        onTestConnection={() => void handleTestConnection()}
        onSubmit={() => void handleSubmit()}
      />
    </div>
  );
}
