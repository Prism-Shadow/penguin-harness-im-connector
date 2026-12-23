/**
 * Chat-inline Day 0 Onboarding Card for `world_onboard` tool outputs.
 * Renders a clean in-place credential form or QR scan directly inside chat,
 * posting credentials straight to the local vault one-time endpoint.
 */
import { useState } from "react";
import {
  Button,
  CopyButton,
  Dot,
  Field,
  Input,
  Notice,
  PasswordInput,
  RuledSection,
} from "@prismshadow/penguin-ui";
import { registerToolInlineCard } from "@prismshadow/penguin-web-plugin";
import type {
  WorldAuthChallenge,
  WorldAuthChallengeKind,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { WORLD_PLATFORM_META } from "../api-meta";

const VALID_CHALLENGE_KINDS = new Set<WorldAuthChallengeKind>([
  "qr_scan",
  "credential_input",
  "app_key",
]);

const VALID_PLATFORMS = new Set<WorldPlatform>([
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
]);

export const WORLD_ONBOARD_SECURITY_REMINDER =
  "密钥直写本机保险库，绝不进入聊天记录和大模型上下文";

export interface ParsedWorldOnboardCard {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  title: string;
  summary: string;
  steps: string[];
  cliCommand: string;
  oneTimeUrl?: string;
  expiresAt?: string;
  qrSupported: boolean;
  qrEndpoint?: string;
  securityNotice?: string;
}

interface OnboardFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  required: boolean;
  secret?: boolean;
}

const PLATFORM_FORM_FIELDS: Readonly<Record<WorldPlatform, readonly OnboardFieldSpec[]>> = {
  telegram: [{ key: "botToken", label: "Bot Token", placeholder: "123456:ABC-DEF...", required: true, secret: true }],
  discord: [{ key: "botToken", label: "Bot Token", placeholder: "粘贴 Discord Bot Token", required: true, secret: true }],
  feishu: [
    { key: "appId", label: "App ID", placeholder: "cli_xxxxxxxx", required: true },
    { key: "appSecret", label: "App Secret", placeholder: "粘贴飞书 App Secret", required: true, secret: true },
  ],
  qq: [
    { key: "appId", label: "App ID", placeholder: "QQ 开放平台 App ID", required: true },
    { key: "appSecret", label: "Client Secret", placeholder: "粘贴 QQ Client Secret", required: true, secret: true },
  ],
  github: [
    { key: "appId", label: "App ID", placeholder: "GitHub App ID", required: true },
    { key: "installationId", label: "Installation ID", placeholder: "安装 ID（数字）", required: true },
    { key: "privateKeyPath", label: "私钥路径 (.pem)", placeholder: "/path/to/app.private-key.pem", required: true },
    { key: "repos", label: "仓库 (owner/repo)", placeholder: "owner/repo（多个用逗号分隔）", required: false },
  ],
  wechat: [{ key: "token", label: "凭证 Token", placeholder: "粘贴访问 Token", required: true, secret: true }],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function sanitizeSafeUrl(raw: unknown): string | undefined {
  const url = asNonEmptyString(raw);
  if (!url) return undefined;
  return /^https?:\/\//i.test(url) || url.startsWith("/") ? url : undefined;
}

function inferPlatform(raw: unknown): WorldPlatform | undefined {
  const val = asNonEmptyString(raw)?.toLowerCase();
  return val && VALID_PLATFORMS.has(val as WorldPlatform) ? (val as WorldPlatform) : undefined;
}

function inferKind(raw: unknown, platform: WorldPlatform, qrSupported?: boolean): WorldAuthChallengeKind {
  const val = asNonEmptyString(raw);
  if (val && VALID_CHALLENGE_KINDS.has(val as WorldAuthChallengeKind)) {
    return val as WorldAuthChallengeKind;
  }
  if (qrSupported || platform === "wechat") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

function parseRawObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return asRecord(raw);
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const val of values) {
    const str = asNonEmptyString(val);
    if (str) return str;
  }
  return undefined;
}

function firstSafeUrl(...values: unknown[]): string | undefined {
  for (const val of values) {
    const url = sanitizeSafeUrl(val);
    if (url) return url;
  }
  return undefined;
}

function extractOneTimeSubmitPath(oneTimeUrl: string): string {
  try {
    const parsedUrl = new URL(oneTimeUrl);
    return `${parsedUrl.pathname}${parsedUrl.search}`;
  } catch {
    return oneTimeUrl.startsWith("/") ? oneTimeUrl : `/api/world/auth/onetime/${oneTimeUrl}`;
  }
}

