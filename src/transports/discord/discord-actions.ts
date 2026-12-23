/**
 * Discord Bot API v10 REST Actions, Outbound Messaging, Multipart Uploads & Remote History:
 * - 2000-char safe chunking (`splitDiscordMessage`) with balanced fenced code blocks
 * - Native Action Row buttons, reply references, typing indicators, multipart `payload_json` + `files[i]`
 * - Remote history (`GET /channels/:id/messages`)
 * - REST actions: `reaction.add`, `interaction.ack`, `message.edit`, `discord.channel.info`, `discord.commands.sync`,
 *   `discord.interaction.ack`, `discord.interaction.followup`, `discord.thread.create`,
 *   `discord.message.edit`, `discord.message.delete`
 *
 * ZERO imports from `./discord-transport.js`.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldOutboundButton,
} from "../../shared/vocabulary.js";
import {
  guessMimeType,
  isAbortError,
  isRecord,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
} from "../types.js";
import {
  DISCORD_DEFAULT_CHUNK_LIMIT,
  DISCORD_MAX_MESSAGE_CHARS,
  DISCORD_THREAD_TYPES,
  normalizeDiscordEmojiForUrl,
  splitDiscordMessage,
  type DiscordChannelMeta,
} from "./discord-format.js";
import { buildDiscordSyncCommands } from "../command-sync-helpers.js";

export { DISCORD_DEFAULT_CHUNK_LIMIT, DISCORD_MAX_MESSAGE_CHARS, normalizeDiscordEmojiForUrl, splitDiscordMessage };

const CALL_TIMEOUT_MS = 15_000;
const INTERACTION_ACK_TIMEOUT_MS = 2_500;
const TRANSFER_TIMEOUT_MS = 60_000;

/** Builds Discord ActionRow button component payloads from unified World button rows. */
export function buildDiscordButtonComponents(
  buttons: readonly (readonly WorldOutboundButton[])[],
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const row of buttons.slice(0, 5)) {
    if (!Array.isArray(row)) continue;
    const comps: Array<Record<string, unknown>> = [];
    for (const btn of row.slice(0, 5)) {
      if (!btn || typeof btn !== "object") continue;
      const label = typeof btn.label === "string" ? btn.label.slice(0, 80) : "";
      const customId = typeof btn.callbackData === "string" ? btn.callbackData.slice(0, 100) : "";
      if (!label || !customId) continue;
      comps.push({
        type: 2,
        style:
          btn.style === "success"
            ? 3
            : btn.style === "danger"
              ? 4
              : btn.style === "secondary"
                ? 2
                : 1,
        label,
        custom_id: customId,
      });
    }
    if (comps.length > 0) rows.push({ type: 1, components: comps });
  }
  return rows;
}

function discordActionError(
  action: string,
  errorCode: string,
  errorMessage: string,
  secrets: string[],
): WorldTransportActionResult {
  return { ok: false, action, errorCode, errorMessage: redactSecrets(errorMessage, secrets) };
}

