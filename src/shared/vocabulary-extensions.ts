/**
 * Shared vocabulary for World Extension Runtime (AstrBot-inspired 6-stage lifecycle,
 * unified CommandRegistry, persistent ExtensionHost worker, isolated KV & revisions).
 *
 * Strict L0 module: imports only `./vocabulary-core.js`.
 */

import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldPlatform,
} from "./vocabulary-core.js";
import type { WorldSenderTrustTier } from "./vocabulary-governance.js";

export type WorldEventKind = "message" | "notice" | "reaction" | "interaction" | "schedule";

export type WorldEventSubType =
  | "text"
  | "member_join"
  | "member_leave"
  | "message_recall"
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
  description?: string;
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
  sessionId?: string;
  error?: string;
  durationMs?: number;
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
}

export type WorldExtensionMode = "standard" | "restricted";

export type WorldExtensionStatus = "active" | "tripped" | "error" | "disabled";

export interface WorldExtensionRecord {
  name: string;
  title: string;
  description: string;
  filePath: string;
  scopeKey: string;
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

export type WorldExtensionRevisionSource = "local" | "ai" | "rollback" | "template";

export type WorldExtensionRevisionStatus = "active" | "history" | "tripped";

export interface WorldExtensionRevisionRecord {
  id: number;
  extName: string;
  revision: number;
  contentSha256: string;
  sourceCode: string;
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
  sideEffects: false;
}

export interface WorldExtensionTemplateInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  hooks: WorldExtensionHookName[];
  sampleTrigger: string;
}
