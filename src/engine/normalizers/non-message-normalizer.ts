/**
 * Five-Platform Non-Message Event Normalizer (Feishu, Discord, Telegram, QQ, GitHub).
 *
 * Converts non-message platform frames (member join/leave, message recall,
 * message edit, reaction add/remove) into canonical `WorldEvent` envelopes for
 * the World Extension Runtime without touching normal message normalization paths.
 */
import { randomUUID } from "node:crypto";
import {
  buildGitHubScopeKey,
  type WorldChatKind,
  type WorldEvent,
  type WorldEventKind,
  type WorldEventSubType,
  type WorldGitHubResourceKind,
  type WorldPlatform,
} from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  firstString,
  firstTrimmedId,
  isRecord,
  omitUndefined,
} from "./shared.js";

function formatTelegramUserName(user: Record<string, unknown>): string | undefined {
  const first = asNonEmptyString(user.first_name);
  const last = asNonEmptyString(user.last_name);
  const fullName = [first, last].filter(Boolean).join(" ").trim();
  return fullName || asNonEmptyString(user.username);
}

function buildEvent(
  base: Omit<WorldEvent, "senderTrustTier" | "timestamp"> & {
    timestamp: string;
  },
): WorldEvent {
  return omitUndefined<WorldEvent>({
    ...base,
    senderTrustTier: "untrusted_member",
  });
}

function extractFeishuUpdatedText(
  event: Record<string, unknown>,
  nestedMsg: Record<string, unknown> | null,
): string | undefined {
  const candidates: unknown[] = [
    event.content,
    asRecord(event.body).content,
    nestedMsg?.content,
    asRecord(nestedMsg?.body).content,
    event.text,
    nestedMsg?.text,
  ];
  for (const raw of candidates) {
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && typeof parsed.text === "string") {
          return parsed.text;
        }
      } catch {
        // Fall back to raw string
      }
      return raw;
    }
    if (isRecord(raw) && typeof raw.text === "string") {
      return raw.text;
    }
  }
  return undefined;
}

function normalizeFeishuMessageEdit(args: {
  botId: string;
  eventType: string;
  header: Record<string, unknown>;
  event: Record<string, unknown>;
  nestedMsg: Record<string, unknown> | null;
  chatId: string;
  chatKind: WorldChatKind;
  scopeKey: string;
  chatLabel?: string;
  timestamp: string;
}): WorldEvent {
  const { botId, eventType, header, event, nestedMsg, chatId, chatKind, scopeKey, chatLabel, timestamp } = args;
  const targetMessageId = firstString(event.message_id, nestedMsg?.message_id);
  const topicId =
    chatKind === "group"
      ? firstString(event.thread_id, nestedMsg?.thread_id, event.root_id, nestedMsg?.root_id)
      : undefined;
  const editScopeKey = topicId ? `${scopeKey}/topic/${topicId}` : scopeKey;
  const sender = asRecord(event.sender);
  const senderIdObj = asRecord(sender.sender_id);
  const opObj = asRecord(event.operator_id);
  const senderId = firstString(
    senderIdObj.open_id,
    senderIdObj.user_id,
    senderIdObj.union_id,
    sender.open_id,
    sender.user_id,
    opObj.open_id,
    opObj.user_id,
    event.operator_id,
  );
  const senderLabel = firstString(sender.name, sender.user_name, event.operator_name);
  const text = extractFeishuUpdatedText(event, nestedMsg);
  const eventId =
    firstString(header.event_id, event.event_id) ??
    (targetMessageId ? `fs_edit_${targetMessageId}` : `fs_edit_${randomUUID().slice(0, 8)}`);
  return buildEvent({
    kind: "notice",
    subType: "message_edit",
    eventId,
    platform: "feishu",
    botId,
    scopeKey: editScopeKey,
    chatId,
    chatKind,
    threadId: topicId,
    chatLabel,
    senderId,
    senderLabel,
    targetMessageId,
    text,
    timestamp,
    rawMeta: { eventType },
  });
}

