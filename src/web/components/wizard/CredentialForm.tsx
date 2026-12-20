/**
 * Step 2 of `WorldSetupWizard`: Bot label, Agent picker, QQ QR/manual switcher,
 * standalone QR / one-time secure vault onboarding card, dynamic credential fields,
 * and collapsible advanced transport endpoint overrides.
 */
import { useState } from "react";
import {
  Badge,
  Button,
  FieldLabel,
  Input,
  Segmented,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldOneTimeAuthSubmit,
  WorldPlatformSetupGuide,
} from "../../../shared/vocabulary.js";
import { createWorldOneTimeAuth } from "../../api";
import { copyWorldText, friendlyWorldError } from "../../api-meta";
import type { QQAuthMode, WizardPlatform } from "./wizard-guides";

/** Props for `CredentialForm`. */
export interface CredentialFormProps {
  platform: WizardPlatform;
  guide: WorldPlatformSetupGuide;
  qqAuthMode: QQAuthMode;
  onChangeQqAuthMode: (mode: QQAuthMode) => void;
  botLabel: string;
  onChangeBotLabel: (val: string) => void;
  agentId: string;
  onChangeAgentId: (val: string) => void;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  fieldValues: Readonly<Record<string, string>>;
  onChangeFieldValue: (key: string, val: string) => void;
  liveTransport: boolean;
  onChangeLiveTransport: (next: boolean) => void;
  apiBaseUrl: string;
  onChangeApiBaseUrl: (val: string) => void;
  gatewayUrl: string;
  onChangeGatewayUrl: (val: string) => void;
  isQrOnlyStep: boolean;
  resolvedBotId: string;
}

/** One-time secure local vault link & CLI QR scan card for WeChat and QQ QR onboarding. */
function QrOnboardingPanel({
  platform,
  qrCliCommand,
  creatingLink,
  copiedCli,
  oneTimeSubmit,
  onGenerateOneTime,
  onCopyQrCli,
}: {
  platform: WizardPlatform;
  qrCliCommand: string;
  creatingLink: boolean;
  copiedCli: boolean;
  oneTimeSubmit: WorldOneTimeAuthSubmit | null;
  onGenerateOneTime: () => void;
  onCopyQrCli: () => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5 text-xs">
      <div className="leading-relaxed text-fg-subtle">
        {platform === "qq"
          ? "支持通过本机扫码终端或一次性本机安全录入表接入 QQ 机器人；也可以切到上方「🔑 手动填 App ID 与密钥」。"
          : "支持通过本机终端扫码或一次性本机安全录入表接入微信机器人，凭据直写本机保险库，绝不经过第三方。"}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={creatingLink} onClick={onGenerateOneTime}>
          {creatingLink ? "生成中…" : "🔐 生成本机安全录入链接"}
        </Button>
        <Button variant="secondary" size="sm" onClick={onCopyQrCli}>
          {copiedCli ? "已复制扫码命令" : "复制终端扫码命令"}
        </Button>
      </div>
      <pre className="overflow-x-auto rounded-md border border-line/70 bg-surface px-2.5 py-1.5 font-mono text-[11px] text-fg">
        {qrCliCommand}
      </pre>
      {oneTimeSubmit && oneTimeSubmit.platform === platform && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-2 text-[11px]">
          <div className="space-y-0.5">
            <div className="font-medium text-fg">✅ 本机安全链接已就绪（5 分钟单次有效）</div>
            <div className="text-fg-muted">{oneTimeSubmit.securityNotice}</div>
          </div>
          <a
            href={oneTimeSubmit.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center rounded-md bg-accent px-2.5 py-1 font-medium text-white hover:opacity-90"
          >
            打开安全录入表 ↗
          </a>
        </div>
      )}
    </div>
  );
}

/** Dynamic platform credential inputs and collapsible advanced transport overrides. */
function ManualCredentialInputs({
  platform,
  guide,
  fieldValues,
  resolvedBotId,
  liveTransport,
  apiBaseUrl,
  gatewayUrl,
  onChangeFieldValue,
  onChangeLiveTransport,
  onChangeApiBaseUrl,
  onChangeGatewayUrl,
}: Pick<
  CredentialFormProps,
  | "platform"
  | "guide"
  | "fieldValues"
  | "resolvedBotId"
  | "liveTransport"
  | "apiBaseUrl"
  | "gatewayUrl"
  | "onChangeFieldValue"
  | "onChangeLiveTransport"
  | "onChangeApiBaseUrl"
  | "onChangeGatewayUrl"
>) {
  return (
    <>
      {guide.fields.map((field) => (
        <div key={field.key} className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <FieldLabel required={field.required}>{field.label}</FieldLabel>
            {platform === "discord" &&
              field.key === "appId" &&
              !fieldValues.appId?.trim() &&
              resolvedBotId && (
                <Badge tone="success" size="sm">
                  已自动从 Token 提取 ID：{resolvedBotId}
                </Badge>
              )}
          </div>
          <Input
            type={field.secret ? "password" : "text"}
            value={fieldValues[field.key] ?? ""}
            onChange={(e) => onChangeFieldValue(field.key, e.target.value)}
            placeholder={field.placeholder}
          />
          {field.hint && <div className="text-[11px] text-fg-muted">{field.hint}</div>}
        </div>
      ))}

      <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-2 text-xs">
        <summary className="cursor-pointer select-none font-medium text-fg-subtle">
          高级：实时连接与自定义接口地址（选填）
        </summary>
        <div className="mt-2 space-y-2">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-fg">保存后自动建立长连接</div>
              <div className="text-[11px] text-fg-muted">
                开启后保存凭据即自动在线收发消息；关闭则仅作本地演示。
              </div>
            </div>
            <Switch checked={liveTransport} onChange={onChangeLiveTransport} />
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <FieldLabel>自定义 API 地址（选填）</FieldLabel>
              <Input
                aria-label="自定义 API 地址"
                value={apiBaseUrl}
                onChange={(e) => onChangeApiBaseUrl(e.target.value)}
                placeholder="留空使用官方默认接口"
              />
            </div>
            <div className="min-w-0 space-y-1">
              <FieldLabel>自定义网关地址（选填）</FieldLabel>
              <Input
                aria-label="自定义网关地址"
                value={gatewayUrl}
                onChange={(e) => onChangeGatewayUrl(e.target.value)}
                placeholder="留空使用官方默认网关"
              />
            </div>
          </div>
        </div>
      </details>
    </>
  );
}

