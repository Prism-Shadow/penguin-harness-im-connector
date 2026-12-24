/**
 * Platform-agnostic Bot Display Name Resolution & History Speaker-Label Enrichment.
 *
 * Zero circular dependencies: imports ONLY `../shared/vocabulary.js` and `../storage/index.js`.
 */
import type { WorldHistoryMessage, WorldPlatform } from "../shared/vocabulary.js";
import type { WorldState } from "../storage/index.js";

export const DEFAULT_BOT_FALLBACK_LABEL = "机器人回复";

const PLACEHOLDER_BOT_LABELS = new Set<string>([DEFAULT_BOT_FALLBACK_LABEL, "AI 助手"]);

const TRAILING_ACCOUNT_ID_SUFFIX_RE = /\s*\((?:ou_|cli_|app_)?[A-Za-z0-9_.:-]{4,}\)\s*$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Cleans a raw bot label by stripping trailing parenthetical account/ID suffixes
 * (e.g. `"阿卡林酱 (1906706705)"` -> `"阿卡林酱"`, `"Penguin World Bot (ou_585bf241...)"` -> `"Penguin World Bot"`),
 * while preserving clean handles/names like `"@HelianNuits_Bot"` or `"Lolouch · Vi · Britiania"`.
 * Returns `undefined` when empty or a generic placeholder (`"机器人回复"` / `"AI 助手"`).
 */
export function cleanBotDisplayName(rawLabel?: string, botId?: string): string | undefined {
  if (typeof rawLabel !== "string") return undefined;
  let cleaned = rawLabel.trim();
  if (!cleaned) return undefined;

  const trimmedBotId = typeof botId === "string" ? botId.trim() : "";
  if (trimmedBotId) {
    const exactBotIdSuffixRe = new RegExp(`\\s*\\(${escapeRegExp(trimmedBotId)}\\)\\s*$`);
    cleaned = cleaned.replace(exactBotIdSuffixRe, "").trim();
  }
  cleaned = cleaned.replace(TRAILING_ACCOUNT_ID_SUFFIX_RE, "").trim();

  if (!cleaned || PLACEHOLDER_BOT_LABELS.has(cleaned)) {
    return undefined;
  }
  return cleaned;
}

/**
 * Resolves the human-readable display name for `(platform, botId)` from `worldState` accounts,
 * falling back to `DEFAULT_BOT_FALLBACK_LABEL` (`"机器人回复"`) when no clean name is available.
 */
export function resolveBotDisplayName(
  worldState: WorldState | undefined,
  platform: WorldPlatform,
  botId: string,
): string {
  if (!worldState || typeof worldState.listAccounts !== "function") {
    return DEFAULT_BOT_FALLBACK_LABEL;
  }
  const accounts = worldState.listAccounts();
  const account =
    accounts.find((a) => a.enabled && a.platform === platform && a.botId === botId) ??
    accounts.find((a) => a.platform === platform && a.botId === botId);
  if (!account) return DEFAULT_BOT_FALLBACK_LABEL;

  const cfg = account.config;
  const candidates: unknown[] = [
    account.botLabel,
    cfg?.botLabel,
    cfg?.selfName,
    cfg?.username,
    account.name,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const cleaned = cleanBotDisplayName(raw, botId);
    if (cleaned) return cleaned;
  }
  return DEFAULT_BOT_FALLBACK_LABEL;
}

const MAX_PENDING_RENAMES_PER_STATE = 2_000;
const pendingSpeakerRenames = new WeakMap<WorldState, Map<string, string>>();

/**
 * Records a same-scope speaker rename (`previousLabel`) until the next turn in `scopeKey`
 * actually wakes the AI (so non-mention / observe-only messages do not silently swallow the hint).
 * Keeps the earliest unconsumed previous label if a user renames multiple times before waking the AI.
 */
export function recordPendingSpeakerRename(
  worldState: WorldState,
  scopeKey: string,
  senderId: string,
  previousLabel: string,
): void {
  const prev = previousLabel.trim();
  const id = senderId.trim();
  if (!prev || !id) return;
  let map = pendingSpeakerRenames.get(worldState);
  if (!map) {
    map = new Map();
    pendingSpeakerRenames.set(worldState, map);
  }
  const key = `${scopeKey}\0${id}`;
  if (map.has(key)) return;
  if (map.size >= MAX_PENDING_RENAMES_PER_STATE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, prev);
}

const QQ_INLINE_MENTION_RE = /<@!?([A-Za-z0-9_-]{8,})>/g;

/**
 * Resolves residual QQ `<@OPENID>` inline mention tags into human-readable `@<senderLabel>`
 * using `world_recent_speakers` for `(platform="qq", botId)` (preferring same `scopeKey`
 * before account-wide fallback) without fabricating unknown IDs.
 */