function normalizeFeishuNonMessage(
  botId: string,
  raw: Record<string, unknown>,
  timestamp: string,
): WorldEvent | null {
  const header = asRecord(raw.header);
  const event = isRecord(raw.event) ? raw.event : raw;
  const eventType = firstString(header.event_type, raw.event_type);
  if (!eventType) return null;

  const nestedMsg = isRecord(event.message) ? event.message : null;
  const chatId = firstString(event.chat_id, event.open_chat_id, nestedMsg?.chat_id) ?? "fs_chat";
  const chatKind: WorldChatKind =
    (firstString(event.chat_type, nestedMsg?.chat_type) ?? "group") === "p2p" ? "private" : "group";
  const scopeKey = `feishu/${botId}/${chatKind}/${chatId}`;
  const chatLabel = firstString(event.name, event.chat_name, nestedMsg?.chat_name);

  if (
    eventType === "im.chat.member.user.added_v1" ||
    eventType === "im.chat.member.user.deleted_v1"
  ) {
    const subType: WorldEventSubType =
      eventType === "im.chat.member.user.added_v1" ? "member_join" : "member_leave";
    const users = Array.isArray(event.users) ? event.users.filter(isRecord) : [];
    const primary = users[0] ?? asRecord(event.user);
    const uidObj = asRecord(primary.user_id);
    const opObj = asRecord(event.operator_id);
    const senderId = firstString(
      uidObj.open_id,
      uidObj.user_id,
      uidObj.union_id,
      primary.open_id,
      primary.user_id,
      opObj.open_id,
    );
    const senderLabel = firstString(primary.name, primary.user_name);
    const eventId =
      firstString(header.event_id, event.event_id) ?? `fs_${subType}_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "notice",
      subType,
      eventId,
      platform: "feishu",
      botId,
      scopeKey,
      chatId,
      chatKind,
      chatLabel,
      senderId,
      senderLabel,
      timestamp,
      rawMeta: { eventType, ...(users.length > 0 ? { userCount: users.length } : {}) },
    });
  }

  if (eventType === "im.message.recalled_v1") {
    const targetMessageId = firstString(event.message_id);
    const opObj = asRecord(event.operator_id);
    const senderId = firstString(opObj.open_id, opObj.user_id, event.operator_id);
    const eventId =
      firstString(header.event_id, targetMessageId) ?? `fs_recall_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "notice",
      subType: "message_recall",
      eventId,
      platform: "feishu",
      botId,
      scopeKey,
      chatId,
      chatKind,
      chatLabel,
      senderId,
      targetMessageId,
      timestamp,
      rawMeta: {
        eventType,
        ...(event.recall_type !== undefined ? { recallType: event.recall_type } : {}),
      },
    });
  }

  if (eventType === "im.message.updated_v1") {
    return normalizeFeishuMessageEdit({
      botId,
      eventType,
      header,
      event,
      nestedMsg,
      chatId,
      chatKind,
      scopeKey,
      chatLabel,
      timestamp,
    });
  }

  if (eventType === "im.message.reaction.created_v1") {
    const targetMessageId = firstString(event.message_id);
    const reactionType = asRecord(event.reaction_type);
    const reactionEmoji = firstString(
      reactionType.emoji_type,
      event.emoji_type,
      event.reaction_type,
    );
    const userIdObj = asRecord(event.user_id);
    const senderId = firstString(
      userIdObj.open_id,
      userIdObj.user_id,
      userIdObj.union_id,
      event.open_id,
      event.app_id,
    );
    const eventId =
      firstString(header.event_id, targetMessageId) ?? `fs_react_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "reaction",
      subType: "reaction_add",
      eventId,
      platform: "feishu",
      botId,
      scopeKey,
      chatId,
      chatKind,
      chatLabel,
      senderId,
      reactionEmoji,
      targetMessageId,
      timestamp,
      rawMeta: {
        eventType,
        ...(event.operator_type !== undefined ? { operatorType: event.operator_type } : {}),
      },
    });
  }

  return null;
}

function normalizeDiscordMessageEdit(args: {
  botId: string;
  raw: Record<string, unknown>;
  d: Record<string, unknown>;
  guildId?: string;
  threadId?: string;
  timestamp: string;
}): WorldEvent | null {
  const { botId, raw, d, guildId, threadId, timestamp } = args;
  const editedTs = typeof d.edited_timestamp === "string" ? d.edited_timestamp.trim() : "";
  if (!editedTs || typeof d.content !== "string") return null;
  const author = asRecord(d.author);
  if (author.bot === true || author.system === true) return null;

  const chatKind: WorldChatKind = guildId ? "group" : "private";
  const chatId = firstTrimmedId(d.channel_id, guildId) ?? "dc_channel";
  const scopeKey = threadId
    ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
    : `discord/${botId}/${chatKind}/${chatId}`;
  const targetMessageId = firstTrimmedId(d.id, d.message_id);
  const member = asRecord(d.member);
  const senderId = firstTrimmedId(author.id, d.user_id);
  const senderLabel = firstString(member.nick, author.global_name, author.username);
  const eventId = targetMessageId
    ? `dc_edit_${targetMessageId}_${editedTs}`
    : (firstTrimmedId(raw.s != null ? `dc_edit_${String(raw.s)}` : undefined) ??
      `dc_edit_${randomUUID().slice(0, 8)}`);
  return buildEvent({
    kind: "notice",
    subType: "message_edit",
    eventId,
    platform: "discord",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    chatLabel: asNonEmptyString(d.channel_name),
    senderId,
    senderLabel,
    targetMessageId,
    text: d.content,
    timestamp,
    rawMeta: { eventType: "MESSAGE_UPDATE", editedTimestamp: editedTs, ...(guildId ? { guildId } : {}) },
  });
}

function normalizeDiscordNonMessage(
  botId: string,
  raw: Record<string, unknown>,
  timestamp: string,
): WorldEvent | null {
  const t = asNonEmptyString(raw.t);
  if (!t) return null;
  const d = isRecord(raw.d) ? raw.d : raw;
  const guildId = firstTrimmedId(d.guild_id);
  const threadId = firstTrimmedId(d.thread_id, d.threadId);

  if (t === "GUILD_MEMBER_ADD" || t === "GUILD_MEMBER_REMOVE") {
    const subType: WorldEventSubType = t === "GUILD_MEMBER_ADD" ? "member_join" : "member_leave";
    const user = asRecord(d.user);
    const chatId = firstTrimmedId(d.channel_id, guildId) ?? "dc_guild";
    const scopeKey = threadId
      ? `discord/${botId}/group/${chatId}/thread/${threadId}`
      : `discord/${botId}/group/${chatId}`;
    const senderId = firstTrimmedId(user.id, d.user_id);
    const senderLabel = firstString(d.nick, user.global_name, user.username);
    const eventId =
      firstTrimmedId(d.id, raw.s != null ? `dc_${t}_${String(raw.s)}` : undefined) ??
      `dc_${subType}_${senderId ?? randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "notice",
      subType,
      eventId,
      platform: "discord",
      botId,
      scopeKey,
      chatId,
      chatKind: "group",
      threadId,
      chatLabel: asNonEmptyString(d.channel_name),
      senderId,
      senderLabel,
      timestamp,
      rawMeta: { eventType: t, ...(guildId ? { guildId } : {}) },
    });
  }

  if (t === "MESSAGE_DELETE") {
    const chatKind: WorldChatKind = guildId ? "group" : "private";
    const chatId = firstTrimmedId(d.channel_id, guildId) ?? "dc_channel";
    const scopeKey = threadId
      ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
      : `discord/${botId}/${chatKind}/${chatId}`;
    const targetMessageId = firstTrimmedId(d.id, d.message_id);
    const eventId =
      targetMessageId ? `dc_del_${targetMessageId}` : `dc_del_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "notice",
      subType: "message_recall",
      eventId,
      platform: "discord",
      botId,
      scopeKey,
      chatId,
      chatKind,
      threadId,
      chatLabel: asNonEmptyString(d.channel_name),
      targetMessageId,
      timestamp,
      rawMeta: { eventType: t, ...(guildId ? { guildId } : {}) },
    });
  }

  if (t === "MESSAGE_UPDATE") {
    return normalizeDiscordMessageEdit({ botId, raw, d, guildId, threadId, timestamp });
  }

  if (t === "MESSAGE_REACTION_ADD") {
    const chatKind: WorldChatKind = guildId ? "group" : "private";
    const chatId = firstTrimmedId(d.channel_id, guildId) ?? "dc_channel";
    const scopeKey = threadId
      ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
      : `discord/${botId}/${chatKind}/${chatId}`;
    const targetMessageId = firstTrimmedId(d.message_id);
    const emoji = asRecord(d.emoji);
    const reactionEmoji = firstString(emoji.name, emoji.id);
    const member = asRecord(d.member);
    const memberUser = asRecord(member.user);
    const senderId = firstTrimmedId(d.user_id, memberUser.id);
    const senderLabel = firstString(member.nick, memberUser.global_name, memberUser.username);
    const eventId =
      firstTrimmedId(
        raw.s != null ? `dc_react_${String(raw.s)}` : undefined,
        targetMessageId && senderId ? `dc_react_${targetMessageId}_${senderId}` : undefined,
      ) ?? `dc_react_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "reaction",
      subType: "reaction_add",
      eventId,
      platform: "discord",
      botId,
      scopeKey,
      chatId,
      chatKind,
      threadId,
      chatLabel: asNonEmptyString(d.channel_name),
      senderId,
      senderLabel,
      reactionEmoji,
      targetMessageId,
      timestamp,
      rawMeta: { eventType: t, ...(guildId ? { guildId } : {}) },
    });
  }

  return null;
}

