/**
 * Discord Bot API v10 avatar & guild icon resolver (L2):
 * - `bot`: `GET /users/@me` -> CDN `avatars/{id}/{hash}.png?size=128`
 * - `user`: `GET /users/{userId}` -> CDN `avatars/{id}/{hash}.png?size=128` (or default embed avatar)
 * - `chat`: resolves channel's `guildId` -> `GET /guilds/{guildId}` -> CDN `icons/{guildId}/{hash}.png?size=128`
 */

import { fetchSafeAvatarImage } from "../avatar-cache.js";
import { isRecord, type WorldAvatarPayload, type WorldTransportAvatarRequest } from "../types.js";
import type { DiscordChannelMeta } from "./discord-format.js";

const CALL_TIMEOUT_MS = 8_000;
const DISCORD_CDN = "https://cdn.discordapp.com";
const SNOWFLAKE_RE = /^\d{5,32}$/;

export interface DiscordAvatarHost {
  readonly apiBaseUrl: string;
  authHeaders(extra?: Record<string, string>): Record<string, string>;
  fetchChannelMeta(channelId: string): Promise<DiscordChannelMeta | null>;
}

function buildDiscordUserAvatarUrl(user: Record<string, unknown>): string | null {
  const id = typeof user.id === "string" ? user.id.trim() : "";
  if (!SNOWFLAKE_RE.test(id)) return null;
  const avatar = typeof user.avatar === "string" ? user.avatar.trim() : "";
  if (avatar) {
    return `${DISCORD_CDN}/avatars/${id}/${encodeURIComponent(avatar)}.png?size=128`;
  }
  try {
    const idx = Number((BigInt(id) >> 22n) % 6n);
    return `${DISCORD_CDN}/embed/avatars/${idx}.png`;
  } catch {
    return `${DISCORD_CDN}/embed/avatars/0.png`;
  }
}

async function fetchDiscordJson(
  host: DiscordAvatarHost,
  pathStr: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${host.apiBaseUrl}${pathStr}`, {
      method: "GET",
      headers: host.authHeaders(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const raw: unknown = await res.json().catch(() => null);
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function resolveDiscordAvatar(
  host: DiscordAvatarHost,
  req: WorldTransportAvatarRequest,
): Promise<WorldAvatarPayload | null> {
  if (req.kind === "bot") {
    const me = await fetchDiscordJson(host, "/users/@me");
    const url = me ? buildDiscordUserAvatarUrl(me) : null;
    return url ? fetchSafeAvatarImage(url, { source: "discord.bot" }) : null;
  }

  if (req.kind === "user") {
    const userId = req.targetId.trim();
    if (!SNOWFLAKE_RE.test(userId)) return null;
    const user = await fetchDiscordJson(host, `/users/${userId}`);
    const url = user ? buildDiscordUserAvatarUrl(user) : null;
    return url ? fetchSafeAvatarImage(url, { source: "discord.user" }) : null;
  }

  // kind === "chat"
  const channelId = req.targetId.trim();
  if (!SNOWFLAKE_RE.test(channelId)) return null;
  const meta = await host.fetchChannelMeta(channelId).catch(() => null);
  const guildId = meta?.guildId?.trim() ?? "";
  if (SNOWFLAKE_RE.test(guildId)) {
    const guild = await fetchDiscordJson(host, `/guilds/${guildId}`);
    const icon = typeof guild?.icon === "string" ? guild.icon.trim() : "";
    if (!icon) return null;
    return fetchSafeAvatarImage(
      `${DISCORD_CDN}/icons/${guildId}/${encodeURIComponent(icon)}.png?size=128`,
      { source: "discord.guild" },
    );
  }
  return null;
}