/**
 * Parses a raw `world_onboard` tool output (JSON string or structured object)
 * into a normalized `ParsedWorldOnboardCard`, or returns `null` for non-card outputs.
 */
export function parseWorldOnboardResult(raw: unknown): ParsedWorldOnboardCard | null {
  const obj = parseRawObject(raw);
  if (!obj) return null;

  const challenge = asRecord(obj.challenge);
  const submit = asRecord(obj.submit);
  const challengeKind = challenge ? asNonEmptyString(challenge.kind) : undefined;
  const directKind = asNonEmptyString(obj.kind);
  const isDirectChallenge =
    directKind !== undefined &&
    VALID_CHALLENGE_KINDS.has(directKind as WorldAuthChallengeKind) &&
    inferPlatform(obj.platform) !== undefined;
  const recognized =
    obj.worldOnboardCard === true ||
    (challengeKind !== undefined && VALID_CHALLENGE_KINDS.has(challengeKind as WorldAuthChallengeKind)) ||
    isDirectChallenge;
  if (!recognized) return null;

  const source = challenge ?? (isDirectChallenge ? obj : (submit ?? obj));
  const platform =
    inferPlatform(source.platform) ?? inferPlatform(obj.platform) ?? inferPlatform(submit?.platform);
  if (!platform) return null;

  const platformLabel =
    firstString(source.platformLabel, obj.platformLabel) ?? WORLD_PLATFORM_META[platform].label;
  const qrSupported =
    typeof source.qrSupported === "boolean"
      ? source.qrSupported
      : typeof obj.qrSupported === "boolean"
        ? obj.qrSupported
        : platform === "wechat";
  const kind = inferKind(source.kind ?? obj.kind, platform, qrSupported);
  const oneTimeUrl = firstSafeUrl(source.oneTimeUrl, obj.oneTimeUrl, submit?.url, obj.url);
  const expiresAt = firstString(submit?.expiresAt, obj.expiresAt);
  const qrEndpoint = firstSafeUrl(source.qrEndpoint, obj.qrEndpoint);
  const rawSteps = Array.isArray(source.steps) ? source.steps : Array.isArray(obj.steps) ? obj.steps : [];
  const steps = rawSteps.map((s) => asNonEmptyString(s)).filter((s): s is string => s !== undefined);
  const cliCommand =
    firstString(source.cliCommand, obj.cliCommand) ?? `penguin world --server auth set ${platform} --prompt`;
  const title = firstString(source.title, obj.title) ?? `接入 ${platformLabel} 机器人`;
  const summary = firstString(source.summary, obj.summary) ?? "";
  const securityNotice = firstString(source.securityNotice, submit?.securityNotice, obj.securityNotice);

  return {
    platform,
    platformLabel,
    kind,
    title,
    summary,
    steps,
    cliCommand,
    ...(oneTimeUrl ? { oneTimeUrl } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    qrSupported,
    ...(qrEndpoint ? { qrEndpoint } : {}),
    ...(securityNotice ? { securityNotice } : {}),
  };
}

function buildOneTimeSubmitBody(
  platform: WorldPlatform,
  values: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const get = (k: string) => (values[k] ?? "").trim();
  if (platform === "telegram" || platform === "discord") {
    const botToken = get("botToken");
    return { botToken, token: botToken };
  }
  if (platform === "feishu" || platform === "qq") {
    return { appId: get("appId"), appSecret: get("appSecret") };
  }
  if (platform === "github") {
    const repos = get("repos")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      appId: get("appId"),
      installationId: get("installationId"),
      privateKeyPath: get("privateKeyPath"),
      ...(repos.length > 0 ? { repos } : {}),
    };
  }
  return { token: get("token") };
}

