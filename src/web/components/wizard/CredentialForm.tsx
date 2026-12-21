/**
 * Step 2 of `WorldSetupWizard`: Bot name, Agent selector, QQ auth mode switcher,
 * QR / one-time local vault onboarding, `Field` + `PasswordInput` credentials,
 * and collapsible transport endpoint overrides.
 */
import { useState } from "react";
import {
  Button,
  CopyButton,
  Dot,
  Field,
  Input,
  ListRow,
  PasswordInput,
  PrefRow,
  RuledSection,
  Segmented,
  SettingsGroup,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldOneTimeAuthSubmit,
  WorldPlatformSetupGuide,
} from "../../../shared/vocabulary.js";
import { createWorldOneTimeAuth } from "../../api";
import { friendlyWorldError } from "../../api-meta";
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

/** One-time local vault link & CLI QR scan controls for WeChat and QQ QR onboarding. */
function QrOnboardingSection({
  platform,
  qrCliCommand,
  creatingLink,
  oneTimeSubmit,
  onGenerateOneTime,
}: {
  platform: WizardPlatform;
  qrCliCommand: string;
  creatingLink: boolean;
  oneTimeSubmit: WorldOneTimeAuthSubmit | null;
  onGenerateOneTime: () => void;
}) {
  return (
    <div className="space-y-3 border-t border-line-muted pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={creatingLink} onClick={onGenerateOneTime}>
          {creatingLink ? "生成中…" : "生成本机安全链接"}
        </Button>
      </div>

      <ListRow
        title={<code className="font-mono text-xs">{qrCliCommand}</code>}
        meta="终端扫码"
        trailing={<CopyButton text={qrCliCommand} label="复制终端扫码命令" size="sm" />}
      />

      {oneTimeSubmit && oneTimeSubmit.platform === platform && (
        <ListRow
          leading={<Dot tone="success" size="xs" />}
          title="本机安全链接已就绪"
          meta="5 分钟单次有效"
          trailing={
            <a
              href={oneTimeSubmit.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-medium text-accent hover:underline"
            >
              打开录入表 ↗
            </a>
          }
        />
      )}
    </div>
  );
}

/** Dynamic platform credential fields (`Input` / `PasswordInput`) and collapsible transport settings. */
function ManualCredentialFields({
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
    <div className="space-y-3">
      {guide.fields.map((field) => {
        const autoIdHint =
          platform === "discord" &&
          field.key === "appId" &&
          !fieldValues.appId?.trim() &&
          resolvedBotId
            ? `已自动从 Token 提取 ID：${resolvedBotId}`
            : undefined;

        if (field.secret) {
          return (
            <PasswordInput
              key={field.key}
              label={field.label}
              required={field.required}
              info={field.hint}
              infoLabel={field.label}
              value={fieldValues[field.key] ?? ""}
              onChange={(e) => onChangeFieldValue(field.key, e.target.value)}
              placeholder={field.placeholder}
            />
          );
        }

        return (
          <Input
            key={field.key}
            label={field.label}
            required={field.required}
            hint={autoIdHint}
            info={field.hint}
            infoLabel={field.label}
            value={fieldValues[field.key] ?? ""}
            onChange={(e) => onChangeFieldValue(field.key, e.target.value)}
            placeholder={field.placeholder}
          />
        );
      })}

      <details className="border-t border-line-muted pt-3 text-xs">
        <summary className="cursor-pointer select-none font-medium text-fg-muted hover:text-fg">
          高级：连接与自定义接口地址
        </summary>
        <div className="mt-3 space-y-3">
          <SettingsGroup>
            <PrefRow
              label="保存后自动长连接"
              info="开启后保存凭据即自动上线收发消息；关闭则仅保存本地配置。"
            >
              <Switch
                aria-label="保存后自动长连接"
                checked={liveTransport}
                onChange={onChangeLiveTransport}
              />
            </PrefRow>
          </SettingsGroup>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label="自定义 API 地址"
              aria-label="自定义 API 地址"
              value={apiBaseUrl}
              onChange={(e) => onChangeApiBaseUrl(e.target.value)}
              placeholder="默认官方地址"
            />
            <Input
              label="自定义网关地址"
              aria-label="自定义网关地址"
              value={gatewayUrl}
              onChange={(e) => onChangeGatewayUrl(e.target.value)}
              placeholder="默认官方网关"
            />
          </div>
        </div>
      </details>
    </div>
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

  const qrCliCommand = `penguin world --server auth login ${platform} --qr`;

  const handleGenerateOneTime = async () => {
    setCreatingLink(true);
    try {
      const res = await createWorldOneTimeAuth(platform);
      setOneTimeSubmit(res.submit);
      toastSuccess("已生成 5 分钟有效的本机安全链接");
    } catch (err) {
      toastError(friendlyWorldError(err, "生成本机安全链接失败，请改用终端扫码命令。"));
    } finally {
      setCreatingLink(false);
    }
  };

  return (
    <RuledSection
      title={isQrOnlyStep ? `扫码连接 ${guide.displayName}` : `${guide.displayName} 凭据`}
      level={3}
      info="凭据仅保存在本机保险库，不进入聊天上下文，也不经过第三方服务。"
    >
      <div className="space-y-4">
        {platform === "qq" && (
          <Segmented<QQAuthMode>
            cols={2}
            value={qqAuthMode}
            onChange={onChangeQqAuthMode}
            options={[
              { value: "qr", label: "手机扫码" },
              { value: "manual", label: "手动填密钥" },
            ]}
          />
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            label="显示名称"
            value={botLabel}
            onChange={(e) => onChangeBotLabel(e.target.value)}
            placeholder={`例如：${guide.displayName} 助手`}
          />

          <Field label="负责回复的智能体" required>
            {agents.length > 0 ? (
              <select
                value={agentId}
                onChange={(e) => onChangeAgentId(e.target.value)}
                className="h-7 w-full rounded-md border border-line-emphasis bg-control px-2 text-xs text-fg focus:border-fg-muted focus:outline-none"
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
                placeholder="default_agent"
              />
            )}
          </Field>
        </div>

        {isQrOnlyStep ? (
          <QrOnboardingSection
            platform={platform}
            qrCliCommand={qrCliCommand}
            creatingLink={creatingLink}
            oneTimeSubmit={oneTimeSubmit}
            onGenerateOneTime={() => void handleGenerateOneTime()}
          />
        ) : (
          <ManualCredentialFields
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
    </RuledSection>
  );
}
