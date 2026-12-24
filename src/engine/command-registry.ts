/**
 * Unified World CommandRegistry & Slash Command Parser (C2).
 *
 * Responsibilities:
 * - Parses Chinese and ASCII slash commands (`/签到`, `/天气 上海`, `/status@BotName`, `/help`)
 *   with quoted and whitespace argument splitting.
 * - Guards Layer 0 reserved system control verbs (`SYSTEM_RESERVED_COMMANDS`) so user
 *   extensions can NEVER hijack `/stop`, `/status`, `/sessions`, `/relay`, `/confirm`,
 *   `/approve`, `/reject`, or `/help`.
 * - Syncs active extension commands with scope wildcard matching (`matchesFilterScope`).
 * - Enforces permission tiers (`anyone` | `trusted_owner` | `private_only`).
 * - Renders clean Chinese `/help` summaries per scope.
 *
 * Strict DAG: imports ONLY `../shared/vocabulary.js` and `./hook-filters.js`.
 */
import type {
  WorldChatKind,
  WorldCommandPermission,
  WorldExtensionRecord,
  WorldExtensionScopePolicy,
  WorldParsedCommandCall,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import { matchesExtensionScope } from "./extension-governance.js";
import { matchesFilterScope } from "./hook-filters.js";

/** Layer 0 reserved control verbs that extensions can NEVER override or alias. */
export const SYSTEM_RESERVED_COMMANDS: ReadonlySet<string> = new Set([
  "stop",
  "status",
  "sessions",
  "relay",
  "new",
  "reset",
  "confirm",
  "approve",
  "reject",
  "help",
]);

export interface ResolvedWorldCommand {
  kind: "builtin" | "extension";
  spec: WorldRegisteredCommandInfo;
  call: WorldParsedCommandCall;
}

export interface CommandPermissionCheckResult {
  allowed: boolean;
  reason?: string;
  denyMessage?: string;
}

const SLASH_CMD_RE = /^\/([\p{L}\p{N}_-]+)(?:@([A-Za-z0-9_.-]+))?(?:\s+([\s\S]*))?$/u;

function normalizeCommandVerb(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

/** Splits command argument text respecting double quotes, single quotes, and backslash escapes. */
function tokenizeCommandArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const ch = rawArgs[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < rawArgs.length) {
        current += rawArgs[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < rawArgs.length) {
      current += rawArgs[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parses a slash command string supporting Chinese & ASCII verbs, `@BotName` suffixes,
 * and quoted or whitespace-separated arguments.
 */
export function parseSlashCommand(text: string): WorldParsedCommandCall | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;

  const match = SLASH_CMD_RE.exec(trimmed);
  if (!match) return null;

  const rawVerb = match[1]!;
  const name = rawVerb.toLowerCase();
  const mentionSuffix = match[2]?.trim() || undefined;
  const rawArgs = (match[3] ?? "").trim();
  const args = rawArgs ? tokenizeCommandArgs(rawArgs) : [];

  return {
    name,
    rawVerb,
    rawArgs,
    args,
    ...(mentionSuffix ? { mentionSuffix } : {}),
  };
}

const BUILTIN_COMMANDS: readonly WorldRegisteredCommandInfo[] = [
  {
    name: "stop",
    aliases: [],
    usage: "/stop",
    description: "中止当前正在进行的 AI 回复任务",
    permission: "anyone",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "status",
    aliases: [],
    usage: "/status",
    description: "查看当前聊天空间的绑定会话与连接状态",
    permission: "anyone",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "sessions",
    aliases: [],
    usage: "/sessions",
    description: "查看当前机器人的全部活跃会话绑定列表",
    permission: "trusted_owner",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "relay",
    aliases: [],
    usage: "/relay <目标scopeKey> [--force]",
    description: "将当前会话上下文无缝接力迁移到目标聊天空间",
    permission: "trusted_owner",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "new",
    aliases: ["reset"],
    usage: "/new",
    description: "重置当前聊天空间并开启全新 AI 会话（别名 /reset）",
    permission: "trusted_owner",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "confirm",
    aliases: [],
    usage: "/confirm [审批ID] [v版本] [备注]",
    description: "在私聊中批准待处理的本机审批请求",
    permission: "private_only",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "approve",
    aliases: [],
    usage: "/approve [审批ID] [v版本] [备注]",
    description: "在私聊中批准待处理的本机审批请求（/confirm 同义词）",
    permission: "private_only",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "reject",
    aliases: [],
    usage: "/reject [审批ID] [v版本] [备注]",
    description: "在私聊中拒绝待处理的本机审批请求",
    permission: "private_only",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
  {
    name: "help",
    aliases: [],
    usage: "/help",
    description: "查看当前空间可用的内置控制指令与扩展插件指令",
    permission: "anyone",
    source: "builtin",
    scopeKey: "*",
    reserved: true,
  },
];

function normalizePermission(raw: unknown): WorldCommandPermission {
  if (raw === "trusted_owner" || raw === "private_only") return raw;
  return "anyone";
}

function formatPermissionBadge(permission: WorldCommandPermission): string {
  if (permission === "trusted_owner") return " [仅可信主人]";
  if (permission === "private_only") return " [仅私聊]";
  return "";
}

function scopeSpecificity(scopeKey: string): number {
  const trimmed = scopeKey.trim();
  if (!trimmed || trimmed === "*") return 0;
  if (trimmed.endsWith("*")) return trimmed.length;
  return trimmed.length + 1000;
}

/**
 * Unified command registry combining Layer 0 reserved built-in control commands
 * with hot-reloaded extension commands.
 */
function collectSafeAliases(
  normalizedName: string,
  rawAliases: unknown,
): string[] {
  if (!Array.isArray(rawAliases)) return [];
  const aliases: string[] = [];
  const seen = new Set<string>([normalizedName]);
  for (const rawAlias of rawAliases) {
    if (typeof rawAlias !== "string") continue;
    const normAlias = normalizeCommandVerb(rawAlias);
    if (!normAlias || seen.has(normAlias) || SYSTEM_RESERVED_COMMANDS.has(normAlias)) {
      continue;
    }
    seen.add(normAlias);
    aliases.push(normAlias);
  }
  return aliases;
}

interface InternalCommandEntry {
  info: WorldRegisteredCommandInfo;
  priority: number;
  scopePolicy?: WorldExtensionScopePolicy;
}

function commandScopeSpecificity(entry: InternalCommandEntry, targetScopeKey: string): number {
  if (entry.scopePolicy?.mode === "only") {
    let best = 0;
    for (const s of entry.scopePolicy.scopes) {
      if (matchesFilterScope(s, targetScopeKey)) {
        best = Math.max(best, scopeSpecificity(s));
      }
    }
    return best;
  }
  return scopeSpecificity(entry.info.scopeKey);
}

function buildExtensionCommandEntries(ext: WorldExtensionRecord): InternalCommandEntry[] {
  if (!ext.enabled || ext.status === "tripped" || ext.status === "disabled") return [];
  const cmds = ext.manifest?.commands;
  if (!Array.isArray(cmds) || cmds.length === 0) return [];
  const extScope = ext.scopeKey?.trim() || "*";
  const rawPriority = ext.manifest?.priority;
  const priority = typeof rawPriority === "number" && Number.isFinite(rawPriority) ? rawPriority : 100;
  const out: InternalCommandEntry[] = [];
  for (const cmd of cmds) {
    if (!cmd || typeof cmd.name !== "string") continue;
    const normalizedName = normalizeCommandVerb(cmd.name);
    if (!normalizedName || SYSTEM_RESERVED_COMMANDS.has(normalizedName)) continue;
    const displayVerb = cmd.name.trim().replace(/^\/+/, "");
    const usage =
      typeof cmd.usage === "string" && cmd.usage.trim() !== ""
        ? cmd.usage.trim()
        : `/${displayVerb}`;
    const description =
      typeof cmd.description === "string" && cmd.description.trim() !== ""
        ? cmd.description.trim()
        : ext.description || ext.title || ext.name;
    out.push({
      info: {
        name: normalizedName,
        aliases: collectSafeAliases(normalizedName, cmd.aliases),
        usage,
        description,
        permission: normalizePermission(cmd.permission),
        source: "extension",
        extensionName: ext.name,
        scopeKey: extScope,
      },
      priority,
      ...(ext.scopePolicy ? { scopePolicy: ext.scopePolicy } : {}),
    });
  }
  return out;
}

export class WorldCommandRegistry {
  private readonly builtins: readonly WorldRegisteredCommandInfo[] = BUILTIN_COMMANDS;
  private extensionCommands: InternalCommandEntry[] = [];

  /** Rebuilds active extension command registrations while blocking reserved verb collisions. */
  syncFromExtensions(extensions: readonly WorldExtensionRecord[]): void {
    const next: InternalCommandEntry[] = [];
    for (const ext of extensions) {
      next.push(...buildExtensionCommandEntries(ext));
    }
    this.extensionCommands = next;
  }

  /** Lists built-in commands plus active extension commands (optionally filtered by `scopeKey`). */
  listCommands(scopeKey?: string): WorldRegisteredCommandInfo[] {
    const trimmedScope = scopeKey?.trim();
    const matchedExts = trimmedScope
      ? this.extensionCommands.filter((c) =>
          matchesExtensionScope(
            { scopeKey: c.info.scopeKey, ...(c.scopePolicy ? { scopePolicy: c.scopePolicy } : {}) },
            trimmedScope,
          ),
        )
      : this.extensionCommands;
    return [
      ...this.builtins.map((c) => ({ ...c, aliases: [...c.aliases] })),
      ...matchedExts.map((c) => ({ ...c.info, aliases: [...c.info.aliases] })),
    ];
  }

  /** Resolves a slash command string against built-in verbs first, then scope-matching extensions. */
  resolveCommand(text: string, scopeKey: string): ResolvedWorldCommand | null {
    const call = parseSlashCommand(text);
    if (!call) return null;

    for (const spec of this.builtins) {
      if (spec.name === call.name || spec.aliases.includes(call.name)) {
        return { kind: "builtin", spec: { ...spec, aliases: [...spec.aliases] }, call };
      }
    }

    const candidates = this.extensionCommands.filter(
      (entry) =>
        matchesExtensionScope(
          { scopeKey: entry.info.scopeKey, ...(entry.scopePolicy ? { scopePolicy: entry.scopePolicy } : {}) },
          scopeKey,
        ) &&
        (entry.info.name === call.name || entry.info.aliases.includes(call.name)),
    );
    if (candidates.length === 0) return null;

    candidates.sort(
      (a, b) =>
        commandScopeSpecificity(b, scopeKey) - commandScopeSpecificity(a, scopeKey) ||
        a.priority - b.priority ||
        (a.info.extensionName ?? "").localeCompare(b.info.extensionName ?? ""),
    );
    const best = candidates[0]!.info;
    return {
      kind: "extension",
      spec: { ...best, aliases: [...best.aliases] },
      call,
    };
  }

  /** Enforces `"anyone" | "trusted_owner" | "private_only"` permission rules. */
  checkPermission(
    spec: Pick<WorldRegisteredCommandInfo, "name" | "permission">,
    chatKind: WorldChatKind,
    isTrustedOwner: boolean,
  ): CommandPermissionCheckResult {
    if (spec.permission === "anyone") {
      return { allowed: true };
    }
    if (spec.permission === "trusted_owner") {
      if (isTrustedOwner) return { allowed: true };
      return {
        allowed: false,
        reason: "command_trusted_owner_only",
        denyMessage: `权限不足：/${spec.name} 仅限获授权的可信主人执行。`,
      };
    }
    if (spec.permission === "private_only") {
      if (chatKind === "private") return { allowed: true };
      return {
        allowed: false,
        reason: "command_private_only",
        denyMessage: `限制提示：/${spec.name} 仅支持在私聊中使用。`,
      };
    }
    return { allowed: true };
  }

  /** Formats a clean Chinese `/help` overview listing built-in & active extension commands for `scopeKey`. */
  formatHelpMessage(scopeKey: string): string {
    const builtinLines = this.builtins.map(
      (c) => `• ${c.usage}${formatPermissionBadge(c.permission)} — ${c.description}`,
    );
    const extCommands = this.extensionCommands
      .filter((c) =>
        matchesExtensionScope(
          { scopeKey: c.info.scopeKey, ...(c.scopePolicy ? { scopePolicy: c.scopePolicy } : {}) },
          scopeKey,
        ),
      )
      .map((c) => c.info);

    const sections: string[] = [
      "📖 可用指令列表",
      "",
      "【内置控制指令】",
      ...builtinLines,
    ];

    if (extCommands.length > 0) {
      const extLines = extCommands.map((c) => {
        const aliasText =
          c.aliases.length > 0 ? `（别名：${c.aliases.map((a) => `/${a}`).join("、")}）` : "";
        return `• ${c.usage}${aliasText}${formatPermissionBadge(c.permission)} — ${c.description}`;
      });
      sections.push("", "【当前空间已启用的扩展指令】", ...extLines);
    } else {
      sections.push("", "【扩展插件指令】", "• 当前空间暂无已启用的扩展指令。");
    }

    return sections.join("\n");
  }
}
