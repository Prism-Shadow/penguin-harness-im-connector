/**
 * World Extension Interactive Depth & Multimodal Helpers (C19).
 *
 * Pure & IO-confined helpers shared across `extension-button-router.ts`,
 * `extension-packages.ts`, and `extension-runtime-wiring.ts`:
 * - Strict JSON extraction (`extractJsonFromText`) with markdown-fence & outer-brace fallback
 * - Lazy on-demand attachment confinement (`downloadExtensionAttachment`, max 20 MB under `.attachments/<extName>/`)
 * - Platform-native `wext:` button ACK (Telegram / Discord) & in-place edit (`updateOrigin: true`)
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../transports/index.js`,
 * and `./runtime-bridge.js`. Zero circular imports.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldBindingRecord,
  WorldChatKind,
  WorldExtensionAttachmentDownloadResult,
  WorldHistoryAttachment,
  WorldOutboundButton,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldStopTurnResult,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  isWorldPlatform,
  parseScopeKey,
  type ActiveSessionTurn,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type WorldIngestResult,
} from "./runtime-bridge.js";

export const MAX_EXTENSION_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const VALID_EXT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export interface ExtensionButtonTargetMeta {
  interactionId: string;
  platform: WorldPlatform;
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  targetMessageId?: string;
  callbackQueryId?: string;
  interactionToken?: string;
  applicationId?: string;
}

/**
 * Extracts valid JSON from an LLM output string:
 * 1. Fenced code blocks (```` ```json ... ``` ````)
 * 2. Direct `JSON.parse`
 * 3. Outermost `{...}` or `[...]` slice fallback
 */
export function extractJsonFromText(
  raw: string,
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "invalid_json_output" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "invalid_json_output" };

  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match = fenceRe.exec(trimmed);
  while (match) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
    match = fenceRe.exec(trimmed);
  }
  candidates.push(trimmed);

  const objStart = trimmed.indexOf("{");
  const objEnd = trimmed.lastIndexOf("}");
  const arrStart = trimmed.indexOf("[");
  const arrEnd = trimmed.lastIndexOf("]");
  const slices: Array<{ pos: number; text: string }> = [];
  if (objStart >= 0 && objEnd > objStart) {
    slices.push({ pos: objStart, text: trimmed.slice(objStart, objEnd + 1) });
  }
  if (arrStart >= 0 && arrEnd > arrStart) {
    slices.push({ pos: arrStart, text: trimmed.slice(arrStart, arrEnd + 1) });
  }
  slices.sort((a, b) => a.pos - b.pos);
  for (const s of slices) candidates.push(s.text);

  for (const cand of candidates) {
    try {
      return { ok: true, data: JSON.parse(cand) };
    } catch {
      // try next candidate
    }
  }
  return { ok: false, error: "invalid_json_output" };
}

/** Sanitizes an attachment filename into a safe single path segment. */
export function sanitizeAttachmentFileName(rawName?: string, mimeType?: string): string {
  const base = typeof rawName === "string" ? path.basename(rawName.trim()) : "";
  const cleaned = base
    .replace(/[\0<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120)
    .trim();
  if (cleaned && cleaned !== "." && cleaned !== "..") return cleaned;
  const mimeKey = typeof mimeType === "string" ? mimeType.split(";")[0]!.trim().toLowerCase() : "";
  const ext = EXT_BY_MIME[mimeKey] ?? ".bin";
  return `att_${randomUUID().slice(0, 8)}${ext}`;
}

function inferMimeFromFileName(fileName: string, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim();
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Resolves the confined attachment download directory `<extensionsDir>/.attachments/<extName>`. */
export function resolveExtensionAttachmentDir(extensionsDir: string, extName: string): string {
  const safeExt = extName.trim();
  if (!VALID_EXT_NAME_RE.test(safeExt)) {
    throw new Error(`Invalid extension name for attachment directory: ${extName}`);
  }
  const root = path.resolve(extensionsDir, ".attachments");
  const target = path.resolve(root, safeExt);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Attachment directory path escape rejected");
  }
  return target;
}

function stageValidatedFileIntoAttachmentDir(args: {
  attDir: string;
  sourcePath: string;
  fileName?: string;
  mimeType?: string;
}): WorldExtensionAttachmentDownloadResult {
  const resolvedSrc = path.resolve(args.sourcePath);
  if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
    return { ok: false, error: "attachment_file_not_found" };
  }
  const stat = fs.statSync(resolvedSrc);
  if (stat.size > MAX_EXTENSION_ATTACHMENT_BYTES) {
    return { ok: false, error: "attachment_too_large" };
  }
  const safeFileName = sanitizeAttachmentFileName(args.fileName || path.basename(resolvedSrc), args.mimeType);
  const mimeType = inferMimeFromFileName(safeFileName, args.mimeType);
  fs.mkdirSync(args.attDir, { recursive: true });

  const relFromAttDir = path.relative(args.attDir, resolvedSrc);
  const alreadyConfined =
    Boolean(relFromAttDir) && !relFromAttDir.startsWith("..") && !path.isAbsolute(relFromAttDir);
  if (alreadyConfined) {
    return { ok: true, localPath: resolvedSrc, fileName: safeFileName, mimeType, size: stat.size };
  }

  const uniqueName = `${Date.now().toString(36)}_${randomUUID().slice(0, 6)}_${safeFileName}`;
  const destPath = path.resolve(args.attDir, uniqueName);
  const destRel = path.relative(args.attDir, destPath);
  if (!destRel || destRel.startsWith("..") || path.isAbsolute(destRel)) {
    return { ok: false, error: "attachment_path_escape" };
  }
  fs.copyFileSync(resolvedSrc, destPath);
  return { ok: true, localPath: destPath, fileName: safeFileName, mimeType, size: stat.size };
}