function extractTelegramReactionEmoji(list: readonly unknown[]): string | undefined {
  for (const item of list) {
    if (!isRecord(item)) continue;
    const val = firstString(item.emoji, item.custom_emoji_id);
    if (val) return val;
  }
  return undefined;
}

function normalizeTelegramMessageEdit(args: {
  botId: string;
  raw: Record<string, unknown>;
  editedMsg: Record<string, unknown>;
  isEditedChannelPost: boolean;
  timestamp: string;
}): WorldEvent {
  const { botId, raw, editedMsg, isEditedChannelPost, timestamp } = args;
  const chat = asRecord(editedMsg.chat);
  const chatKind: WorldChatKind =
    (asNonEmptyString(chat.type) ?? "group") === "private" ? "private" : "group";
  const chatId = firstTrimmedId(chat.id) ?? "0";
  const threadId = firstTrimmedId(editedMsg.message_thread_id, editedMsg.messageThreadId);
  const scopeKey = threadId
    ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
    : `telegram/${botId}/${chatKind}/${chatId}`;
  const targetMessageId = firstTrimmedId(editedMsg.message_id);
  const text =
    typeof editedMsg.text === "string"
      ? editedMsg.text
      : typeof editedMsg.caption === "string"
        ? editedMsg.caption
        : "";
  const from = asRecord(editedMsg.from);
  const senderChat = asRecord(editedMsg.sender_chat);
  const senderId = firstTrimmedId(from.id, senderChat.id);
  const senderLabel = formatTelegramUserName(from) ?? asNonEmptyString(senderChat.title);
  const editDate = firstTrimmedId(editedMsg.edit_date) ?? "";
  const idSeed = firstTrimmedId(raw.update_id, editedMsg.message_id) ?? randomUUID().slice(0, 8);
  const eventId = `tg_edit_${idSeed}_${editDate}`;
  return buildEvent({
    kind: "notice",
    subType: "message_edit",
    eventId,
    platform: "telegram",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    chatLabel: asNonEmptyString(chat.title),
    senderId,
    senderLabel,
    targetMessageId,
    text,
    timestamp,
    rawMeta: {
      eventType: isEditedChannelPost ? "edited_channel_post" : "edited_message",
      ...(editDate ? { editDate } : {}),
    },
  });
}

