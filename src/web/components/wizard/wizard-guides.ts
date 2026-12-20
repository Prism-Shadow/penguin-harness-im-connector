/**
 * Platform setup guide resolution and credential / bot-ID extraction helpers
 * for `WorldSetupWizard`. Re-exports `FALLBACK_GUIDES` from `wizard-guide-catalog.ts`.
 */
import type {
  WorldAccountCredentialsInput,
  WorldOverviewResponse,
  WorldPlatform,
  WorldPlatformSetupGuide,
} from "../../../shared/vocabulary.js";
import { FALLBACK_GUIDES } from "./wizard-guide-catalog";

export { FALLBACK_GUIDES };

/** Supported platform identifier in the setup wizard. */
export type WizardPlatform = WorldPlatform;

/** Authentication flow mode for QQ bot onboarding. */
export type QQAuthMode = "qr" | "manual";

/**
 * Merges a server-provided platform setup guide over the built-in fallback catalog,
 * keeping non-empty array sections from the server while falling back when omitted.
 */
export function resolveWizardGuide(
  platform: WizardPlatform,
  overview?: WorldOverviewResponse,
): WorldPlatformSetupGuide {
  const serverGuide = overview?.setupGuides?.[platform];
  const fallbackGuide = FALLBACK_GUIDES[platform];
  return {
    ...fallbackGuide,
    ...(serverGuide ?? {}),
    fields:
      serverGuide?.fields && serverGuide.fields.length > 0
        ? serverGuide.fields
        : fallbackGuide.fields,
    checklist:
      serverGuide?.checklist && serverGuide.checklist.length > 0
        ? serverGuide.checklist
        : fallbackGuide.checklist,
    troubleshooting:
      serverGuide?.troubleshooting && serverGuide.troubleshooting.length > 0
        ? serverGuide.troubleshooting
        : fallbackGuide.troubleshooting,
    quickstartSteps:
      serverGuide?.quickstartSteps && serverGuide.quickstartSteps.length > 0
        ? serverGuide.quickstartSteps
        : fallbackGuide.quickstartSteps,
    capabilitiesSummary:
      serverGuide?.capabilitiesSummary && serverGuide.capabilitiesSummary.length > 0
        ? serverGuide.capabilitiesSummary
        : fallbackGuide.capabilitiesSummary,
  };
}

/** Splits a comma-, semicolon-, or whitespace-delimited list of `owner/repo` slugs. */
export function parseRepoList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Extracts the numeric Discord snowflake Bot ID from the Base64-encoded first segment of a Bot Token. */
export function decodeDiscordBotIdFromToken(rawToken: string): string {
  const trimmed = rawToken.trim().replace(/^Bot\s+/i, "");
  const firstDot = trimmed.indexOf(".");
  if (firstDot <= 0) return "";
  const seg = trimmed.slice(0, firstDot).replace(/-/g, "+").replace(/_/g, "/");
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const decoded =
      typeof atob === "function"
        ? atob(padded)
        : typeof Buffer !== "undefined"
          ? Buffer.from(padded, "base64").toString("utf8")
          : "";
    const clean = decoded.trim();
    return /^\d{15,22}$/.test(clean) ? clean : "";
  } catch {
    return "";
  }
}

/**
 * Resolves the canonical bot identifier from form fields, token prefixes
 * (Telegram numeric prefix or Discord snowflake Base64 segment), or a live probe result.
 */
export function extractBotId(
  platform: WizardPlatform,
  values: Record<string, string>,
  probedBotId = "",
): string {
  if (platform === "github") {
    return (values.appId || values.botId || "").trim();
  }
  const explicit = (values.botId || values.appId || "").trim();
  if (explicit) return explicit;
  if (platform === "telegram") {
    const tok = (values.botToken || values.token || "").trim();
    const colon = tok.indexOf(":");
    if (colon > 0) return tok.slice(0, colon).trim();
  }
  if (platform === "discord") {
    const fromToken = decodeDiscordBotIdFromToken(values.botToken || values.token || "");
    if (fromToken) return fromToken;
    if (probedBotId.trim()) return probedBotId.trim();
  }
  return "";
}

/** Extracts the trailing numeric ID from a probe identity label such as `"@my_bot (123456)"`. */
export function extractIdFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const m = /\((\d{6,22})\)\s*$/.exec(identityLabel.trim());
  return m?.[1] ?? "";
}

/** Extracts a human-friendly display name from a probe identity label, ignoring generic placeholders. */
export function extractDisplayNameFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const clean = identityLabel.replace(/\s*\(\d{6,22}\)\s*$/, "").trim();
  if (!clean || /^Discord Bot$/i.test(clean)) return "";
  return clean;
}

/** Builds a normalized `WorldAccountCredentialsInput` payload from raw wizard field inputs. */
export function buildCredentials(
  platform: WizardPlatform,
  values: Record<string, string>,
): WorldAccountCredentialsInput | undefined {
  const creds: WorldAccountCredentialsInput = {};
  const appId = (values.appId || "").trim();
  const appSecret = (values.appSecret || "").trim();
  const botToken = (values.botToken || values.token || "").trim();
  if (appId) creds.appId = appId;
  if (appSecret) creds.appSecret = appSecret;
  if (botToken) {
    if (platform === "telegram" || platform === "discord") {
      creds.botToken = botToken;
      creds.token = botToken;
    } else {
      creds.token = botToken;
    }
  }
  if (platform === "github") {
    const installationId = (values.installationId || "").trim();
    const privateKeyPath = (values.privateKeyPath || "").trim();
    const privateKeyPem = (values.privateKeyPem || "").trim();
    const repos = parseRepoList(values.repos);
    if (installationId) creds.installationId = installationId;
    if (privateKeyPath) creds.privateKeyPath = privateKeyPath;
    if (privateKeyPem) creds.privateKeyPem = privateKeyPem;
    if (repos.length > 0) creds.repos = repos;
  }
  return Object.keys(creds).length > 0 ? creds : undefined;
}
