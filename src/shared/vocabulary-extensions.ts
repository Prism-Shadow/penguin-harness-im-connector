/**
 * Shared vocabulary for World Extension Runtime (AstrBot-inspired 6-stage lifecycle,
 * unified CommandRegistry, persistent ExtensionHost worker, isolated KV & revisions).
 *
 * Strict L0 module: imports only `./vocabulary-core.js`.
 */

import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldOutboundButton,
  WorldPlatform,
} from "./vocabulary-core.js";
import type { WorldSenderTrustTier } from "./vocabulary-governance.js";

export type WorldEventKind = "message" | "notice" | "reaction" | "interaction" | "schedule";

export type WorldEventSubType =
  | "text"
  | "member_join"
  | "member_leave"
  | "message_recall"
  | "message_edit"
  | "reaction_add"
  | "reaction_remove"
  | "cron"
  | "interval"
  | "button"
  | "slash";

/** Normalized event envelope passed through World's 6-stage extension lifecycle. */
export interface WorldEvent {
  kind: WorldEventKind;
  subType?: WorldEventSubType;
  eventId: string;
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  chatLabel?: string;
  topicLabel?: string;
  threadId?: string;
  senderId?: string;
  senderLabel?: string;
  senderTrustTier: WorldSenderTrustTier;
  mentioned?: boolean;
  text?: string;
  attachments?: readonly WorldHistoryAttachment[];
  reactionEmoji?: string;
  targetMessageId?: string;
  timestamp: string;
  scheduleId?: string;
  rawMeta?: Record<string, unknown>;
}

export type WorldExtensionHookName =
  | "onEvent"
  | "onCommand"
  | "onBeforeAgent"
  | "onBeforeSend"
  | "onAfterSend"
  | "onSchedule";

export type WorldCommandPermission = "anyone" | "trusted_owner" | "private_only";

export interface WorldExtensionCommandSpec {
  name: string;
  aliases?: string[];
  usage?: string;
  description: string;
  permission?: WorldCommandPermission;
}

export interface WorldExtensionScheduleSpec {
  id: string;
  intervalMs?: number;
  cron?: string;
  timezone?: string;
  catchUpWindowMs?: number;
  description?: string;
}

export type WorldExtensionScopePolicyMode = "all" | "only" | "except";

export interface WorldExtensionScopePolicy {
  mode: WorldExtensionScopePolicyMode;
  scopes: string[];
}

export type WorldExtensionPackageKind = "single_file" | "directory";

export interface WorldExtensionConfigField {
  key: string;
  label: string;
  type: "string" | "number" | "boolean" | "select" | "string_list";
  description?: string;
  default?: unknown;
  options?: string[];
  min?: number;
  max?: number;
}

const VALID_CONFIG_FIELD_TYPES = new Set<WorldExtensionConfigField["type"]>([
  "string",
  "number",
  "boolean",
  "select",
  "string_list",
]);

function normalizeSingleConfigField(
  key: string,
  raw: Record<string, unknown>,
): WorldExtensionConfigField {
  const rawOptions = Array.isArray(raw.options)
    ? raw.options
    : Array.isArray(raw.enum)
      ? raw.enum
      : undefined;
  const options = rawOptions
    ? rawOptions.filter((v) => v !== null && v !== undefined).map((v) => String(v))
    : undefined;
  const rawType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  let type: WorldExtensionConfigField["type"] = "string";
  if (options && options.length > 0) {
    type = "select";
  } else if (VALID_CONFIG_FIELD_TYPES.has(rawType as WorldExtensionConfigField["type"])) {
    type = rawType as WorldExtensionConfigField["type"];
  } else if (rawType === "integer") {
    type = "number";
  } else if (rawType === "array") {
    type = "string_list";
  }
  const label =
    typeof raw.label === "string" && raw.label.trim()
      ? raw.label.trim()
      : typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim()
        : key;
  const description =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : undefined;
  const rawMin = typeof raw.min === "number" ? raw.min : raw.minimum;
  const rawMax = typeof raw.max === "number" ? raw.max : raw.maximum;
  return {
    key,
    label,
    type,
    ...(description ? { description } : {}),
    ...(raw.default !== undefined ? { default: raw.default } : {}),
    ...(options && options.length > 0 ? { options } : {}),
    ...(typeof rawMin === "number" && Number.isFinite(rawMin) ? { min: rawMin } : {}),
    ...(typeof rawMax === "number" && Number.isFinite(rawMax) ? { max: rawMax } : {}),
  };
}