function normalizeTelegramNonMessage(
  botId: string,
  raw: Record<string, unknown>,
  timestamp: string,
): WorldEvent | null {
  if (isRecord(raw.message_reaction)) {
    const mr = raw.message_reaction;
    const chat = asRecord(mr.chat);
    const chatKind: WorldChatKind =
      (asNonEmptyString(chat.type) ?? "group") === "private" ? "private" : "group";
    const chatId = firstTrimmedId(chat.id) ?? "0";
    const scopeKey = `telegram/${botId}/${chatKind}/${chatId}`;
    const targetMessageId = firstTrimmedId(mr.message_id);
    const newList = Array.isArray(mr.new_reaction) ? mr.new_reaction : [];
    const oldList = Array.isArray(mr.old_reaction) ? mr.old_reaction : [];
    const isRemove = newList.length === 0 && oldList.length > 0;
    const subType: WorldEventSubType = isRemove ? "reaction_remove" : "reaction_add";
    const reactionEmoji =
      extractTelegramReactionEmoji(isRemove ? oldList : newList) ?? firstString(mr.emoji);
    const user = asRecord(mr.user);
    const actorChat = asRecord(mr.actor_chat);
    const senderId = firstTrimmedId(user.id, actorChat.id);
    const senderLabel = formatTelegramUserName(user) ?? asNonEmptyString(actorChat.title);
    const eventId =
      firstTrimmedId(
        raw.update_id != null ? `tg_upd_${String(raw.update_id)}` : undefined,
        targetMessageId ? `tg_react_${targetMessageId}` : undefined,
      ) ?? `tg_react_${randomUUID().slice(0, 8)}`;
    return buildEvent({
      kind: "reaction",
      subType,
      eventId,
      platform: "telegram",
      botId,
      scopeKey,
      chatId,
      chatKind,
      chatLabel: asNonEmptyString(chat.title),
      senderId,
      senderLabel,
      reactionEmoji,
      targetMessageId,
      timestamp,
      rawMeta: { eventType: "message_reaction" },
    });
  }

  const isEditedChannelPost = isRecord(raw.edited_channel_post);
  const editedMsg = isRecord(raw.edited_message)
    ? raw.edited_message
    : isEditedChannelPost
      ? (raw.edited_channel_post as Record<string, unknown>)
      : null;
  if (editedMsg) {
    return normalizeTelegramMessageEdit({
      botId,
      raw,
      editedMsg,
      isEditedChannelPost,
      timestamp,
    });
  }

  const msg = isRecord(raw.message) ? raw.message : raw;
  const newMembers = Array.isArray(msg.new_chat_members)
    ? msg.new_chat_members.filter(isRecord)
    : [];
  const leftMember = isRecord(msg.left_chat_member) ? msg.left_chat_member : null;
  if (newMembers.length === 0 && !leftMember) return null;

  const isJoin = newMembers.length > 0;
  const subType: WorldEventSubType = isJoin ? "member_join" : "member_leave";
  const targetUser = isJoin ? newMembers[0]! : leftMember!;
  const chat = asRecord(msg.chat);
  const chatKind: WorldChatKind =
    (asNonEmptyString(chat.type) ?? "group") === "private" ? "private" : "group";
  const chatId = firstTrimmedId(chat.id) ?? "0";
  const threadId = firstTrimmedId(msg.message_thread_id, msg.messageThreadId);
  const scopeKey = threadId
    ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
    : `telegram/${botId}/${chatKind}/${chatId}`;
  const eventId =
    firstTrimmedId(
      raw.update_id != null ? `tg_upd_${String(raw.update_id)}` : undefined,
      msg.message_id != null ? `tg_msg_${String(msg.message_id)}` : undefined,
    ) ?? `tg_${subType}_${randomUUID().slice(0, 8)}`;

  return buildEvent({
    kind: "notice",
    subType,
    eventId,
    platform: "telegram",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    chatLabel: asNonEmptyString(chat.title),
    senderId: firstTrimmedId(targetUser.id),
    senderLabel: formatTelegramUserName(targetUser),
    timestamp,
    rawMeta: {
      eventType: isJoin ? "new_chat_members" : "left_chat_member",
      ...(isJoin ? { memberCount: newMembers.length } : {}),
    },
  });
}

