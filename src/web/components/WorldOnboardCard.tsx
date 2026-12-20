/**
 * Chat-inline Day 0 Onboarding Card for `world_onboard` tool outputs.
 * Uses `registerToolInlineCard` from `@prismshadow/penguin-web-plugin` so Day 0
 * onboarding cards render inline in chat with ZERO hardcoding in the host Web App.
 */
import { useState } from "react";
import { Badge, Button, Notice } from "@prismshadow/penguin-ui";
import { registerToolInlineCard } from "@prismshadow/penguin-web-plugin";
import type {
  WorldAuthChallenge,
  WorldAuthChallengeKind,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { copyWorldText, WORLD_PLATFORM_META } from "../api-meta";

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

const KIND_LABELS: Readonly<Record<WorldAuthChallengeKind, string>> = {
  qr_scan: "扫码快捷接入",
  credential_input: "安全凭据录入",
  app_key: "GitHub App 密钥接入",
};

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
  if (/^https?:\/\//i.test(url) || url.startsWith("/")) {
    return url;
  }
  return undefined;
}

function inferPlatform(raw: unknown): WorldPlatform | undefined {
  const val = asNonEmptyString(raw)?.toLowerCase();
  if (val && VALID_PLATFORMS.has(val as WorldPlatform)) {
    return val as WorldPlatform;
  }
  return undefined;
}