/**
 * Normalizes `manifest.configSchema` from either World's native `WorldExtensionConfigField[]`
 * array OR standard JSON Schema `{ type: "object", properties: { ... } }` into a uniform field list.
 */
export function normalizeWorldExtensionConfigSchema(
  raw: unknown,
): WorldExtensionConfigField[] | undefined {
  if (Array.isArray(raw)) {
    const out: WorldExtensionConfigField[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.key !== "string" || !obj.key.trim()) continue;
      out.push(normalizeSingleConfigField(obj.key.trim(), obj));
    }
    return out.length > 0 ? out : undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const props = (raw as Record<string, unknown>).properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  const out: WorldExtensionConfigField[] = [];
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || !v || typeof v !== "object" || Array.isArray(v)) continue;
    out.push(normalizeSingleConfigField(key, v as Record<string, unknown>));
  }
  return out.length > 0 ? out : undefined;
}

export interface WorldExtensionPackageFileInfo {
  relPath: string;
  size: number;
  editable: boolean;
  updatedAt: string;
}

export interface WorldExtensionDataFileInfo {
  relPath: string;
  size: number;
  mimeType: string;
  url: string;
  updatedAt: string;
}

export interface WorldExtensionSessionRunResult {
  ok: boolean;
  text: string;
  data?: unknown;
  sessionId?: string;
  error?: string;
  durationMs?: number;
}

export interface WorldExtensionAttachmentDownloadResult {
  ok: boolean;
  localPath?: string;
  mimeType?: string;
  size?: number;
  fileName?: string;
  error?: string;
  dryRun?: boolean;
}

export interface WorldExtensionReplyFile {
  path?: string;
  dataFile?: string;
  name?: string;
  mimeType?: string;
  caption?: string;
}

export interface WorldExtensionReplyButton {
  id: string;
  label: string;
  description?: string;
}

export interface WorldExtensionManifest {
  name: string;
  title: string;
  version: string;
  description: string;
  hooks: WorldExtensionHookName[];
  commands?: WorldExtensionCommandSpec[];
  schedules?: WorldExtensionScheduleSpec[];
  entry?: string;
  packageKind?: WorldExtensionPackageKind;
  configSchema?: WorldExtensionConfigField[];
  /** Execution priority (default 100, lower runs earlier). */
  priority?: number;
  /** Observer mode (default false): runs side effects without short-circuiting downstream extensions or pipeline. */
  observe?: boolean;
}

export type WorldExtensionMode = "standard" | "restricted";

export type WorldExtensionStatus = "active" | "tripped" | "error" | "disabled";