function InPlaceCredentialForm({
  platform,
  oneTimeUrl,
  onSuccess,
}: {
  platform: WorldPlatform;
  oneTimeUrl: string;
  onSuccess: () => void;
}) {
  const fields = PLATFORM_FORM_FIELDS[platform];
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = fields.every((f) => !f.required || (values[f.key] ?? "").trim() !== "");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const submitPath = extractOneTimeSubmitPath(oneTimeUrl);
      const res = await fetch(submitPath, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(buildOneTimeSubmitBody(platform, values)),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(data?.error?.message ?? `提交失败（HTTP ${res.status}）`);
        return;
      }
      setValues({});
      onSuccess();
    } catch {
      setError("无法连接本机保险库接口，请改用下方终端命令。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2.5" autoComplete="off">
      {fields.map((field) => {
        const val = values[field.key] ?? "";
        if (field.secret) {
          return (
            <PasswordInput
              key={field.key}
              size="sm"
              label={field.label}
              required={field.required}
              placeholder={field.placeholder}
              value={val}
              disabled={submitting}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
            />
          );
        }
        return (
          <Field key={field.key} label={field.label} required={field.required}>
            <Input
              size="sm"
              placeholder={field.placeholder}
              value={val}
              disabled={submitting}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
            />
          </Field>
        );
      })}

      {error && <Notice tone="danger">{error}</Notice>}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <a
          href={oneTimeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-fg-muted underline-offset-2 hover:text-fg hover:underline"
        >
          在独立页打开
        </a>
        <Button type="submit" variant="primary" size="sm" disabled={!canSubmit || submitting}>
          {submitting ? "写入中…" : "写入本机保险库并连接"}
        </Button>
      </div>
    </form>
  );
}

export interface WorldOnboardCardProps {
  rawOutput?: unknown;
  card?: ParsedWorldOnboardCard;
  challenge?: WorldAuthChallenge;
}

export function WorldOnboardCard({ rawOutput, card, challenge }: WorldOnboardCardProps) {
  const [submitted, setSubmitted] = useState(false);

  const parsed =
    card ??
    (challenge ? parseWorldOnboardResult(challenge) : undefined) ??
    parseWorldOnboardResult(rawOutput);

  if (!parsed) return null;

  const qrCliCommand = `penguin world --server auth login ${parsed.platform} --qr`;
  const showInPlaceForm = Boolean(parsed.oneTimeUrl) && parsed.kind !== "qr_scan";

  return (
    <div
      data-testid="world-onboard-card"
      data-world-platform={parsed.platform}
      className="space-y-3 text-xs"
    >
      <RuledSection
        level={3}
        title={parsed.title}
        info={WORLD_ONBOARD_SECURITY_REMINDER}
        actions={
          <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
            <Dot tone={submitted ? "success" : "info"} />
            {parsed.platformLabel}
          </span>
        }
      >
        <div className="space-y-3">
          {submitted ? (
            <div className="flex items-center gap-2 text-xs font-medium text-fg">
              <Dot tone="success" />
              <span>已写入本机保险库并启动连接</span>
            </div>
          ) : (
            <>
              {showInPlaceForm && parsed.oneTimeUrl && (
                <InPlaceCredentialForm
                  platform={parsed.platform}
                  oneTimeUrl={parsed.oneTimeUrl}
                  onSuccess={() => setSubmitted(true)}
                />
              )}

              {parsed.qrSupported && (
                <div className="space-y-2">
                  {parsed.qrEndpoint && (
                    <img
                      src={parsed.qrEndpoint}
                      alt={`${parsed.platformLabel} 登录二维码`}
                      className="h-40 w-40 rounded-md bg-white p-1.5"
                    />
                  )}
                  <div className="flex items-center justify-between gap-2 text-xs text-fg-muted">
                    <code className="truncate font-mono text-fg">{qrCliCommand}</code>
                    <CopyButton text={qrCliCommand} label="复制扫码命令" size="sm" />
                  </div>
                </div>
              )}
            </>
          )}

          {parsed.steps.length > 0 && !submitted && (
            <ol className="list-inside list-decimal space-y-1 text-xs text-fg-muted">
              {parsed.steps.map((step, idx) => (
                <li key={`${idx}-${step.slice(0, 24)}`}>{step}</li>
              ))}
            </ol>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-line-muted pt-2 text-xs text-fg-muted">
            <code className="min-w-0 flex-1 truncate font-mono text-fg">{parsed.cliCommand}</code>
            <CopyButton text={parsed.cliCommand} label="复制终端命令" size="sm" />
          </div>
        </div>
      </RuledSection>
    </div>
  );
}

/**
 * Registers `WorldOnboardCard` as the chat-inline renderer for `world_onboard` tool calls.
 * Safe to call multiple times; returns the unregister callback.
 */
export function registerWorldOnboardInlineCard(): () => void {
  return registerToolInlineCard("world_onboard", ({ output }) => {
    const parsed = parseWorldOnboardResult(output);
    return parsed ? <WorldOnboardCard card={parsed} /> : null;
  });
}