export type RemotePlatformAttachmentDownloader = (
  platform: WorldPlatform,
  botId: string,
  req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  },
) => Promise<WorldHistoryAttachment | null>;

function resolveAttachmentKind(rawKind: unknown, mimeType?: string): WorldHistoryAttachment["kind"] {
  if (rawKind === "image" || rawKind === "voice" || rawKind === "file") return rawKind;
  const lower = (mimeType ?? "").toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("audio/")) return "voice";
  return "file";
}

/**
 * Lazily downloads or confines an inbound attachment inside `<extensionsDir>/.attachments/<extName>/`
 * with strict filename sanitization and a 20 MB size cap.
 */
export async function downloadExtensionAttachment(args: {
  extensionsDir: string;
  extName: string;
  scopeKey: string;
  attachment: Record<string, unknown>;
  downloadRemote?: RemotePlatformAttachmentDownloader;
}): Promise<WorldExtensionAttachmentDownloadResult> {
  let attDir: string;
  try {
    attDir = resolveExtensionAttachmentDir(args.extensionsDir, args.extName);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "invalid_extension_name" };
  }

  const att = args.attachment;
  const fileName = asNonEmptyString(att.fileName) ?? asNonEmptyString(att.name) ?? asNonEmptyString(att.label);
  const mimeType = asNonEmptyString(att.mimeType);
  const localPath = asNonEmptyString(att.localPath) ?? asNonEmptyString(att.path);

  if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
    return stageValidatedFileIntoAttachmentDir({
      attDir,
      sourcePath: localPath,
      ...(fileName ? { fileName } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }

  const mediaId = asNonEmptyString(att.mediaId);
  const url = asNonEmptyString(att.url);
  if (!args.downloadRemote || (!mediaId && !url)) {
    return { ok: false, error: localPath ? "attachment_file_not_found" : "attachment_source_missing" };
  }

  const firstSeg = args.scopeKey.split("/")[0];
  const rawPlatform = asNonEmptyString(att.platform) ?? (isWorldPlatform(firstSeg) ? firstSeg : undefined);
  if (!rawPlatform || !isWorldPlatform(rawPlatform)) {
    return { ok: false, error: "attachment_platform_unknown" };
  }
  const parsed = parseScopeKey(args.scopeKey, rawPlatform);
  const botId = asNonEmptyString(att.botId) ?? parsed.botId;

  try {
    const downloaded = await args.downloadRemote(rawPlatform, botId, {
      scopeKey: args.scopeKey,
      ...(mediaId ? { mediaId } : {}),
      ...(url ? { url } : {}),
      ...(fileName ? { fileName } : {}),
      kind: resolveAttachmentKind(att.kind, mimeType),
      retain: true,
    });
    if (!downloaded?.localPath) {
      return { ok: false, error: "attachment_download_failed" };
    }
    return stageValidatedFileIntoAttachmentDir({
      attDir,
      sourcePath: downloaded.localPath,
      ...(downloaded.fileName ?? fileName ? { fileName: downloaded.fileName ?? fileName } : {}),
      ...(downloaded.mimeType ?? mimeType ? { mimeType: downloaded.mimeType ?? mimeType } : {}),
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "attachment_download_failed" };
  }
}

/** Builds Discord ActionRow button component payloads from World button rows. */
export function buildDiscordButtonComponents(
  buttons: readonly WorldOutboundButton[][],
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const row of buttons.slice(0, 5)) {
    const comps = row.slice(0, 5).map((btn) => ({
      type: 2,
      style: btn.style === "danger" ? 4 : btn.style === "secondary" ? 2 : 1,
      label: btn.label.slice(0, 80),
      custom_id: btn.callbackData.slice(0, 100),
    }));
    if (comps.length > 0) rows.push({ type: 1, components: comps });
  }
  return rows;
}

/** Best-effort non-blocking platform ACK for matched `wext:` button clicks (Telegram & Discord). */
export function ackExtensionButtonOnPlatform(args: {
  transportSupervisor?: WorldTransportSupervisor;
  ackButtonInteraction?: (
    parsed: ExtensionButtonTargetMeta,
    opts?: { text?: string },
  ) => Promise<void> | void;
  parsed: ExtensionButtonTargetMeta;
  botId: string;
  text?: string;
}): void {
  const { transportSupervisor, ackButtonInteraction, parsed, botId, text } = args;
  if (ackButtonInteraction) {
    void Promise.resolve(ackButtonInteraction(parsed, text ? { text } : undefined)).catch(() => {});
    return;
  }
  if (!transportSupervisor) return;

  if (parsed.platform === "telegram" && parsed.callbackQueryId) {
    if (!transportSupervisor.getTransport("telegram", botId)) return;
    void transportSupervisor
      .callAction("telegram", botId, {
        scopeKey: parsed.scopeKey,
        chatId: parsed.chatId,
        chatKind: parsed.chatKind,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        action: "telegram.callback.answer",
        args: {
          callbackQueryId: parsed.callbackQueryId,
          ...(text ? { text } : {}),
        },
      })
      .catch(() => {});
    return;
  }

  if (parsed.platform === "discord" && parsed.interactionToken) {
    const tr = transportSupervisor.getTransport("discord", botId) as
      | { ackInteraction?: (interactionId: string, token: string) => Promise<void> | void }
      | undefined;
    if (!tr) return;
    if (typeof tr.ackInteraction === "function") {
      void Promise.resolve(tr.ackInteraction(parsed.interactionId, parsed.interactionToken)).catch(() => {});
      return;
    }
    void transportSupervisor
      .callAction("discord", botId, {
        scopeKey: parsed.scopeKey,
        chatId: parsed.chatId,
        chatKind: parsed.chatKind,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        action: "discord.interaction.ack",
        args: {
          interactionId: parsed.interactionId,
          interactionToken: parsed.interactionToken,
          ...(parsed.applicationId ? { applicationId: parsed.applicationId } : {}),
          ...(text ? { content: text } : {}),
        },
        eventId: parsed.interactionId,
      })
      .catch(() => {});
  }
}

/**
 * Attempts in-place origin card/message update for `updateOrigin: true` replies on
 * Telegram (`telegram.message.edit`), Discord (`discord.message.edit`), and Feishu (`feishu.card.update`).
 * Returns `{ ok: false }` cleanly when unsupported or on failure so callers fall back to `deliverOutbound`.
 */
export async function tryUpdateOriginButtonMessage(args: {
  transportSupervisor?: WorldTransportSupervisor;
  updateOriginMessage?: (input: {
    parsed: ExtensionButtonTargetMeta;
    botId: string;
    text: string;
    markdown?: boolean;
    buttons?: WorldOutboundButton[][];
  }) => Promise<{ ok: boolean; messageId?: string; reason?: string }>;
  parsed: ExtensionButtonTargetMeta;
  botId: string;
  text: string;
  markdown?: boolean;
  buttons?: WorldOutboundButton[][];
}): Promise<{ ok: boolean; messageId?: string; reason?: string }> {
  const { transportSupervisor, updateOriginMessage, parsed, botId, text, markdown, buttons } = args;
  const targetMessageId = parsed.targetMessageId?.trim();
  if (!targetMessageId) return { ok: false, reason: "missing_target_message_id" };

  if (updateOriginMessage) {
    try {
      return await updateOriginMessage({
        parsed,
        botId,
        text,
        ...(markdown !== undefined ? { markdown } : {}),
        ...(buttons ? { buttons } : {}),
      });
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  const editAction =
    parsed.platform === "feishu"
      ? "feishu.card.update"
      : parsed.platform === "discord"
        ? "discord.message.edit"
        : parsed.platform === "telegram"
          ? "telegram.message.edit"
          : null;
  if (!editAction) return { ok: false, reason: "platform_edit_unsupported" };
  if (!transportSupervisor?.getTransport(parsed.platform, botId)) {
    return { ok: false, reason: "transport_unavailable" };
  }

  const hasButtons = Boolean(buttons && buttons.length > 0);
  const actionArgs: Record<string, unknown> = {
    messageId: targetMessageId,
    text,
    ...(parsed.platform === "feishu" ? { markdown: text } : {}),
    ...(parsed.platform === "discord" ? { content: text } : {}),
    ...(hasButtons
      ? parsed.platform === "discord"
        ? { components: buildDiscordButtonComponents(buttons!) }
        : { buttons }
      : { clearButtons: true }),
  };

  try {
    const res = await transportSupervisor.callAction(parsed.platform, botId, {
      scopeKey: parsed.scopeKey,
      chatId: parsed.chatId,
      chatKind: parsed.chatKind,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      action: editAction,
      args: actionArgs,
      eventId: targetMessageId,
    });
    if (!res.ok) return { ok: false, reason: res.errorMessage ?? res.errorCode ?? "edit_failed" };
    return { ok: true, messageId: targetMessageId };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export interface ActiveExtensionSessionRun {
  sessionId: string;
  extName: string;
  cancel: () => void;
  abortRunner: () => Promise<void>;
}

const activeExtensionRunsByScope = new Map<string, Set<ActiveExtensionSessionRun>>();

/** Registers an active isolated extension session run for `/stop` cancellation and returns an unregister fn. */
export function registerActiveExtensionRun(
  scopeKey: string,
  entry: ActiveExtensionSessionRun,
): () => void {
  const key = scopeKey.trim();
  if (!key) return () => {};
  let set = activeExtensionRunsByScope.get(key);
  if (!set) {
    set = new Set();
    activeExtensionRunsByScope.set(key, set);
  }
  set.add(entry);
  return () => {
    const cur = activeExtensionRunsByScope.get(key);
    if (!cur) return;
    cur.delete(entry);
    if (cur.size === 0) activeExtensionRunsByScope.delete(key);
  };
}

/** Returns true if at least one isolated extension session run is currently active for `scopeKey`. */
export function hasActiveExtensionRuns(scopeKey: string): boolean {
  const set = activeExtensionRunsByScope.get(scopeKey.trim());
  return Boolean(set && set.size > 0);
}

/**
 * Aborts all active isolated extension session runs on `scopeKey`, invoking runner abort hooks
 * and resolving pending promises immediately with `{ ok: false, error: "extension_session_aborted" }`.
 */
export async function abortExtensionRunsForScope(scopeKey: string): Promise<number> {
  const key = scopeKey.trim();
  const set = activeExtensionRunsByScope.get(key);
  if (!set || set.size === 0) return 0;
  const snapshot = [...set];
  activeExtensionRunsByScope.delete(key);
  for (const entry of snapshot) {
    try {
      await entry.abortRunner();
    } catch {
      // best-effort runner abort
    }
    try {
      entry.cancel();
    } catch {
      // ignore cancel errors
    }
  }
  return snapshot.length;
}

/** Composes normal `abortScopeTurn` with `abortExtensionRunsForScope` for `/stop` & `world_stop_turn`. */
export async function abortScopeTurnWithExtensions(
  abortBase: () => Promise<WorldStopTurnResult>,
  scopeKey: string,
): Promise<WorldStopTurnResult> {
  const extAborted = await abortExtensionRunsForScope(scopeKey);
  const base = await abortBase();
  if (extAborted <= 0) return base;
  if (!base.aborted) {
    return {
      ...base,
      ok: true,
      aborted: true,
      summary: `⏹ 已中止当前空间正在执行的扩展 AI 任务（${extAborted} 项）。`,
    };
  }
  return {
    ...base,
    summary: `${base.summary}（同时中止了 ${extAborted} 项扩展 AI 任务）`,
  };
}

/** Handles `/stop` fast-path for active isolated extension runs when no primary session turn is active. */
export async function tryStopExtensionRunsForTextCommand(
  host: {
    activeTurnsBySession: Map<string, ActiveSessionTurn>;
    isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
    deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  },
  args: {
    trimmedText: string;
    scopeKey: string;
    activePrimary: WorldBindingRecord;
    normalized: NormalizedFrame;
  },
): Promise<WorldIngestResult | null> {
  const { trimmedText, scopeKey, activePrimary, normalized } = args;
  if (!/^\/stop(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i.test(trimmedText)) return null;
  if (!hasActiveExtensionRuns(scopeKey)) return null;
  const isAuthorized =
    activePrimary.chatKind === "private" ||
    host.isTrustedController(activePrimary.platform, activePrimary.botId, normalized.senderId);
  if (!isAuthorized) return null;

  const extAborted = await abortExtensionRunsForScope(scopeKey);
  if (extAborted <= 0 || host.activeTurnsBySession.has(activePrimary.sessionId)) return null;

  const receipt = await host.deliverOutbound({
    binding: activePrimary,
    chatId: normalized.chatId,
    threadId: normalized.threadId,
    replyToMessageId: normalized.eventId,
    text: `⏹ 已中止当前空间正在执行的扩展 AI 任务（${extAborted} 项）。`,
    markdown: activePrimary.markdown,
  });
  return {
    outcome: "observed",
    reason: "turn_aborted",
    scopeKey,
    eventId: normalized.eventId,
    sessionId: activePrimary.sessionId,
    receipts: [receipt],
  };
}
