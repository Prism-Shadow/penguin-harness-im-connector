/**
 * Telegram Outbound & Platform Actions Module:
 * - `sendMessage` (HTML + HTTP 400 plain-text fallback + `inline_keyboard` + 4096-char chunking)
 * - Multipart uploads (`sendPhoto` / `sendDocument`) & `sendChatAction` (typing)
 * - `interaction.ack` / `telegram.callback.answer`, `message.edit` / `telegram.message.edit`,
 *   `telegram.chat.info`, `telegram.topic.create`, `telegram.message.delete`, `reaction.add`
 *
 * ZERO imports from `./telegram-transport.js` or `./telegram-polling.js`.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldOutboundButton,
} from "../../shared/vocabulary.js";
import {
  guessMimeType,
  isAbortError,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  type WorldTransportActionResult,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
} from "../types.js";
import {
  splitTelegramMessage,
  TELEGRAM_DEFAULT_CHUNK_LIMIT,
  TELEGRAM_MAX_TEXT_CHARS,
  telegramHtmlOf,
} from "./telegram-html.js";
import { sanitizeTelegramCommands } from "../command-sync-helpers.js";

const TRANSFER_TIMEOUT_MS = 60_000;

function tgActionFail(
  action: string,
  errorCode: string,
  errorMessage: string,
  secrets: string[],
): WorldTransportActionResult {
  return { ok: false, action, errorCode, errorMessage: redactSecrets(errorMessage, secrets) };
}

export interface TelegramEnvelope<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export interface TelegramActionsHost {
  readonly botId: string;
  readonly botToken: string;
  readonly secrets: string[];
  readonly topicNameCache: Map<string, string>;
  getSelfId(): string | null;
  setSelfIdentity(id?: string, username?: string): void;
  methodUrl(method: string): string;
  callMethod<T>(
    method: string,
    payload?: Record<string, unknown>,
    opts?: { httpMethod?: "GET" | "POST"; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; result?: T; errorCode?: number; description?: string }>;
}

export function wireChatId(chatId: string): number | string {
  const trimmed = chatId.trim();
  const n = Number(trimmed);
  return trimmed !== "" && Number.isSafeInteger(n) ? n : trimmed;
}

export function parseOptionalInt(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const n = Number(val.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

export async function sendTelegramTyping(
  host: TelegramActionsHost,
  req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
  },
): Promise<void> {
  if (!host.botToken) return;
  const chatIdWire = wireChatId(req.chatId);
  const threadIdNum = parseOptionalInt(req.threadId);
  try {
    await host.callMethod(
      "sendChatAction",
      {
        chat_id: chatIdWire,
        action: "typing",
        ...(threadIdNum !== undefined ? { message_thread_id: threadIdNum } : {}),
      },
      { timeoutMs: 5_000 },
    );
  } catch {
    // Best-effort typing indicator
  }
}

function buildTelegramInlineKeyboard(
  buttons: unknown,
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
  if (!Array.isArray(buttons) || buttons.length === 0) return undefined;
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const row of buttons) {
    if (!Array.isArray(row)) continue;
    const mapped: Array<{ text: string; callback_data: string }> = [];
    for (const btn of row) {
      if (!btn || typeof btn !== "object") continue;
      const rec = btn as { label?: unknown; callbackData?: unknown };
      const text = typeof rec.label === "string" ? rec.label : "";
      const cb = typeof rec.callbackData === "string" ? rec.callbackData : "";
      if (text && cb) mapped.push({ text, callback_data: cb.slice(0, 64) });
    }
    if (mapped.length > 0) rows.push(mapped);
  }
  return rows.length > 0 ? { inline_keyboard: rows } : undefined;
}

async function sendFormattedTextChunk(
  host: TelegramActionsHost,
  args: {
    chatIdWire: number | string;
    text: string;
    markdown: boolean;
    threadIdNum?: number;
    replyToNum?: number;
    buttons?: WorldOutboundButton[][];
  },
): Promise<{
  ok: boolean;
  status: number;
  result?: { message_id?: number };
  errorCode?: number;
  description?: string;
}> {
  const replyMarkup = buildTelegramInlineKeyboard(args.buttons);
  const basePayload = {
    chat_id: args.chatIdWire,
    ...(args.threadIdNum !== undefined ? { message_thread_id: args.threadIdNum } : {}),
    ...(args.replyToNum !== undefined ? { reply_to_message_id: args.replyToNum } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };

  if (args.markdown) {
    let renderedHtml = "";
    try {
      renderedHtml = telegramHtmlOf(args.text);
    } catch {
      renderedHtml = "";
    }
    if (renderedHtml && renderedHtml.length <= TELEGRAM_MAX_TEXT_CHARS) {
      const htmlRes = await host.callMethod<{ message_id?: number }>("sendMessage", {
        ...basePayload,
        text: renderedHtml,
        parse_mode: "HTML",
      });
      if (htmlRes.ok) return htmlRes;
      if (htmlRes.status !== 400 && htmlRes.errorCode !== 400) {
        return htmlRes;
      }
    }
  }

  return host.callMethod<{ message_id?: number }>("sendMessage", {
    ...basePayload,
    text: args.text.slice(0, TELEGRAM_MAX_TEXT_CHARS),
  });
}

export async function sendTelegramMessage(
  host: TelegramActionsHost,
  req: WorldTransportOutboundRequest,
): Promise<WorldTransportOutboundResult> {
  const chatIdWire = wireChatId(req.chatId);
  const threadIdNum = parseOptionalInt(req.threadId);
  const replyToNum = req.mode === "reply" ? parseOptionalInt(req.replyToMessageId) : undefined;
  const sentAttachments: WorldHistoryAttachment[] = [];
  let lastMessageId: string | undefined;

  try {
    if (req.attachments && req.attachments.length > 0) {
      for (const att of req.attachments) {
        const bytes = await fs.readFile(att.filePath);
        const fileName = sanitizeFileName(
          att.fileName ?? path.basename(att.filePath),
          "upload.bin",
        );
        const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
        const method = att.kind === "image" ? "sendPhoto" : "sendDocument";
        const field = att.kind === "image" ? "photo" : "document";

        const form = new FormData();
        form.append("chat_id", String(chatIdWire));
        if (threadIdNum !== undefined) form.append("message_thread_id", String(threadIdNum));
        if (replyToNum !== undefined) form.append("reply_to_message_id", String(replyToNum));
        form.append(field, new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);

        const res = await fetch(host.methodUrl(method), {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
        });
        const parsed = (await res.json().catch(() => null)) as TelegramEnvelope<{
          message_id?: number;
        }> | null;
        if (!res.ok || !parsed?.ok) {
          return {
            ok: false,
            errorCode: `telegram_${method}_${parsed?.error_code ?? res.status}`,
            errorMessage: redactSecrets(
              parsed?.description ?? `Telegram 附件发送失败 (HTTP ${res.status})`,
              host.secrets,
            ),
          };
        }
        if (parsed.result?.message_id !== undefined) {
          lastMessageId = String(parsed.result.message_id);
        }
        sentAttachments.push({
          kind: att.kind,
          label: fileName,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
        });
      }
    }

    if (req.text.trim() !== "") {
      const chunks = splitTelegramMessage(req.text, TELEGRAM_DEFAULT_CHUNK_LIMIT);
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]!;
        const isLast = idx === chunks.length - 1;
        const res = await sendFormattedTextChunk(host, {
          chatIdWire,
          text: chunk,
          markdown: req.markdown !== false,
          ...(threadIdNum !== undefined ? { threadIdNum } : {}),
          ...(idx === 0 && replyToNum !== undefined ? { replyToNum } : {}),
          ...(isLast && req.buttons && req.buttons.length > 0 ? { buttons: req.buttons } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            errorCode: `telegram_send_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `Telegram 消息发送失败 (HTTP ${res.status})`,
              host.secrets,
            ),
          };
        }
        if (res.result?.message_id !== undefined) {
          lastMessageId = String(res.result.message_id);
        }
      }
    }

    return {
      ok: true,
      ...(lastMessageId ? { remoteMessageId: lastMessageId } : {}),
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

interface TelegramActionRequest {
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

async function handleTelegramChatInfo(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const chatIdWire = wireChatId(req.chatId);
  const chatRes = await host.callMethod<Record<string, unknown>>("getChat", {
    chat_id: chatIdWire,
  });
  if (!chatRes.ok || !chatRes.result) {
    return tgActionFail(
      req.action,
      `telegram_chat_info_${chatRes.errorCode ?? chatRes.status}`,
      chatRes.description ?? `查询 Telegram 聊天信息失败 (HTTP ${chatRes.status})`,
      host.secrets,
    );
  }
  let botMember: Record<string, unknown> | undefined;
  let selfIdNum = parseOptionalInt(host.getSelfId() ?? undefined);
  if (selfIdNum === undefined) {
    const me = await host
      .callMethod<{ id?: number; username?: string }>("getMe", undefined, { httpMethod: "GET" })
      .catch(() => null);
    if (me?.ok && me.result?.id !== undefined) {
      host.setSelfIdentity(
        String(me.result.id),
        typeof me.result.username === "string" ? me.result.username : undefined,
      );
      selfIdNum = me.result.id;
    }
  }
  if (selfIdNum !== undefined) {
    const memRes = await host
      .callMethod<Record<string, unknown>>("getChatMember", {
        chat_id: chatIdWire,
        user_id: selfIdNum,
      })
      .catch(() => null);
    if (memRes?.ok && memRes.result) {
      botMember = memRes.result;
    }
  }
  const chatObj = chatRes.result;
  return {
    ok: true,
    action: req.action,
    result: {
      chatId: String(chatObj.id ?? req.chatId),
      type: typeof chatObj.type === "string" ? chatObj.type : req.chatKind,
      ...(typeof chatObj.title === "string" ? { title: chatObj.title } : {}),
      ...(typeof chatObj.username === "string" ? { username: chatObj.username } : {}),
      isForum: Boolean(chatObj.is_forum),
      ...(botMember
        ? {
            botStatus: typeof botMember.status === "string" ? botMember.status : undefined,
            canManageTopics: Boolean(botMember.can_manage_topics),
            canDeleteMessages: Boolean(botMember.can_delete_messages),
            canManageChat: Boolean(botMember.can_manage_chat),
            canPinMessages: Boolean(botMember.can_pin_messages),
          }
        : {}),
      scopeKey: req.scopeKey,
    },
  };
}

async function handleTelegramTopicCreate(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const name = String(req.args?.name ?? req.args?.title ?? "新话题").trim() || "新话题";
  const res = await host.callMethod<Record<string, unknown>>("createForumTopic", {
    chat_id: wireChatId(req.chatId),
    name: name.slice(0, 128),
  });
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_topic_${res.errorCode ?? res.status}`,
      res.description ?? `创建 Telegram Forum 话题失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  const createdThreadId =
    res.result?.message_thread_id !== undefined && res.result?.message_thread_id !== null
      ? String(res.result.message_thread_id)
      : undefined;
  const resolvedName = typeof res.result?.name === "string" ? res.result.name : name;
  if (createdThreadId) {
    host.topicNameCache.set(`${req.chatId}:${createdThreadId}`, resolvedName);
  }
  return {
    ok: true,
    action: req.action,
    result: {
      ...(res.result ?? { name: resolvedName }),
      ...(createdThreadId
        ? {
            threadId: createdThreadId,
            scopeKey: `telegram/${host.botId}/group/${req.chatId}/topic/${createdThreadId}`,
          }
        : {}),
    },
  };
}

async function handleTelegramCallbackAnswer(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const callbackQueryId = String(
    req.args?.callbackQueryId ?? req.args?.callback_query_id ?? req.eventId ?? "",
  ).trim();
  if (!callbackQueryId) {
    return tgActionFail(
      req.action,
      "missing_callback_query_id",
      "缺少 callbackQueryId，无法应答 Telegram 内联按钮回调。",
      host.secrets,
    );
  }
  const rawText = typeof req.args?.text === "string" ? req.args.text : typeof req.args?.content === "string" ? req.args.content : undefined;
  const text = rawText?.trim();
  const showAlert = req.args?.showAlert === true || req.args?.show_alert === true;
  const res = await host.callMethod<unknown>("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: text.slice(0, 200) } : {}),
    ...(showAlert ? { show_alert: true } : {}),
  });
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_callback_${res.errorCode ?? res.status}`,
      res.description ?? `应答 Telegram 回调失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { callbackQueryId, answered: true },
  };
}

async function handleTelegramMessageEdit(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
  const text = String(req.args?.text ?? req.args?.content ?? "").trim();
  if (messageId === undefined) {
    return tgActionFail(
      req.action,
      "missing_message_id",
      "缺少有效的 Telegram 数字消息 ID，无法编辑消息。",
      host.secrets,
    );
  }
  if (!text) {
    return tgActionFail(
      req.action,
      "missing_content",
      "缺少修改后的消息内容（text / content）。",
      host.secrets,
    );
  }
  const chatIdWire = wireChatId(req.chatId);
  const editMarkup =
    req.args?.clearButtons === true
      ? { inline_keyboard: [] }
      : buildTelegramInlineKeyboard(req.args?.buttons);
  const editExtra: Record<string, unknown> = editMarkup ? { reply_markup: editMarkup } : {};
  let htmlText = "";
  try {
    htmlText = telegramHtmlOf(text);
  } catch {
    htmlText = "";
  }
  let res = htmlText
    ? await host.callMethod<Record<string, unknown>>("editMessageText", {
        chat_id: chatIdWire,
        message_id: messageId,
        text: htmlText.slice(0, TELEGRAM_MAX_TEXT_CHARS),
        parse_mode: "HTML",
        ...editExtra,
      })
    : null;
  if (!res || (!res.ok && (res.status === 400 || res.errorCode === 400))) {
    res = await host.callMethod<Record<string, unknown>>("editMessageText", {
      chat_id: chatIdWire,
      message_id: messageId,
      text: text.slice(0, TELEGRAM_MAX_TEXT_CHARS),
      ...editExtra,
    });
  }
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_edit_${res.errorCode ?? res.status}`,
      res.description ?? `编辑 Telegram 消息失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { chatId: req.chatId, messageId, edited: true, text },
  };
}

async function handleTelegramMessageDelete(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
  if (messageId === undefined) {
    return tgActionFail(
      req.action,
      "missing_message_id",
      "缺少有效的 Telegram 数字消息 ID，无法撤回消息。",
      host.secrets,
    );
  }
  const res = await host.callMethod<unknown>("deleteMessage", {
    chat_id: wireChatId(req.chatId),
    message_id: messageId,
  });
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_delete_${res.errorCode ?? res.status}`,
      res.description ?? `撤回 Telegram 消息失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { chatId: req.chatId, messageId, deleted: true },
  };
}

async function handleTelegramReactionAdd(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
  const emoji = String(req.args?.emoji ?? "👍").trim();
  if (messageId === undefined) {
    return tgActionFail(
      req.action,
      "missing_message_id",
      "缺少有效的 Telegram 数字消息 ID，无法添加表情回应。",
      host.secrets,
    );
  }
  const res = await host.callMethod<unknown>("setMessageReaction", {
    chat_id: wireChatId(req.chatId),
    message_id: messageId,
    reaction: [{ type: "emoji", emoji }],
  });
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_reaction_${res.errorCode ?? res.status}`,
      res.description ?? `Telegram 表情回应失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: { messageId, emoji, ok: true },
  };
}

async function handleTelegramCommandsSync(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  const commands = sanitizeTelegramCommands(req.args?.commands);
  const res = await host.callMethod<unknown>("setMyCommands", { commands });
  if (!res.ok) {
    return tgActionFail(
      req.action,
      `telegram_commands_sync_${res.errorCode ?? res.status}`,
      res.description ?? `同步 Telegram 指令菜单失败 (HTTP ${res.status})`,
      host.secrets,
    );
  }
  return {
    ok: true,
    action: req.action,
    result: {
      syncedCount: commands.length,
      commands: commands.map((c) => c.command),
    },
  };
}

/** Dispatches a Telegram platform-specific action to its focused handler. */
export async function callTelegramAction(
  host: TelegramActionsHost,
  req: TelegramActionRequest,
): Promise<WorldTransportActionResult> {
  try {
    switch (req.action) {
      case "commands.sync":
      case "telegram.commands.sync":
        return await handleTelegramCommandsSync(host, req);
      case "telegram.chat.info":
        return await handleTelegramChatInfo(host, req);
      case "telegram.topic.create":
        return await handleTelegramTopicCreate(host, req);
      case "interaction.ack":
      case "telegram.callback.answer":
        return await handleTelegramCallbackAnswer(host, req);
      case "message.edit":
      case "telegram.message.edit":
        return await handleTelegramMessageEdit(host, req);
      case "telegram.message.delete":
        return await handleTelegramMessageDelete(host, req);
      case "reaction.add":
        return await handleTelegramReactionAdd(host, req);
      default:
        return {
          ok: false,
          action: req.action,
          errorCode: "unsupported_action",
          errorMessage: `Telegram 平台暂不支持动作 ${req.action}`,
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