function discordRespMessage(body: unknown, status: number): string {
  return isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${status}`;
}

const DEFAULT_DISCORD_SLASH_COMMANDS = [
  { name: "new", type: 1, description: "为当前频道开启全新 AI 对话" },
  { name: "status", type: 1, description: "查看当前频道绑定状态与能力" },
  {
    name: "share",
    type: 1,
    description: "申请将当前频道与另一个群/频道共享上下文",
    options: [
      {
        type: 3,
        name: "target",
        description: "目标群或频道名称 / scopeKey（可选）",
        required: false,
      },
    ],
  },
] as const;

export interface DiscordActionsHost {
  readonly botId: string;
  readonly botToken: string;
  readonly apiBaseUrl: string;
  readonly secrets: string[];
  readonly channelCache: Map<string, DiscordChannelMeta>;
  authHeaders(extra?: Record<string, string>): Record<string, string>;
  getSelfId(): string | null;
  resolveApplicationId(): Promise<string>;
  cacheChannelRecord(raw: unknown, fallbackGuildId?: string, forceThreadType?: boolean): void;
  fetchChannelMeta(channelId: string): Promise<DiscordChannelMeta | null>;
  computeChannelPermissions(args: {
    channelBody: Record<string, unknown>;
    chatKind: WorldChatKind;
    isThread: boolean;
  }): {
    sendMessages: boolean;
    createPublicThreads: boolean;
    addReactions: boolean;
    readMessageHistory: boolean;
    embedLinks: boolean;
    attachFiles: boolean;
    source: string;
  };
  editInteractionOriginalResponse(
    applicationId: string,
    interactionToken: string,
    content: string,
  ): Promise<{ ok: boolean; status: number; errorMessage?: string }>;
}

export async function sendDiscordTyping(
  host: DiscordActionsHost,
  req: { scopeKey: string; chatId: string; chatKind: WorldChatKind; threadId?: string },
): Promise<void> {
  if (!host.botToken) return;
  const targetChannel = req.threadId ?? req.chatId;
  if (!targetChannel) return;
  try {
    await fetch(`${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/typing`, {
      method: "POST",
      headers: host.authHeaders(),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Best-effort typing indicator
  }
}

export async function sendDiscordMessage(
  host: DiscordActionsHost,
  req: WorldTransportOutboundRequest,
): Promise<WorldTransportOutboundResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const url = `${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages`;
  const chunks =
    req.text.trim() === "" ? [""] : splitDiscordMessage(req.text, DISCORD_DEFAULT_CHUNK_LIMIT);

  try {
    let firstMessageId: string | undefined;
    const sentAttachments: WorldHistoryAttachment[] = [];

    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunkText = chunks[chunkIdx]!;
      const isFirst = chunkIdx === 0;
      const isLast = chunkIdx === chunks.length - 1;
      const builtComponents =
        isLast && req.buttons && req.buttons.length > 0
          ? buildDiscordButtonComponents(req.buttons)
          : [];
      const components = builtComponents.length > 0 ? builtComponents : undefined;
      const payloadObj: Record<string, unknown> = {
        ...(chunkText.trim() !== "" ? { content: chunkText } : {}),
        ...(isFirst && req.mode === "reply" && req.replyToMessageId
          ? {
              message_reference: {
                message_id: req.replyToMessageId,
                fail_if_not_exists: false,
              },
            }
          : {}),
        ...(components ? { components } : {}),
      };

      let res: Response;
      if (isFirst && req.attachments && req.attachments.length > 0) {
        const form = new FormData();
        const attDescriptors: Array<{ id: number; filename: string }> = [];
        for (let i = 0; i < req.attachments.length; i++) {
          const att = req.attachments[i]!;
          const bytes = await fs.readFile(att.filePath);
          const fileName = sanitizeFileName(
            att.fileName ?? path.basename(att.filePath),
            `file_${i}.bin`,
          );
          const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
          attDescriptors.push({ id: i, filename: fileName });
          form.append(`files[${i}]`, new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
          sentAttachments.push({
            kind: att.kind,
            label: fileName,
            fileName,
            mimeType,
            sizeBytes: bytes.length,
          });
        }
        payloadObj.attachments = attDescriptors;
        form.append("payload_json", JSON.stringify(payloadObj));

        res = await fetch(url, {
          method: "POST",
          headers: host.authHeaders(),
          body: form,
          signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
        });
      } else {
        res = await fetch(url, {
          method: "POST",
          headers: host.authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(payloadObj),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      }

      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          errorCode: `discord_send_${res.status}`,
          errorMessage: redactSecrets(msg, host.secrets),
        };
      }
      if (firstMessageId === undefined && body?.id !== undefined) {
        firstMessageId = String(body.id);
      }
    }

    return {
      ok: true,
      ...(firstMessageId !== undefined ? { remoteMessageId: firstMessageId } : {}),
      ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
      errorMessage: sanitizeErrorText(err, host.secrets),
      uncertain: isAbortError(err),
    };
  }
}

export async function fetchDiscordHistory(
  host: DiscordActionsHost,
  req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  },
): Promise<WorldTransportHistoryResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const limit = Math.max(1, Math.min(100, Math.floor(req.limit || 20)));
  try {
    const res = await fetch(
      `${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages?limit=${limit}`,
      {
        method: "GET",
        headers: host.authHeaders(),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      },
    );
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(parsed)) {
      const errMsg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `拉取 Discord 频道历史失败 (HTTP ${res.status})`;
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: `discord_history_${res.status}`,
        notice: redactSecrets(errMsg, host.secrets),
      };
    }

    const selfId = host.getSelfId();
    const mapped: WorldHistoryMessage[] = [];
    let seqId = 1;
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const author = isRecord(item.author) ? item.author : {};
      const authorId =
        author.id !== undefined && author.id !== null ? String(author.id) : "dc_user";
      const authorLabel =
        typeof author.username === "string"
          ? author.username
          : typeof author.global_name === "string"
            ? author.global_name
            : undefined;
      const tsMs =
        typeof item.timestamp === "string" && !Number.isNaN(Date.parse(item.timestamp))
          ? Date.parse(item.timestamp)
          : Date.now();
      const isBotSelf = author.bot === true || (selfId !== null && authorId === selfId);
      const rawAtts = Array.isArray(item.attachments) ? item.attachments.filter(isRecord) : [];
      const rawContent = typeof item.content === "string" ? item.content : "";
      const attNames = rawAtts
        .map((a) => (typeof a.filename === "string" && a.filename.trim() ? a.filename.trim() : "附件"))
        .filter(Boolean);
      const body = rawContent || (attNames.length > 0 ? `[附件: ${attNames.join(", ")}]` : "");
      mapped.push({
        id: seqId++,
        scopeKey: req.scopeKey,
        eventId: item.id !== undefined ? String(item.id) : `dc_hist_${seqId}`,
        platform: "discord",
        senderId: authorId,
        ...(authorLabel ? { senderLabel: authorLabel } : {}),
        direction: isBotSelf ? "outbound" : "inbound",
        body,
        createdAtMs: tsMs,
      });
    }
    mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);

    return { ok: true, supported: true, source: "remote", messages: mapped };
  } catch (err) {
    return {
      ok: false,
      supported: true,
      source: "none",
      messages: [],
      errorCode: "transport_error",
      notice: sanitizeErrorText(err, host.secrets),
    };
  }
}

interface DiscordActionRequest {
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

async function handleDiscordReactionAdd(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  const emoji = String(req.args?.emoji ?? "👍").trim();
  if (!messageId) {
    return discordActionError(
      req.action,
      "missing_message_id",
      "缺少目标消息 ID，无法添加 Discord 表情回应。",
      host.secrets,
    );
  }
  const encodedEmoji = normalizeDiscordEmojiForUrl(emoji);
  const res = await fetch(
    `${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}/reactions/${encodedEmoji}/@me`,
    { method: "PUT", headers: host.authHeaders(), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return discordActionError(
      req.action,
      `discord_reaction_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  return { ok: true, action: req.action, result: { channelId: targetChannel, messageId, emoji } };
}

async function handleDiscordChannelInfo(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const res = await fetch(`${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}`, {
    method: "GET",
    headers: host.authHeaders(),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    return discordActionError(
      req.action,
      `discord_channel_info_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  host.cacheChannelRecord(body);
  const typeNum = typeof body.type === "number" ? body.type : undefined;
  const isThread = typeNum !== undefined && DISCORD_THREAD_TYPES.has(typeNum);
  const threadMeta = isRecord(body.thread_metadata) ? body.thread_metadata : null;
  const permissions = host.computeChannelPermissions({
    channelBody: body,
    chatKind: req.chatKind,
    isThread,
  });
  return {
    ok: true,
    action: req.action,
    result: {
      channelId: String(body.id ?? targetChannel),
      name: typeof body.name === "string" ? body.name : undefined,
      type: typeNum,
      isThread,
      ...(body.parent_id !== undefined && body.parent_id !== null
        ? { parentId: String(body.parent_id) }
        : {}),
      ...(body.guild_id !== undefined && body.guild_id !== null
        ? { guildId: String(body.guild_id) }
        : {}),
      ...(typeof body.topic === "string" && body.topic.trim() ? { topic: body.topic.trim() } : {}),
      ...(typeof body.rate_limit_per_user === "number"
        ? { rateLimitPerUserSec: body.rate_limit_per_user }
        : {}),
      ...(threadMeta
        ? {
            archived: Boolean(threadMeta.archived),
            locked: Boolean(threadMeta.locked),
            autoArchiveDurationMin:
              typeof threadMeta.auto_archive_duration === "number"
                ? threadMeta.auto_archive_duration
                : undefined,
          }
        : {}),
      ...(typeof body.message_count === "number" ? { messageCount: body.message_count } : {}),
      ...(typeof body.member_count === "number" ? { memberCount: body.member_count } : {}),
      permissions,
      scopeKey: req.scopeKey,
    },
  };
}

async function handleDiscordCommandsSync(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const explicitAppId = String(req.args?.applicationId ?? req.args?.appId ?? "").trim();
  const appId = explicitAppId || (await host.resolveApplicationId());
  const explicitGuildId = String(req.args?.guildId ?? req.args?.guild_id ?? "").trim();
  const forceGlobal =
    req.args?.global === true ||
    (req.args?.global !== false &&
      !explicitGuildId &&
      (!req.chatId || req.chatId === "0" || req.chatKind === "private"));
  let guildId = forceGlobal ? "" : explicitGuildId;
  if (!forceGlobal && !guildId) {
    const cached =
      (req.threadId ? host.channelCache.get(req.threadId) : undefined) ??
      host.channelCache.get(req.chatId);
    guildId = cached?.guildId ?? "";
  }
  if (!forceGlobal && !guildId && req.chatKind === "group" && req.chatId) {
    const meta = await host.fetchChannelMeta(req.chatId).catch(() => null);
    guildId = meta?.guildId ?? "";
  }

  const commands = buildDiscordSyncCommands(req.args?.commands, DEFAULT_DISCORD_SLASH_COMMANDS);
  const endpoint = guildId
    ? `${host.apiBaseUrl}/applications/${encodeURIComponent(appId)}/guilds/${encodeURIComponent(guildId)}/commands`
    : `${host.apiBaseUrl}/applications/${encodeURIComponent(appId)}/commands`;
  const res = await fetch(endpoint, {
    method: "PUT",
    headers: host.authHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    return discordActionError(
      req.action,
      `discord_commands_sync_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  const registered = Array.isArray(body)
    ? body
        .filter(isRecord)
        .map((c) => (typeof c.name === "string" ? c.name : ""))
        .filter(Boolean)
    : commands.map((c) => (typeof c.name === "string" ? c.name : "")).filter(Boolean);
  return {
    ok: true,
    action: req.action,
    result: {
      applicationId: appId,
      scope: guildId ? "guild" : "global",
      ...(guildId ? { guildId } : {}),
      commands: registered,
      count: registered.length,
    },
  };
}

async function handleDiscordInteractionAck(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const interactionId = String(req.args?.interactionId ?? req.eventId ?? "").trim();
  const interactionToken = String(req.args?.interactionToken ?? req.args?.token ?? "").trim();
  if (!interactionId || !interactionToken) {
    return discordActionError(
      req.action,
      "missing_interaction_ack_args",
      "缺少 interactionId 或 interactionToken，无法应答 Discord 交互。",
      host.secrets,
    );
  }
  const content = String(req.args?.content ?? req.args?.text ?? "").trim();
  const explicitType = typeof req.args?.callbackType === "number" ? req.args.callbackType : undefined;
  const callbackType = explicitType ?? (content ? 4 : 6);
  const payload: Record<string, unknown> =
    callbackType === 4 && content
      ? { type: 4, data: { content: content.slice(0, DISCORD_MAX_MESSAGE_CHARS), flags: 64 } }
      : { type: callbackType };
  const res = await fetch(
    `${host.apiBaseUrl}/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(INTERACTION_ACK_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body?.code === 40060) {
      return {
        ok: true,
        action: req.action,
        result: { interactionId, acknowledged: true, alreadyAcknowledged: true },
      };
    }
    return discordActionError(
      req.action,
      `discord_interaction_ack_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { interactionId, acknowledged: true, callbackType },
  };
}

async function handleDiscordInteractionFollowup(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const appId =
    String(req.args?.applicationId ?? req.args?.appId ?? "").trim() ||
    (await host.resolveApplicationId());
  const interactionToken = String(req.args?.interactionToken ?? req.args?.token ?? "").trim();
  const content = String(req.args?.content ?? req.args?.text ?? "").trim();
  if (!interactionToken || !content) {
    return {
      ok: false,
      action: req.action,
      errorCode: "missing_interaction_followup_args",
      errorMessage: "缺少 interactionToken 或回复内容，无法更新 Discord 交互响应。",
    };
  }
  const editRes = await host.editInteractionOriginalResponse(appId, interactionToken, content);
  if (!editRes.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `discord_interaction_followup_${editRes.status}`,
      errorMessage: editRes.errorMessage ?? `HTTP ${editRes.status}`,
    };
  }
  return { ok: true, action: req.action, result: { applicationId: appId, updated: true } };
}

async function handleDiscordThreadCreate(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  if (req.chatKind !== "group") {
    return {
      ok: false,
      action: req.action,
      errorCode: "discord_thread_group_only",
      errorMessage: "仅 Discord 服务器频道支持创建子线程（Thread）。",
    };
  }
  const parentChannelId = req.chatId;
  const rawName = String(req.args?.name ?? req.args?.title ?? "新子帖").trim() || "新子帖";
  const name = rawName.slice(0, 100);
  const rawAutoArchive = Number(
    req.args?.autoArchiveDuration ?? req.args?.auto_archive_duration ?? 1440,
  );
  const autoArchiveDuration = [60, 1440, 4320, 10080].includes(rawAutoArchive)
    ? rawAutoArchive
    : 1440;
  const sourceMessageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  const isPrivate = req.args?.private === true;

  const endpoint = sourceMessageId
    ? `${host.apiBaseUrl}/channels/${encodeURIComponent(parentChannelId)}/messages/${encodeURIComponent(sourceMessageId)}/threads`
    : `${host.apiBaseUrl}/channels/${encodeURIComponent(parentChannelId)}/threads`;
  const payloadBody: Record<string, unknown> = sourceMessageId
    ? { name, auto_archive_duration: autoArchiveDuration }
    : { name, auto_archive_duration: autoArchiveDuration, type: isPrivate ? 12 : 11 };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: host.authHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(payloadBody),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || body.id === undefined || body.id === null) {
    return discordActionError(
      req.action,
      `discord_thread_create_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  const threadId = String(body.id);
  host.cacheChannelRecord(
    {
      ...body,
      id: threadId,
      parent_id: body.parent_id ?? parentChannelId,
      name: body.name ?? name,
      type: typeof body.type === "number" ? body.type : isPrivate ? 12 : 11,
    },
    undefined,
    true,
  );
  return {
    ok: true,
    action: req.action,
    result: {
      threadId,
      parentChannelId,
      name: typeof body.name === "string" ? body.name : name,
      type: typeof body.type === "number" ? body.type : isPrivate ? 12 : 11,
      scopeKey: `discord/${host.botId}/group/${parentChannelId}/thread/${threadId}`,
    },
  };
}

async function handleDiscordMessageEdit(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  const content = String(req.args?.content ?? req.args?.text ?? "").trim();
  if (!messageId) {
    return discordActionError(
      req.action,
      "missing_message_id",
      "缺少目标消息 ID，无法编辑 Discord 消息。",
      host.secrets,
    );
  }
  if (!content) {
    return discordActionError(
      req.action,
      "missing_content",
      "缺少修改后的消息内容（text / content）。",
      host.secrets,
    );
  }
  const clipped = content.slice(0, DISCORD_MAX_MESSAGE_CHARS);
  const rawButtons = req.args?.buttons;
  const builtButtons =
    req.args?.clearButtons !== true && Array.isArray(rawButtons)
      ? buildDiscordButtonComponents(rawButtons as readonly (readonly WorldOutboundButton[])[])
      : [];
  const editPayload: Record<string, unknown> = {
    content: clipped,
    ...(req.args?.clearButtons === true
      ? { components: [] }
      : builtButtons.length > 0
        ? { components: builtButtons }
        : Array.isArray(req.args?.components)
          ? { components: req.args.components }
          : {}),
  };
  const res = await fetch(
    `${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: "PATCH",
      headers: host.authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(editPayload),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    },
  );
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    return discordActionError(
      req.action,
      `discord_edit_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: {
      channelId: targetChannel,
      messageId,
      edited: true,
      content: typeof body?.content === "string" ? body.content : clipped,
    },
  };
}

async function handleDiscordMessageDelete(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  const targetChannel = req.threadId ?? req.chatId;
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  if (!messageId) {
    return discordActionError(
      req.action,
      "missing_message_id",
      "缺少目标消息 ID，无法撤回 Discord 消息。",
      host.secrets,
    );
  }
  const res = await fetch(
    `${host.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE", headers: host.authHeaders(), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return discordActionError(
      req.action,
      `discord_delete_${res.status}`,
      discordRespMessage(body, res.status),
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { channelId: targetChannel, messageId, deleted: true },
  };
}

/** Dispatches a Discord platform-specific action to its focused handler. */
export async function callDiscordAction(
  host: DiscordActionsHost,
  req: DiscordActionRequest,
): Promise<WorldTransportActionResult> {
  try {
    switch (req.action) {
      case "reaction.add":
        return await handleDiscordReactionAdd(host, req);
      case "discord.channel.info":
        return await handleDiscordChannelInfo(host, req);
      case "commands.sync":
      case "discord.commands.sync":
        return await handleDiscordCommandsSync(host, req);
      case "interaction.ack":
      case "discord.interaction.ack":
        return await handleDiscordInteractionAck(host, req);
      case "discord.interaction.followup":
        return await handleDiscordInteractionFollowup(host, req);
      case "discord.thread.create":
        return await handleDiscordThreadCreate(host, req);
      case "message.edit":
      case "discord.message.edit":
        return await handleDiscordMessageEdit(host, req);
      case "discord.message.delete":
        return await handleDiscordMessageDelete(host, req);
      default:
        return {
          ok: false,
          action: req.action,
          errorCode: "unsupported_action",
          errorMessage: `Discord 平台暂不支持动作 ${req.action}`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      action: req.action,
      errorCode: "transport_error",
      errorMessage: sanitizeErrorText(err, host.secrets),
    };
  }
}