export interface WorldExtensionRecord {
  name: string;
  title: string;
  description: string;
  filePath: string;
  scopeKey: string;
  scopePolicy?: WorldExtensionScopePolicy;
  enabled: boolean;
  mode: WorldExtensionMode;
  status: WorldExtensionStatus;
  consecutiveFailures: number;
  activeRevision: number;
  manifest: WorldExtensionManifest;
  packageKind?: WorldExtensionPackageKind;
  packageDir?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export type WorldExtensionVersionBump = "patch" | "minor" | "major";

export type WorldExtensionRevisionSource = "local" | "ai" | "rollback" | "template";

export type WorldExtensionRevisionStatus = "active" | "history" | "tripped";

export interface WorldExtensionRevisionRecord {
  id: number;
  extName: string;
  revision: number;
  /** Semantic `manifest.version` captured at this revision (e.g. `"2.0.0"`). */
  version?: string;
  contentSha256: string;
  sourceCode: string;
  /** Full editable package source snapshot for Level 2 directory packages (never includes `data/`). */
  files?: Record<string, string>;
  /** Relative paths added, modified, or removed relative to the previous snapshot. */
  changedFiles?: string[];
  note?: string;
  source: WorldExtensionRevisionSource;
  status: WorldExtensionRevisionStatus;
  createdAt: string;
}

export interface WorldExtensionKvEntry {
  extName: string;
  scopeKey: string;
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface WorldRegisteredCommandInfo {
  name: string;
  aliases: string[];
  usage: string;
  description: string;
  permission: WorldCommandPermission;
  source: "builtin" | "extension";
  extensionName?: string;
  scopeKey: string;
  reserved?: boolean;
}

export type WorldExtensionDecision =
  | { action: "next" }
  | { action: "modify"; textOverride: string; markdown?: boolean; reason?: string }
  | {
      action: "reply";
      text: string;
      markdown?: boolean;
      replyToOrigin?: boolean;
      updateOrigin?: boolean;
      reason?: string;
      files?: WorldExtensionReplyFile[];
      buttons?: WorldExtensionReplyButton[];
    }
  | { action: "handoff"; prompt: string; reason?: string }
  | { action: "drop"; reason?: string }
  | { action: "defer"; delayMs: number; reason?: string };

export interface WorldParsedCommandCall {
  name: string;
  rawVerb: string;
  rawArgs: string;
  args: string[];
  mentionSuffix?: string;
}

export interface WorldExtensionDryRunInput {
  kind?: WorldEventKind;
  subType?: WorldEventSubType;
  scopeKey?: string;
  platform?: WorldPlatform;
  chatKind?: WorldChatKind;
  senderId?: string;
  senderLabel?: string;
  senderTrustTier?: WorldSenderTrustTier;
  mentioned?: boolean;
  text?: string;
  scheduleId?: string;
  outboundText?: string;
  eventId?: string;
  mockSessionText?: string;
  buttonId?: string;
  targetMessageId?: string;
  rawMeta?: Record<string, unknown>;
  mockAttachment?: {
    fileName?: string;
    mimeType?: string;
    content?: string;
    localPath?: string;
  };
  steps?: WorldExtensionDryRunInput[];
}

export interface WorldExtensionDryRunStepResult {
  index: number;
  hook: WorldExtensionHookName;
  decision: WorldExtensionDecision;
  durationMs: number;
  logs: string[];
  repliedText?: string;
  handoffPrompt?: string;
  error?: string;
}

export interface WorldExtensionDryRunResult {
  ok: boolean;
  extName: string;
  hook: WorldExtensionHookName;
  decision: WorldExtensionDecision;
  durationMs: number;
  logs: string[];
  repliedText?: string;
  handoffPrompt?: string;
  error?: string;
  steps?: WorldExtensionDryRunStepResult[];
  sideEffects: false;
}

export interface WorldExtensionScopeInfo {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatId: string;
  chatKind: WorldChatKind;
  chatLabel?: string;
  topicLabel?: string;
  enabled: boolean;
  bound: boolean;
  online?: boolean;
}

export interface WorldExtensionRuntimeLogEntry {
  id: string;
  extName: string;
  hook: WorldExtensionHookName;
  scopeKey: string;
  action: WorldExtensionDecision["action"] | "error";
  durationMs: number;
  sessionRuns?: number;
  ok: boolean;
  timestamp: string;
  logs?: string[];
  error?: string;
  detail?: string;
}

export interface WorldExtensionRuntimeLogStats {
  totalRuns: number;
  totalSessionRuns: number;
  errorRuns: number;
  avgDurationMs: number;
  lastRunAt?: string;
}

export interface WorldExtensionPackInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  packageKind: WorldExtensionPackageKind;
  category: "productivity" | "curation" | "engagement" | "moderation";
  tags: string[];
  commands: string[];
  hooks: WorldExtensionHookName[];
  highlights: string[];
  installed: boolean;
  enabled?: boolean;
}

export interface WorldExtensionPlatformActionMatrix {
  platform: WorldPlatform;
  onlineAccounts: number;
  nativeButtons: boolean;
  commandMenuSync?: boolean;
  actions: string[];
}

export interface WorldExtensionRestrictedIsolationInfo {
  supported: boolean;
  flag: "--permission" | "--experimental-permission" | null;
  nodeVersion: string;
  networkBlocked: boolean;
  fsRestricted: boolean;
  summary: string;
}

export interface WorldExtensionCapabilitiesReport {
  runtimeVersion: string;
  hooks: Array<{ name: WorldExtensionHookName; stage: string; description: string }>;
  ctxPrimitives: Array<{ name: string; signature: string; description: string }>;
  decisionActions: Array<{ action: WorldExtensionDecision["action"]; description: string }>;
  reservedCommands: string[];
  platforms: WorldExtensionPlatformActionMatrix[];
  curatedPacks: WorldExtensionPackInfo[];
  installedExtensions: Array<{
    name: string;
    title: string;
    packageKind: WorldExtensionPackageKind;
    enabled: boolean;
    status: WorldExtensionStatus;
    scopeKey: string;
    scopePolicy?: WorldExtensionScopePolicy;
    priority: number;
    observe: boolean;
    commands: string[];
    hooks: WorldExtensionHookName[];
  }>;
  coldStartRecommendation: string;
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo;
}

export interface WorldExtensionTemplateInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  hooks: WorldExtensionHookName[];
  sampleTrigger: string;
}

