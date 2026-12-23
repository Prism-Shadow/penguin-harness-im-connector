/**
 * Shared L2 Command Menu Sanitizer & Schema Builders (C36):
 * - Telegram Bot API `setMyCommands` sanitizer (`sanitizeTelegramCommands`)
 * - Discord Bot API v10 Application Commands builder (`buildDiscordSyncCommands`)
 *
 * Strict L2 DAG: zero imports from L3/L4; pure transformation helpers.
 */

export interface WorldSyncableCommandInput {
  name: string;
  description?: string;
  hasArgs?: boolean;
}

export interface TelegramBotCommand {
  command: string;
  description: string;
}

const TELEGRAM_COMMAND_RE = /^[a-z0-9_]{1,32}$/;
const TELEGRAM_MAX_COMMANDS = 100;
const TELEGRAM_MAX_DESC_CHARS = 256;

const DISCORD_COMMAND_RE = /^[a-z0-9_-]{1,32}$/;
const DISCORD_MAX_COMMANDS = 100;
const DISCORD_MAX_DESC_CHARS = 100;

const RICH_DISCORD_RELAY_SCHEMA: Readonly<Record<string, unknown>> = {
  name: "relay",
  type: 1,
  description: "将当前会话上下文无缝接力迁移到目标聊天空间",
  options: [
    { type: 3, name: "target", description: "目标空间 scopeKey（例如 telegram/bot1/private/12345）", required: false },
    { type: 5, name: "force", description: "目标空间已有会话时是否强制接管", required: false },
  ],
};

function extractRawCommandName(entry: Record<string, unknown>): string {
  const raw = typeof entry.name === "string" ? entry.name : typeof entry.command === "string" ? entry.command : "";
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

function extractRawDescription(entry: Record<string, unknown>): string {
  return typeof entry.description === "string" ? entry.description.trim() : "";
}

/**
 * Sanitizes commands for Telegram `setMyCommands`: lowercases, strips `/`, keeps only
 * `/^[a-z0-9_]{1,32}$/`, deduplicates first-seen, ensures description <= 256, caps at 100.
 */
export function sanitizeTelegramCommands(raw: unknown): TelegramBotCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: TelegramBotCommand[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (out.length >= TELEGRAM_MAX_COMMANDS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const command = extractRawCommandName(rec);
    if (!command || !TELEGRAM_COMMAND_RE.test(command) || seen.has(command)) continue;

    seen.add(command);
    const description = (extractRawDescription(rec) || `执行 /${command} 指令`).slice(0, TELEGRAM_MAX_DESC_CHARS);
    out.push({ command, description });
  }
  return out;
}

/**
 * Builds Discord Chat Input (`type: 1`) commands: falls back to `defaults` when `raw` is not a
 * non-empty array, preserves rich schemas for matching defaults & `/relay`, adds optional STRING
 * `args` option for extension commands, filters `/^[a-z0-9_-]{1,32}$/`, and caps at 100.
 */
export function buildDiscordSyncCommands(
  raw: unknown,
  defaults: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return defaults.map((entry) => ({ ...entry }));
  }

  const defaultByName = new Map<string, Record<string, unknown>>();
  for (const def of defaults) {
    if (typeof def.name === "string" && def.name.trim()) {
      defaultByName.set(def.name.trim().toLowerCase(), def);
    }
  }

  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (out.length >= DISCORD_MAX_COMMANDS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = extractRawCommandName(rec);
    if (!name || !DISCORD_COMMAND_RE.test(name) || seen.has(name)) continue;

    seen.add(name);
    const matchedDefault = defaultByName.get(name);
    if (matchedDefault) {
      out.push({ ...matchedDefault });
      continue;
    }
    if (name === "relay") {
      out.push({ ...RICH_DISCORD_RELAY_SCHEMA });
      continue;
    }

    const description = extractRawDescription(rec).slice(0, DISCORD_MAX_DESC_CHARS) || "World 扩展指令";
    out.push({
      name,
      description,
      type: 1,
      ...(rec.hasArgs !== false
        ? { options: [{ name: "args", description: "可选参数", type: 3, required: false }] }
        : {}),
    });
  }
  return out;
}