/** Step 2 credential entry form supporting both QR/one-time vault flows and manual API credentials. */
export function CredentialForm(props: CredentialFormProps) {
  const {
    platform,
    guide,
    qqAuthMode,
    onChangeQqAuthMode,
    botLabel,
    onChangeBotLabel,
    agentId,
    onChangeAgentId,
    agents,
    isQrOnlyStep,
  } = props;
  const [creatingLink, setCreatingLink] = useState(false);
  const [oneTimeSubmit, setOneTimeSubmit] = useState<WorldOneTimeAuthSubmit | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  const qrCliCommand = `penguin world --server auth login ${platform} --qr`;

  const handleGenerateOneTime = async () => {
    setCreatingLink(true);
    try {
      const res = await createWorldOneTimeAuth(platform);
      setOneTimeSubmit(res.submit);
      toastSuccess("已生成 5 分钟有效的本机安全接入链接");
    } catch (err) {
      toastError(friendlyWorldError(err, "生成本机安全链接失败，请改用终端扫码命令。"));
    } finally {
      setCreatingLink(false);
    }
  };

  const handleCopyQrCli = async () => {
    const ok = await copyWorldText(qrCliCommand);
    if (!ok) return;
    setCopiedCli(true);
    if (typeof window !== "undefined") {
      window.setTimeout(() => setCopiedCli(false), 2_000);
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-fg">
          {isQrOnlyStep ? `第 2 步：扫码连接 ${guide.displayName} 机器人` : "第 2 步：填机器人信息并测一测"}
        </div>
        <span className="text-[11px] text-fg-muted">凭据只保存在本机电脑，安全不外泄</span>
      </div>

      {platform === "qq" && (
        <div className="min-w-0 overflow-x-auto">
          <Segmented<QQAuthMode>
            cols={2}
            value={qqAuthMode}
            onChange={onChangeQqAuthMode}
            options={[
              { value: "qr", label: "📱 手机扫码一键接入（推荐）", shortLabel: "📱 手机扫码接入" },
              { value: "manual", label: "🔑 手动填 App ID 与密钥", shortLabel: "🔑 手动填密钥" },
            ]}
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <FieldLabel>给机器人起个好记的名字</FieldLabel>
          <Input
            value={botLabel}
            onChange={(e) => onChangeBotLabel(e.target.value)}
            placeholder={`例如：我的 ${guide.displayName} 助手`}
          />
        </div>

        <div className="space-y-1">
          <FieldLabel required>由哪个 AI 助手（Agent）来回复</FieldLabel>
          {agents.length > 0 ? (
            <select
              value={agentId}
              onChange={(e) => onChangeAgentId(e.target.value)}
              className="h-8 w-full rounded-control border border-line bg-surface px-2.5 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                </option>
              ))}
            </select>
          ) : (
            <Input
              value={agentId}
              onChange={(e) => onChangeAgentId(e.target.value)}
              placeholder="例如：default_agent"
            />
          )}
        </div>
      </div>

      {isQrOnlyStep ? (
        <QrOnboardingPanel
          platform={platform}
          qrCliCommand={qrCliCommand}
          creatingLink={creatingLink}
          copiedCli={copiedCli}
          oneTimeSubmit={oneTimeSubmit}
          onGenerateOneTime={() => void handleGenerateOneTime()}
          onCopyQrCli={() => void handleCopyQrCli()}
        />
      ) : (
        <ManualCredentialInputs
          platform={platform}
          guide={guide}
          fieldValues={props.fieldValues}
          resolvedBotId={props.resolvedBotId}
          liveTransport={props.liveTransport}
          apiBaseUrl={props.apiBaseUrl}
          gatewayUrl={props.gatewayUrl}
          onChangeFieldValue={props.onChangeFieldValue}
          onChangeLiveTransport={props.onChangeLiveTransport}
          onChangeApiBaseUrl={props.onChangeApiBaseUrl}
          onChangeGatewayUrl={props.onChangeGatewayUrl}
        />
      )}
    </div>
  );
}