function resolveQqNoticeSubType(
  t: string | undefined,
  noticeType: string | undefined,
): WorldEventSubType | null {
  if (t === "GROUP_ADD_ROBOT" || t === "GROUP_MEMBER_ADD" || noticeType === "group_increase") {
    return "member_join";
  }
  if (t === "GROUP_DEL_ROBOT" || t === "GROUP_MEMBER_REMOVE" || noticeType === "group_decrease") {
    return "member_leave";
  }
  if (t === "GROUP_MSG_RECALL" || noticeType === "group_recall") {
    return "message_recall";
  }
  return null;
}

function normalizeQqNonMessage(
  botId: string,
  raw: Record<string, unknown>,
  timestamp: string,
): WorldEvent | null {
  const t = asNonEmptyString(raw.t);
  const d = isRecord(raw.d) ? raw.d : raw;
  const noticeType = firstString(raw.notice_type, d.notice_type);
  const subType = resolveQqNoticeSubType(t, noticeType);
  if (!subType) return null;

  const chatId = firstTrimmedId(d.group_openid, d.group_id, raw.group_id) ?? "qq_group";
  const scopeKey = `qq/${botId}/group/${chatId}`;
  const author = asRecord(d.author);
  const senderId = firstTrimmedId(
    d.op_member_openid,
    d.member_openid,
    d.user_openid,
    d.user_id,
    raw.user_id,
    author.member_openid,
    author.id,
  );
  const senderLabel = firstString(d.nickname, d.username, author.username, author.nick);
  const targetMessageId =
    subType === "message_recall"
      ? firstTrimmedId(d.message_id, d.msg_id, raw.message_id)
      : undefined;
  const eventType = t ?? noticeType ?? subType;
  const eventId =
    firstTrimmedId(
      d.id,
      raw.s != null ? `qq_${eventType}_${String(raw.s)}` : undefined,
      targetMessageId ? `qq_recall_${targetMessageId}` : undefined,
    ) ?? `qq_${subType}_${randomUUID().slice(0, 8)}`;

  return buildEvent({
    kind: "notice" as WorldEventKind,
    subType,
    eventId,
    platform: "qq",
    botId,
    scopeKey,
    chatId,
    chatKind: "group",
    chatLabel: firstString(d.group_name, raw.group_name),
    senderId,
    senderLabel,
    targetMessageId,
    timestamp,
    rawMeta: { eventType },
  });
}

