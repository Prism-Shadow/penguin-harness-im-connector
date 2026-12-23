/**
 * L1 Isolated Credential & Webhook Secret Vault (`0o600` atomic JSON files).
 *
 * Security invariants:
 * - Credentials (`world-credentials.json`) and webhook secrets (`world-webhook-secrets.json`)
 *   are stored ONLY in `0o600` atomic files + in-memory maps, NEVER in SQLite or logs.
 * - Full secret redaction via `maskSecretValue` and `redactCredentialRecord`.
 * - Strictly L1: depends ONLY on Node built-ins and L0 `../shared/vocabulary.js`.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldAccountCredentialsInput, WorldPlatform } from "../shared/vocabulary.js";

export type WorldVaultCredentials = WorldAccountCredentialsInput;

export const CREDENTIAL_VAULT_FILENAME = "world-credentials.json";
export const WEBHOOK_SECRET_VAULT_FILENAME = "world-webhook-secrets.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function maskSecretValue(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length <= 6) return "***";
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function redactCredentialRecord(
  creds: WorldVaultCredentials | undefined,
): Record<string, unknown> {
  if (!creds) return {};
  return {
    ...(creds.appId ? { appId: creds.appId } : {}),
    ...(creds.appSecret ? { appSecret: maskSecretValue(creds.appSecret) } : {}),
    ...(creds.token ? { token: maskSecretValue(creds.token) } : {}),
    ...(creds.botToken ? { botToken: maskSecretValue(creds.botToken) } : {}),
    ...(creds.installationId ? { installationId: creds.installationId } : {}),
    ...(creds.privateKeyPath ? { privateKeyPath: "[configured]" } : {}),
    ...(creds.privateKeyPem ? { privateKeyPem: "[REDACTED_PEM]" } : {}),
    ...(creds.webhookSecret ? { webhookSecret: maskSecretValue(creds.webhookSecret) } : {}),
    ...(Array.isArray(creds.repos) && creds.repos.length > 0 ? { repos: [...creds.repos] } : {}),
  };
}

export function resolveCredentialVaultPath(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), CREDENTIAL_VAULT_FILENAME);
}

// ---- Isolated Webhook Secret Vault (0o600 file + per-state WeakMap, NEVER SQLite) ----

const webhookSecretsByOwner = new WeakMap<object, Map<string, string>>();

export function resolveWebhookSecretVaultPath(credentialStorePath?: string): string | undefined {
  const trimmed = credentialStorePath?.trim();
  if (!trimmed) return undefined;
  const resolved = path.resolve(trimmed);
  return path.join(path.dirname(resolved), WEBHOOK_SECRET_VAULT_FILENAME);
}

function getOwnerWebhookMap(owner: object): Map<string, string> {
  let map = webhookSecretsByOwner.get(owner);
  if (!map) {
    map = new Map<string, string>();
    webhookSecretsByOwner.set(owner, map);
  }
  return map;
}

/**
 * Persists a GitHub/platform webhook signing secret into the in-memory vault and
 * (when `credentialStorePath` is configured) atomically into the `0o600` sibling vault file.
 * NEVER writes to SQLite and NEVER logs plaintext.
 */
export function saveWebhookSecret(
  owner: object,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    webhookSecret: string;
    credentialStorePath?: string;
  },
): void {
  const secret = input.webhookSecret.trim();
  if (!secret) return;
  const botKey = `${input.platform}:${input.botId}`;
  const stateMap = getOwnerWebhookMap(owner);
  stateMap.set(botKey, secret);
  if (input.accountName?.trim()) {
    stateMap.set(`account:${input.accountName.trim()}`, secret);
  }

  const vaultPath = resolveWebhookSecretVaultPath(input.credentialStorePath);
  if (vaultPath) {
    const diskMap = loadCredentialVaultFile(vaultPath);
    diskMap.set(botKey, { ...(diskMap.get(botKey) ?? {}), webhookSecret: secret });
    if (input.accountName?.trim()) {
      const accKey = `account:${input.accountName.trim()}`;
      diskMap.set(accKey, { ...(diskMap.get(accKey) ?? {}), webhookSecret: secret });
    }
    saveCredentialVaultFile(vaultPath, diskMap);
  }
}

/**
 * Reads a webhook signing secret from the in-memory vault or `0o600` vault file.
 * Returns `undefined` when unconfigured; NEVER logs or returns masked placeholder.
 */
export function getWebhookSecret(
  owner: object,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    credentialStorePath?: string;
  },
): string | undefined {
  const botKey = `${input.platform}:${input.botId}`;
  const accKey = input.accountName?.trim() ? `account:${input.accountName.trim()}` : undefined;
  const stateMap = webhookSecretsByOwner.get(owner);
  const memSecret = (accKey ? stateMap?.get(accKey) : undefined) ?? stateMap?.get(botKey);
  if (memSecret) return memSecret;

  const vaultPath = resolveWebhookSecretVaultPath(input.credentialStorePath);
  if (vaultPath) {
    const diskMap = loadCredentialVaultFile(vaultPath);
    const diskSecret =
      (accKey ? diskMap.get(accKey)?.webhookSecret : undefined) ??
      diskMap.get(botKey)?.webhookSecret;
    if (typeof diskSecret === "string" && diskSecret.trim() !== "") {
      const trimmed = diskSecret.trim();
      const targetMap = getOwnerWebhookMap(owner);
      targetMap.set(botKey, trimmed);
      if (accKey) targetMap.set(accKey, trimmed);
      return trimmed;
    }
  }
  return undefined;
}

export function hasWebhookSecret(
  owner: object,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    credentialStorePath?: string;
  },
): boolean {
  return Boolean(getWebhookSecret(owner, input));
}

export function loadCredentialVaultFile(filePath: string): Map<string, WorldVaultCredentials> {
  const out = new Map<string, WorldVaultCredentials>();
  if (!filePath || !fs.existsSync(filePath)) return out;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return out;
    const entries = isRecord(parsed.credentials) ? parsed.credentials : parsed;
    for (const [k, v] of Object.entries(entries)) {
      if (isRecord(v)) {
        out.set(k, { ...(v as WorldVaultCredentials) });
      }
    }
  } catch {
    // Corrupted or unreadable vault returns empty map; never throws raw file contents.
  }
  return out;
}

export function saveCredentialVaultFile(
  filePath: string,
  credentials: ReadonlyMap<string, WorldVaultCredentials>,
): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const payload: Record<string, WorldVaultCredentials> = {};
  for (const [k, v] of credentials.entries()) {
    payload[k] = v;
  }
  const serialized = JSON.stringify({ version: 1, credentials: payload }, null, 2);
  const tmpPath = `${resolved}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows chmod is best-effort.
  }
  fs.renameSync(tmpPath, resolved);
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Windows chmod is best-effort.
  }
}

export function mergeLegacyCredentials(
  vault: ReadonlyMap<string, WorldVaultCredentials>,
  legacy?: ReadonlyMap<string, WorldVaultCredentials>,
): Map<string, WorldVaultCredentials> {
  const merged = new Map<string, WorldVaultCredentials>();
  if (legacy) {
    for (const [k, v] of legacy.entries()) {
      merged.set(k, { ...v });
    }
  }
  for (const [k, v] of vault.entries()) {
    const prev = merged.get(k);
    merged.set(k, prev ? { ...prev, ...v } : { ...v });
  }
  return merged;
}
