/**
 * Bounded Per-Scope Message Quote Reference Index & Inbound Quote Enricher.
 *
 * Responsibilities:
 * - Maps platform-assigned outbound message IDs (including per-image/per-attachment
 *   QQ `message_id` / `msg_idx`) and inbound message IDs to compact quote metadata
 *   (`{ id, senderName, text, attachments }`).
 * - Strictly honors Contract 2 (`retainHistory: false` performs ZERO disk writes):
 *   keeps a bounded in-memory ring (max 250 refs/scope) scoped to the `MessagingHistory`
 *   instance, with SQLite `findByEventId` fallback when local retention is enabled.
 * - Enriches ID-only `quotedMessage` references (e.g. QQ `message_reference` /
 *   `ref_msg_idx`) before building the Agent inbound envelope.
 */
import type { MessagingHistory } from "../storage/index.js";
import type { WorldQuotedMessage } from "../shared/vocabulary.js";
import type { NormalizedFrame } from "./frame-normalizers.js";

const MAX_QUOTE_REFS_PER_SCOPE = 250;

export interface MessageQuoteRefEntry {
  id: string;
  senderName?: string;
  text: string;
  attachments?: string[];
}

const quoteIndexByHistory = new WeakMap<
  MessagingHistory,
  Map<string, Map<string, MessageQuoteRefEntry>>
>();

function getScopeRefMap(
  history: MessagingHistory,
  scopeKey: string,
  create: boolean,
): Map<string, MessageQuoteRefEntry> | null {
  let byScope = quoteIndexByHistory.get(history);
  if (!byScope) {
    if (!create) return null;
    byScope = new Map();
    quoteIndexByHistory.set(history, byScope);
  }
  let refs = byScope.get(scopeKey);
  if (!refs) {
    if (!create) return null;
    refs = new Map();
    byScope.set(scopeKey, refs);
  }
  return refs;
}

/** Records one or more lookup keys (`messageId`, `msgIdx`, etc.) into the bounded in-memory scope index. */
export function recordMessageQuoteRef(
  history: MessagingHistory,
  scopeKey: string,
  keys: ReadonlyArray<string | undefined>,
  entry: MessageQuoteRefEntry,
): void {
  const validKeys = [...new Set(keys.map((k) => k?.trim()).filter((k): k is string => Boolean(k)))];
  if (validKeys.length === 0) return;
  const refs = getScopeRefMap(history, scopeKey, true)!;
  const normalized: MessageQuoteRefEntry = {
    id: entry.id,
    ...(entry.senderName?.trim() ? { senderName: entry.senderName.trim().slice(0, 80) } : {}),
    text: entry.text.trim().slice(0, 500),
    ...(entry.attachments && entry.attachments.length > 0
      ? { attachments: entry.attachments.slice(0, 8) }
      : {}),
  };
  for (const key of validKeys) {
    refs.delete(key);
    refs.set(key, normalized);
  }
  while (refs.size > MAX_QUOTE_REFS_PER_SCOPE) {
    const oldest = refs.keys().next().value;
    if (oldest === undefined) break;
    refs.delete(oldest);
  }
}

/** Records an inbound message's `eventId` and optional `metadata.msgIdx` into the in-memory quote index. */
export function recordInboundMessageQuoteRef(
  history: MessagingHistory,
  scopeKey: string,
  frame: NormalizedFrame,
): void {
  const msgIdx =
    typeof frame.metadata?.msgIdx === "string" && frame.metadata.msgIdx.trim()
      ? frame.metadata.msgIdx.trim()
      : undefined;
  const attNames = frame.historyAttachments
    .map((a) => a.fileName?.trim() || a.label?.trim() || "")
    .filter((s) => s.length > 0);
  if (!frame.text.trim() && attNames.length === 0) return;
  recordMessageQuoteRef(history, scopeKey, [frame.eventId, msgIdx], {
    id: frame.eventId,
    ...(frame.senderLabel?.trim() ? { senderName: frame.senderLabel.trim() } : {}),
    text: frame.text,
    ...(attNames.length > 0 ? { attachments: attNames } : {}),
  });
}

/** Resolves a quoted message by candidate IDs (`messageId`, `msgIdx`) from memory first, then SQLite history. */
export function lookupMessageQuoteRef(
  history: MessagingHistory,
  scopeKey: string,
  lookupIds: ReadonlyArray<string | undefined>,
): MessageQuoteRefEntry | null {
  const candidates = [...new Set(lookupIds.map((k) => k?.trim()).filter((k): k is string => Boolean(k)))];
  if (candidates.length === 0) return null;

  const refs = getScopeRefMap(history, scopeKey, false);
  if (refs) {
    for (const key of candidates) {
      const hit = refs.get(key);
      if (hit) return hit;
    }
  }

  if (typeof history.findByEventId === "function") {
    for (const key of candidates) {
      const row = history.findByEventId(scopeKey, key);
      if (!row) continue;
      const attNames = (row.attachments ?? [])
        .map((a) => a.fileName?.trim() || a.label?.trim() || "")
        .filter((s) => s.length > 0);
      return {
        id: row.eventId,
        ...(row.senderLabel ? { senderName: row.senderLabel } : {}),
        text: row.body,
        ...(attNames.length > 0 ? { attachments: attNames } : {}),
      };
    }
  }

  return null;
}

/** Enriches a frame's `quotedMessage` with missing text/sender/attachments from the local quote index. */
export function enrichFrameQuotedMessage(
  history: MessagingHistory,
  scopeKey: string,
  frame: NormalizedFrame,
): NormalizedFrame {
  const q = frame.quotedMessage;
  if (!q) return frame;
  const hasText = q.text.trim().length > 0;
  const hasAttachments = Array.isArray(q.attachments) && q.attachments.length > 0;
  if (hasText && hasAttachments && q.senderName) return frame;

  const hit = lookupMessageQuoteRef(history, scopeKey, [q.id, q.msgIdx]);
  if (!hit) return frame;

  const enriched: WorldQuotedMessage = {
    ...(q.id ? { id: q.id } : hit.id ? { id: hit.id } : {}),
    ...(q.msgIdx ? { msgIdx: q.msgIdx } : {}),
    ...(q.senderName ? { senderName: q.senderName } : hit.senderName ? { senderName: hit.senderName } : {}),
    text: hasText ? q.text : hit.text,
    ...(hasAttachments
      ? { attachments: q.attachments }
      : hit.attachments && hit.attachments.length > 0
        ? { attachments: hit.attachments }
        : {}),
  };
  return { ...frame, quotedMessage: enriched };
}

/** Synchronizes an in-memory quote ref entry on message edit or recall. */
export function mutateMessageQuoteRef(
  history: MessagingHistory,
  scopeKey: string,
  targetEventId: string,
  mutation: { kind: "recall" } | { kind: "edit"; text: string },
): void {
  const refs = getScopeRefMap(history, scopeKey, false);
  if (!refs) return;
  const trimmed = targetEventId.trim();
  if (!trimmed) return;
  for (const [key, entry] of refs.entries()) {
    if (key !== trimmed && entry.id !== trimmed) continue;
    if (mutation.kind === "recall") {
      refs.set(key, {
        id: entry.id,
        ...(entry.senderName ? { senderName: entry.senderName } : {}),
        text: "[该消息已撤回]",
      });
    } else {
      refs.set(key, { ...entry, text: mutation.text.trim().slice(0, 500) });
    }
  }
}