function extractGitHubIssueNumber(raw: Record<string, unknown>, comment: Record<string, unknown>): number | null {
  const issueObj = asRecord(raw.issue);
  const prObj = asRecord(raw.pull_request);
  const direct = firstTrimmedId(issueObj.number, prObj.number, raw.number);
  if (direct && /^\d+$/.test(direct)) {
    const n = Number(direct);
    if (Number.isInteger(n) && n > 0) return n;
  }
  for (const url of [comment.issue_url, comment.html_url]) {
    if (typeof url !== "string") continue;
    const m = /\/(?:issues|pulls|pull)\/(\d+)(?:[/?#]|$)/.exec(url);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

function normalizeGitHubNonMessage(
  botId: string,
  raw: Record<string, unknown>,
  timestamp: string,
): WorldEvent | null {
  const action = asNonEmptyString(raw.action)?.toLowerCase();
  if (action !== "edited" || !isRecord(raw.comment)) return null;

  const comment = raw.comment;
  const targetMessageId = firstTrimmedId(comment.id);
  if (!targetMessageId) return null;

  const repoObj = asRecord(raw.repository);
  const fullName = asNonEmptyString(repoObj.full_name);
  const slashParts = fullName ? fullName.split("/").filter(Boolean) : [];
  const owner =
    (slashParts.length === 2 ? slashParts[0] : undefined) ??
    firstString(asRecord(repoObj.owner).login, raw.owner);
  const repo =
    (slashParts.length === 2 ? slashParts[1] : undefined) ??
    firstString(repoObj.name, raw.repo);
  const issueObj = asRecord(raw.issue);
  const issueNumber = extractGitHubIssueNumber(raw, comment);
  const isPullRequest = Boolean(
    issueObj.pull_request ||
      isRecord(raw.pull_request) ||
      raw.isPullRequest === true ||
      (typeof comment.html_url === "string" && /\/pull\/\d+/i.test(comment.html_url)),
  );
  const resourceKind: WorldGitHubResourceKind =
    raw.resourceKind === "discussion" ? "discussion" : isPullRequest ? "pr" : "issue";
  const chatId = owner && repo ? `${owner}/${repo}` : "github/repo";
  const scopeKey =
    owner && repo && issueNumber !== null
      ? buildGitHubScopeKey({ botId, owner, repo, resourceKind, number: issueNumber })
      : `github/${botId}/group/${chatId}`;

  const user = isRecord(comment.user) ? comment.user : asRecord(raw.sender);
  const senderLabel = firstString(user.login, user.name);
  const senderId = firstTrimmedId(user.id, senderLabel);
  const updatedAt = asNonEmptyString(comment.updated_at) ?? "";
  const text = typeof comment.body === "string" ? comment.body : "";
  const eventId = `gh_edit_${targetMessageId}_${updatedAt}`;

  return buildEvent({
    kind: "notice",
    subType: "message_edit",
    eventId,
    platform: "github",
    botId,
    scopeKey,
    chatId,
    chatKind: "group",
    threadId: issueNumber !== null ? String(issueNumber) : undefined,
    chatLabel: chatId,
    senderId,
    senderLabel,
    targetMessageId,
    text,
    timestamp,
    rawMeta: {
      eventType: firstString(raw.event) ?? "issue_comment",
      action: "edited",
      resourceKind,
      ...(updatedAt ? { updatedAt } : {}),
    },
  });
}

/**
 * Normalizes a non-message platform event frame (notice / reaction) into a canonical
 * `WorldEvent`. Returns `null` cleanly for normal user chat messages or unknown frames.
 */
export function normalizeNonMessageFrame(
  platform: WorldPlatform,
  botId: string,
  frame: unknown,
  nowIso?: string,
): WorldEvent | null {
  if (!isRecord(frame)) return null;
  const resolvedBotId = botId.trim() || "default";
  const timestamp = nowIso ?? new Date().toISOString();
  switch (platform) {
    case "feishu":
      return normalizeFeishuNonMessage(resolvedBotId, frame, timestamp);
    case "discord":
      return normalizeDiscordNonMessage(resolvedBotId, frame, timestamp);
    case "telegram":
      return normalizeTelegramNonMessage(resolvedBotId, frame, timestamp);
    case "qq":
      return normalizeQqNonMessage(resolvedBotId, frame, timestamp);
    case "github":
      return normalizeGitHubNonMessage(resolvedBotId, frame, timestamp);
    default:
      return null;
  }
}