export type WorldExtensionBundleFormat = "world-ext-bundle@1";

export interface WorldExtensionBundle {
  format: WorldExtensionBundleFormat;
  exportedAt: string;
  name: string;
  packageKind: WorldExtensionPackageKind;
  manifest: WorldExtensionManifest;
  files: Record<string, string>;
  sha256: string;
  sourceUrl?: string;
}

export type WorldExtensionSecuritySeverity = "block" | "warn" | "info";

export interface WorldExtensionSecurityFinding {
  severity: WorldExtensionSecuritySeverity;
  file: string;
  code: string;
  message: string;
}

export interface WorldExtensionImportCapabilities {
  usesFetch: boolean;
  usesAction: boolean;
  usesSessionRun: boolean;
  usesFs: boolean;
  usesNetworkModules: boolean;
  usesProcessModules: boolean;
}

export interface WorldExtensionUpgradeDiffEntry {
  path: string;
  status: "added" | "modified" | "removed";
  oldText: string;
  newText: string;
}

export interface WorldExtensionImportInspection {
  ok: boolean;
  blocked: boolean;
  name: string;
  title: string;
  version: string;
  description: string;
  packageKind: WorldExtensionPackageKind;
  sourceUrl?: string;
  sha256: string;
  hooks: WorldExtensionHookName[];
  commands: string[];
  schedules: string[];
  conflictingExtension: boolean;
  conflictingCommands: string[];
  capabilities: WorldExtensionImportCapabilities;
  findings: WorldExtensionSecurityFinding[];
  files: Array<{ relPath: string; size: number; content: string }>;
  bundle: WorldExtensionBundle;
  upgradeDiff?: WorldExtensionUpgradeDiffEntry[];
}

export interface WorldExtensionRunInput {
  /** Full slash command string, e.g. `"/群梳理 48"` or `"/签到"`. Optional if `command` is provided. */
  commandText?: string;
  /** Optional explicit extension name disambiguator (e.g. `"group-digest"`). */
  name?: string;
  /** Command verb without leading slash (alternative to `commandText`). */
  command?: string;
  /** Optional argument string (alternative to `commandText`). */
  args?: string;
  /** Target scopeKey (e.g. `"qq/1000000001/group/..."`). */
  scopeKey: string;
  /** Real caller senderId inherited from `triggerOrigin` (never spoofed). */
  senderId?: string;
  /** Real caller display label. */
  senderLabel?: string;
  /** Real caller trust tier inherited from `triggerOrigin`. Defaults conservatively to `"untrusted_member"`. */
  senderTrustTier?: WorldSenderTrustTier;
  /** When true, delivers extension reply/attachments/buttons directly to `scopeKey` and returns a `NO_REPLY` hint. Default false. */
  deliver?: boolean;
}

export interface WorldExtensionRunResult {
  ok: boolean;
  extName?: string;
  command?: string;
  scopeKey: string;
  action?: string;
  text?: string;
  markdown?: boolean;
  files?: Array<{ name?: string; dataFile?: string; filePath?: string; mimeType?: string }>;
  buttons?: WorldOutboundButton[][];
  durationMs: number;
  delivered: boolean;
  receiptId?: string;
  hint?: string;
  errorCode?: string;
  error?: string;
}