function inferKind(
  raw: unknown,
  platform: WorldPlatform,
  qrSupported?: boolean,
): WorldAuthChallengeKind {
  const val = asNonEmptyString(raw);
  if (val && VALID_CHALLENGE_KINDS.has(val as WorldAuthChallengeKind)) {
    return val as WorldAuthChallengeKind;
  }
  if (qrSupported || platform === "wechat" || platform === "qq") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

function defaultCliCommand(platform: WorldPlatform): string {
  return `penguin world --server auth set ${platform} --prompt`;
}

/** Parses a raw string or object tool output into a plain record, or returns null. */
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

/** Returns the first non-empty trimmed string across candidate fields. */
function firstString(...values: unknown[]): string | undefined {
  for (const val of values) {
    const str = asNonEmptyString(val);
    if (str) return str;
  }
  return undefined;
}

/** Returns the first sanitized http(s) or root-relative URL across candidate fields. */
function firstSafeUrl(...values: unknown[]): string | undefined {
  for (const val of values) {
    const url = sanitizeSafeUrl(val);
    if (url) return url;
  }
  return undefined;
}

/** Checks whether the payload represents a recognized Day 0 onboarding card or auth challenge. */
function isRecognizedOnboardPayload(
  obj: Record<string, unknown>,
  challenge: Record<string, unknown> | null,
): { recognized: boolean; isDirectChallenge: boolean } {
  const isExplicitCard = obj.worldOnboardCard === true;
  const challengeKind = challenge ? asNonEmptyString(challenge.kind) : undefined;
  const hasValidChallenge =
    challengeKind !== undefined && VALID_CHALLENGE_KINDS.has(challengeKind as WorldAuthChallengeKind);
  const directKind = asNonEmptyString(obj.kind);
  const isDirectChallenge =
    directKind !== undefined &&
    VALID_CHALLENGE_KINDS.has(directKind as WorldAuthChallengeKind) &&
    inferPlatform(obj.platform) !== undefined;
  return {
    recognized: isExplicitCard || hasValidChallenge || isDirectChallenge,
    isDirectChallenge,
  };
}

/** Resolves whether QR onboarding is supported for the card payload and platform. */
function resolveQrSupported(
  source: Record<string, unknown>,
  obj: Record<string, unknown>,
  platform: WorldPlatform,
): boolean {
  if (typeof source.qrSupported === "boolean") return source.qrSupported;
  if (typeof obj.qrSupported === "boolean") return obj.qrSupported;
  return platform === "wechat" || platform === "qq";
}

/** Extracts non-empty onboarding step labels from the primary source or outer payload. */
function extractSteps(source: Record<string, unknown>, obj: Record<string, unknown>): string[] {
  const rawSteps = Array.isArray(source.steps)
    ? source.steps
    : Array.isArray(obj.steps)
      ? obj.steps
      : [];
  return rawSteps
    .map((step) => asNonEmptyString(step))
    .filter((step): step is string => step !== undefined);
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
  const { recognized, isDirectChallenge } = isRecognizedOnboardPayload(obj, challenge);
  if (!recognized) return null;

  const source = challenge ?? (isDirectChallenge ? obj : submit ?? obj);
  const platform =
    inferPlatform(source.platform) ??
    inferPlatform(obj.platform) ??
    inferPlatform(submit?.platform);
  if (!platform) return null;

  const platformLabel =
    firstString(source.platformLabel, obj.platformLabel) ?? WORLD_PLATFORM_META[platform].label;
  const qrSupported = resolveQrSupported(source, obj, platform);
  const kind = inferKind(source.kind ?? obj.kind, platform, qrSupported);
  const oneTimeUrl = firstSafeUrl(source.oneTimeUrl, obj.oneTimeUrl, submit?.url, obj.url);
  const expiresAt = firstString(submit?.expiresAt, obj.expiresAt);
  const qrEndpoint = firstString(source.qrEndpoint, obj.qrEndpoint);
  const steps = extractSteps(source, obj);
  const cliCommand = firstString(source.cliCommand, obj.cliCommand) ?? defaultCliCommand(platform);
  const title = firstString(source.title, obj.title) ?? `接入 ${platformLabel} 机器人`;
  const summary =
    firstString(source.summary, obj.summary) ??
    `按以下安全步骤完成 ${platformLabel} 机器人接入，凭据直接写入本机保险库。`;
  const securityNotice = firstString(
    source.securityNotice,
    submit?.securityNotice,
    obj.securityNotice,
  );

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

export interface WorldOnboardCardProps {
  rawOutput?: unknown;
  card?: ParsedWorldOnboardCard;
  challenge?: WorldAuthChallenge;
}

export function WorldOnboardCard({ rawOutput, card, challenge }: WorldOnboardCardProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  const parsed =
    card ??
    (challenge ? parseWorldOnboardResult(challenge) : undefined) ??
    parseWorldOnboardResult(rawOutput);

  if (!parsed) return null;

  const platformMeta = WORLD_PLATFORM_META[parsed.platform];
  const kindLabel = KIND_LABELS[parsed.kind];
  const qrCliCommand = `penguin world --server auth login ${parsed.platform} --qr`;

  const handleCopyCli = async () => {
    const ok = await copyWorldText(parsed.cliCommand);
    if (ok) {
      setCopiedCmd(true);
      if (typeof window !== "undefined") {
        window.setTimeout(() => setCopiedCmd(false), 2_000);
      }
    }
  };

  return (
    <div
      data-testid="world-onboard-card"
      data-world-platform={parsed.platform}
      className="space-y-3 rounded-xl border border-accent/35 bg-surface p-3.5 text-xs shadow-sm"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={platformMeta?.tone ?? "info"} size="sm">
            {parsed.platformLabel}
          </Badge>
          <Badge tone="neutral" size="sm">
            {kindLabel}
          </Badge>
          {parsed.qrSupported && (
            <Badge tone="success" size="sm">
              支持手机扫码
            </Badge>
          )}
        </div>
        <div className="text-sm font-semibold text-fg">{parsed.title}</div>
        <p className="leading-relaxed text-fg-subtle">{parsed.summary}</p>
      </div>

      {parsed.oneTimeUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={parsed.oneTimeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
          >
            🔐 打开本机安全录入表（5 分钟有效，不进聊天记录）
          </a>
        </div>
      )}

      {parsed.qrSupported && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-2 text-[11px] text-fg-subtle">
          <div className="space-y-0.5">
            <div className="font-medium text-fg">
              📱 可直接在右侧「World 远程控制 → 添加机器人」中完成快捷接入
            </div>
            <div className="text-fg-muted">
              也可在本机终端执行 <code className="font-mono text-fg">{qrCliCommand}</code> 扫码登录。
            </div>
          </div>
          <Badge tone="success" size="sm">
            免手填密钥
          </Badge>
        </div>
      )}

      {parsed.steps.length > 0 && (
        <ol className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/50 p-2.5 text-[11px] leading-relaxed text-fg-subtle">
          {parsed.steps.map((step, idx) => (
            <li key={`${idx}-${step.slice(0, 24)}`} className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[10px] font-semibold text-accent">
                {idx + 1}
              </span>
              <span className="min-w-0 flex-1 text-fg">{step}</span>
            </li>
          ))}
        </ol>
      )}

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
          <span>本机终端安全录入命令（无回显）</span>
          <Button variant="secondary" size="sm" onClick={() => void handleCopyCli()}>
            {copiedCmd ? "已复制" : "复制命令"}
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-lg border border-line/70 bg-surface-subtle/70 px-2.5 py-2 font-mono text-[11px] text-fg">
          {parsed.cliCommand}
        </pre>
      </div>

      <Notice tone="info">
        <div className="space-y-0.5 text-[11px]">
          <div className="font-medium text-fg">🛡️ {WORLD_ONBOARD_SECURITY_REMINDER}</div>
          {parsed.securityNotice &&
            !parsed.securityNotice.includes(WORLD_ONBOARD_SECURITY_REMINDER) && (
              <div className="text-fg-muted">{parsed.securityNotice}</div>
            )}
        </div>
      </Notice>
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
