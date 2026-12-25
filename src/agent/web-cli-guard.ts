/**
 * Strict fail-closed allowlist guard for read-only public web lookup under
 * `web_readonly` (and `workspace_readonly`) untrusted-member tool policies.
 *
 * Allows ONLY:
 * 1. Read-only external web search/fetch host or MCP tools (`permission === "r"`),
 *    strictly excluding all local filesystem / shell tools (`read_file`, etc.).
 * 2. Single, metacharacter-free Penguin multimodal web CLI commands:
 *    - `penguin tools search '<query>' [--count 1..20] [--json]`
 *    - `penguin tools fetch '<public-http(s)-url>' [--json]`
 *    with strict anti-SSRF validation (blocks localhost, private RFC1918/CGNAT/link-local
 *    IPs, non-http(s) schemes, credentials-in-URL, and all unknown flags such as `--out`).
 *
 * Zero dependencies; strict L5 leaf module.
 */

const MAX_WEB_CLI_CMD_LEN = 2048;
const MAX_SEARCH_QUERY_LEN = 500;
const SAFE_UNQUOTED_CHAR_RE = /^[A-Za-z0-9_.:/@+=,-]$/;
const SAFE_DOUBLE_QUOTED_FORBIDDEN_RE = /["$`\\!%\r\n\0]/;
const POSITIVE_INT_RE = /^\d+$/;

const EXEC_TOOL_NAMES = new Set(["exec_command", "run_command", "bash", "shell"]);

const LOCAL_OR_DANGEROUS_TOOL_RE =
  /(file|dir|folder|workspace|path|glob|grep|find|cat|ls|bash|shell|exec|command|terminal|write|edit|delete|remove|patch|spawn|subagent)/i;

const READONLY_WEB_TOOL_NAME_RE =
  /(?:^|[:/._-])(?:web_search|web_fetch|search_web|fetch_url|fetch_web|read_url|url_fetch|http_get|google_search|bing_search|duckduckgo_search|brave_search|exa_search|tavily_search|perplexity_search)$/i;

function readQuotedSegment(
  cmd: string,
  quoteIndex: number,
  quote: "'" | '"',
): { value: string; nextIndex: number } | null {
  const start = quoteIndex + 1;
  let i = start;
  while (i < cmd.length && cmd[i] !== quote) {
    if (quote === '"' && SAFE_DOUBLE_QUOTED_FORBIDDEN_RE.test(cmd[i]!)) return null;
    i += 1;
  }
  if (i >= cmd.length) return null;
  return { value: cmd.slice(start, i), nextIndex: i + 1 };
}

function readNextToken(
  cmd: string,
  startIndex: number,
): { token: string; nextIndex: number } | null {
  let i = startIndex;
  let token = "";
  while (i < cmd.length && cmd[i] !== " " && cmd[i] !== "\t") {
    const ch = cmd[i]!;
    if (ch === "'" || ch === '"') {
      const seg = readQuotedSegment(cmd, i, ch);
      if (!seg) return null;
      token += seg.value;
      i = seg.nextIndex;
      continue;
    }
    if (!SAFE_UNQUOTED_CHAR_RE.test(ch)) return null;
    token += ch;
    i += 1;
  }
  return token.length > 0 ? { token, nextIndex: i } : null;
}

/**
 * Strictly tokenizes a single CLI command line without permitting ANY shell
 * metacharacters, command chaining, pipes, redirections, subshells, or variable expansions.
 * Returns `null` on any suspicious syntax or unterminated quote.
 */
export function tokenizeSafeWebCliCommand(rawCmd: string): string[] | null {
  const cmd = rawCmd.trim();
  if (!cmd || cmd.length > MAX_WEB_CLI_CMD_LEN) return null;
  if (/[\r\n\0]/.test(cmd)) return null;

  const tokens: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    while (i < cmd.length && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
    if (i >= cmd.length) break;
    const next = readNextToken(cmd, i);
    if (!next) return null;
    tokens.push(next.token);
    if (tokens.length > 10) return null;
    i = next.nextIndex;
  }

  return tokens.length >= 4 ? tokens : null;
}

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  // Reject leading-zero octets (octal IP obfuscation like 0177.0.0.1)
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/** Validates that `rawUrl` is a clean public `http://` or `https://` URL (anti-SSRF). */
export function isPublicHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 1500) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  ) {
    return false;
  }
  // Block single-integer / hex IP obfuscations (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return false;
  // Block IPv6 private, link-local, and IPv4-mapped ranges
  if (host.includes(":")) {
    if (
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.includes("::ffff:")
    ) {
      return false;
    }
    return false; // Conservative: disallow raw IPv6 literals under untrusted web_readonly
  }
  if (!host.includes(".")) return false;
  if (isBlockedIpv4(host)) return false;
  return true;
}

function validateSearchArgs(rest: readonly string[]): boolean {
  let queryCount = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--json") continue;
    if (arg === "--count" || arg === "-n") {
      const val = rest[i + 1];
      if (!val || !POSITIVE_INT_RE.test(val)) return false;
      const num = Number(val);
      if (num < 1 || num > 20) return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) return false;
    if (arg.length > MAX_SEARCH_QUERY_LEN) return false;
    queryCount += 1;
  }
  return queryCount === 1;
}

function validateFetchArgs(rest: readonly string[]): boolean {
  let urlCount = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--json") continue;
    if (arg.startsWith("-")) return false;
    if (!isPublicHttpUrl(arg)) return false;
    urlCount += 1;
  }
  return urlCount === 1;
}

/**
 * Returns `true` ONLY when `rawCmd` is a single, metacharacter-free read-only
 * `penguin tools search '<query>' [--count N] [--json]` or
 * `penguin tools fetch '<public-http(s)-url>' [--json]` invocation.
 */
export function isSafeReadOnlyWebCliCommand(rawCmd: unknown): boolean {
  if (typeof rawCmd !== "string") return false;
  const tokens = tokenizeSafeWebCliCommand(rawCmd);
  if (!tokens) return false;
  if (tokens[0] !== "penguin" || tokens[1] !== "tools") return false;
  const sub = tokens[2];
  const rest = tokens.slice(3);
  if (sub === "search") return validateSearchArgs(rest);
  if (sub === "fetch") return validateFetchArgs(rest);
  return false;
}

/**
 * Returns `true` ONLY for read-only (`permission === "r"`) external web search/fetch
 * tools, strictly blocking local filesystem or shell tools (`read_file`, etc.).
 */
export function isSafeReadOnlyWebTool(toolName: string, permission: string | undefined): boolean {
  if (permission !== "r") return false;
  const trimmed = toolName.trim();
  if (!trimmed || LOCAL_OR_DANGEROUS_TOOL_RE.test(trimmed)) return false;
  return READONLY_WEB_TOOL_NAME_RE.test(trimmed);
}

/**
 * Returns `true` when an exec/shell tool call is strictly a single safe read-only
 * `penguin tools search` or `penguin tools fetch` command.
 */
export function isSafeReadOnlyWebExecCall(
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  if (!EXEC_TOOL_NAMES.has(toolName.trim().toLowerCase())) return false;
  if (!args) return false;
  const cmd = args["cmd"] ?? args["command"];
  return isSafeReadOnlyWebCliCommand(cmd);
}