export function resolveQqInlineMentions(
  worldState: WorldState,
  scopeKey: string,
  botId: string,
  text: string,
): string {
  if (!text || !text.includes("<@")) return text;
  if (typeof worldState?.listRecentSpeakers !== "function") return text;
  const speakers = worldState.listRecentSpeakers({ platform: "qq", botId });
  if (speakers.length === 0) return text;
  const byId = new Map<string, string>();
  const register = (senderId: string, label: string): void => {
    if (!byId.has(senderId)) {
      byId.set(senderId, label);
      byId.set(senderId.toUpperCase(), label);
    }
  };
  for (const s of speakers) {
    const label = s.senderLabel?.trim();
    if (s.scopeKey === scopeKey && label) register(s.senderId, label);
  }
  for (const s of speakers) {
    const label = s.senderLabel?.trim();
    if (label) register(s.senderId, label);
  }
  return text.replace(QQ_INLINE_MENTION_RE, (full, openId: string) => {
    const resolved = byId.get(openId) ?? byId.get(openId.toUpperCase());
    return resolved ? `@${resolved}` : full;
  });
}

/** Consumes and clears any pending same-scope speaker rename hint when dispatching to the AI. */
export function consumePendingSpeakerRename(
  worldState: WorldState,
  scopeKey: string,
  senderId: string,
): string | undefined {
  const map = pendingSpeakerRenames.get(worldState);
  if (!map) return undefined;
  const key = `${scopeKey}\0${senderId.trim()}`;
  const prev = map.get(key);
  if (prev !== undefined) map.delete(key);
  return prev;
}

/**
 * Platform-agnostically enriches history message speaker labels:
 * - Replaces missing or generic placeholder labels (`"机器人回复"`, `"AI 助手"`) on outbound / `bot:` messages
 *   with the resolved bot display name when available.
 * - Fills missing inbound `senderLabel` values from `world_recent_speakers` (preferring same `scopeKey`,
 *   then account-wide `(platform, botId)` fallback).
 * - When `opts.normalizeStaleLabels` is true (e.g. local SQLite history whose rows froze older nicknames),
 *   normalizes older same-scope inbound messages to the user's latest observed `senderLabel` if `lastSeenAt >= createdAtMs`
 *   (never overwriting an existing nickname with a nickname from a different group/scope).
 */
export function enrichHistoryMessagesSpeakerLabels(
  worldState: WorldState,
  scopeKey: string,
  platform: WorldPlatform,
  botId: string,
  messages: WorldHistoryMessage[],
  opts?: { normalizeStaleLabels?: boolean },
): WorldHistoryMessage[] {
  if (messages.length === 0) return messages;
  const botDisplayName = resolveBotDisplayName(worldState, platform, botId);
  const normalizeStaleLabels = opts?.normalizeStaleLabels === true;

  let speakerMap: Map<string, { label: string; lastSeenAtMs: number; sameScope: boolean }> | null = null;
  const getSpeakerMap = (): Map<string, { label: string; lastSeenAtMs: number; sameScope: boolean }> => {
    if (speakerMap) return speakerMap;
    speakerMap = new Map();
    if (typeof worldState?.listRecentSpeakers !== "function") return speakerMap;
    const speakers = worldState.listRecentSpeakers({ platform, botId });
    const parseSeenAtMs = (iso: string | undefined): number => {
      const parsed = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    for (const s of speakers) {
      const label = s.senderLabel?.trim();
      if (s.scopeKey === scopeKey && label && !speakerMap.has(s.senderId)) {
        speakerMap.set(s.senderId, { label, lastSeenAtMs: parseSeenAtMs(s.lastSeenAt), sameScope: true });
      }
    }
    for (const s of speakers) {
      const label = s.senderLabel?.trim();
      if (label && !speakerMap.has(s.senderId)) {
        speakerMap.set(s.senderId, { label, lastSeenAtMs: parseSeenAtMs(s.lastSeenAt), sameScope: false });
      }
    }
    return speakerMap;
  };

  return messages.map((m) => {
    const existingLabel = m.senderLabel?.trim() ?? "";
    const isBotMessage = m.direction === "outbound" || m.senderId.startsWith("bot:");
    if (isBotMessage) {
      if (
        (!existingLabel || PLACEHOLDER_BOT_LABELS.has(existingLabel)) &&
        botDisplayName !== DEFAULT_BOT_FALLBACK_LABEL
      ) {
        return { ...m, senderLabel: botDisplayName };
      }
      return m;
    }
    const speaker = getSpeakerMap().get(m.senderId);
    if (!speaker) return m;
    if (!existingLabel) {
      return { ...m, senderLabel: speaker.label };
    }
    if (
      normalizeStaleLabels &&
      speaker.sameScope &&
      speaker.label !== existingLabel &&
      speaker.lastSeenAtMs >= m.createdAtMs
    ) {
      return { ...m, senderLabel: speaker.label };
    }
    return m;
  });
}
