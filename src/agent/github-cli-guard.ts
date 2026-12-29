/**
 * Mechanical Harness guard for IM sessions that redirects covered `gh` CLI shell
 * calls to World's budgeted, authorized builtin GitHub tools (`world_call_action`,
 * `world_send_message`, `world_request_action`).
 *
 * Design invariants:
 * - NEVER interferes with `local_desktop` turns (returns `null` immediately).
 * - Uses quote-aware shell segmentation & tokenization (never splits inside `'...'` / `"..."`).
 * - Evaluates EVERY segment in compound commands and returns highest priority (`write > read`)
 *   so `gh auth status && gh pr merge 42` cannot bypass the guard.
 * - Handles Windows quoted paths with spaces (`&"C:\Program Files\...\gh.exe"`), shell wrappers
 *   (`cmd /c`, `powershell -c`, `pwsh -Command`, `bash -c`, `env`, `command`), subshells `(...)`,
 *   flags placed before subcommands (`gh pr -R owner/repo merge 42`), and Python `subprocess`.
 * - NEVER deadlocks external public PR/Issue reads when `hasGitHubAccount === false`.
 *
 * Zero dependencies; strict L5 leaf module.
 */

const EXEC_TOOL_NAMES = new Set(["exec_command", "run_command", "bash", "shell", "exec", "terminal", "spawn"]);

const NON_GH_LEADING_BINARIES = new Set([
  "git",
  "echo",
  "printf",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "findstr",
  "select-string",
  "vitest",
  "jest",
  "pytest",
  "npx",
  "pnpm",
  "npm",
  "yarn",
  "node",
  "tsx",
  "tsc",
  "cat",
  "type",
  "get-content",
  "sed",
  "awk",
]);

const VALUE_TAKING_GH_FLAGS = new Set([
  "--repo", "-R", "--state", "-s", "--limit", "-L", "--json", "--jq", "--template", "-t",
  "--body", "-b", "--body-file", "-F", "--title", "--head", "-H", "--base", "-B",
  "-X", "--method", "-f", "--field", "--raw-field", "--input", "--label", "-l",
  "--add-label", "--remove-label", "--add-assignee", "--remove-assignee",
  "--add-reviewer", "--author", "-A", "--assignee", "-a", "--milestone", "-m", "--search", "-S",
]);

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GH_URL_REPO_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/(?:pull|issues)\/(\d+))?/i;
const GH_API_REPOS_RE = /\brepos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/([^\s"'`?]+))?/;
const GH_API_QUERY_RE = /\brepos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/commits\?([^\s"'`]+)/i;
const EXPLICIT_GET_RE = /(?:-X|--method)(?:=|\s+)["']?GET["']?/i;
const WRITE_HTTP_METHOD_RE = /(?:-X|--method)(?:=|\s+)["']?(POST|PATCH|PUT|DELETE)["']?/i;
const WRITE_API_FIELD_RE = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:=|\s)/;
const PYTHON_EXEC_RE = /\b(?:subprocess\.(?:run|Popen|check_output|call|check_call)|os\.(?:system|popen))\b/;

const READ_ESCALATION_SUFFIX =
  "（两步提示：若确需自定义字段/筛选、查询 GitHub App 未授权的私仓或内置工具未覆盖的内容，直接重试本命令即可放行。）";
const WRITE_ESCALATION_SUFFIX =
  "（两步提示：若目标仓库未安装 GitHub App 且授权主人已在当前对话明确要求以个人账号执行，确认意图后直接重试本命令或在末尾附 `# allow-personal-gh` 即可放行。）";

/** Returns true ONLY when `# allow-personal-gh` appears as an unquoted shell comment at end of a line. */
function hasUnquotedPersonalGhMarker(rawCmd: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < rawCmd.length; i += 1) {
    const ch = rawCmd[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && (rawCmd[i + 1] === '"' || rawCmd[i + 1] === "\\")) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(rawCmd[i - 1]!))) {
      const nl = rawCmd.indexOf("\n", i);
      const commentText = (nl === -1 ? rawCmd.slice(i + 1) : rawCmd.slice(i + 1, nl)).trim();
      if (/^allow-personal-gh$/i.test(commentText)) return true;
      if (nl === -1) break;
      i = nl;
    }
  }
  return false;
}

export interface ImGitHubCliGuardDecision {
  kind: "read_redirect" | "write_redirect";
  suggestedTool: "world_call_action" | "world_send_message" | "world_request_action";
  suggestedAction?: string;
  repo?: string;
  /** True for irreversible actions like PR merge that MUST NEVER bypass approval via two-step retry. */
  hardBlock?: boolean;
  /** Stable per-turn key used by HostToolGuard for Step-1 nudge -> Step-2 allow tracking. */
  escalationKey?: string;
  /** True when the caller explicitly included `# allow-personal-gh` (honored only for trusted_controller non-merge writes). */
  allowPersonalOverride?: boolean;
  reason: string;
}

export interface ImGitHubCliGuardOptions {
  triggerTier: "local_desktop" | "trusted_controller" | "untrusted_member";
  hasGitHubAccount?: boolean;
}

function extractCommandString(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const raw = args["cmd"] ?? args["command"] ?? args["CommandLine"];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

/** Splits a shell command line on `;`, `&&`, `||`, `|`, and newlines ONLY outside quotes. */
function splitShellSegments(rawCmd: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < rawCmd.length; i += 1) {
    const ch = rawCmd[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && (rawCmd[i + 1] === '"' || rawCmd[i + 1] === "\\")) {
        cur += rawCmd[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && rawCmd[i + 1] === "&") || (ch === "|" && rawCmd[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** Quote-aware whitespace tokenizer preserving quoted strings as single tokens. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && (segment[i + 1] === '"' || segment[i + 1] === "\\")) {
        cur += segment[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function unwrapShellWrappers(segment: string): string[] {
  let s = segment.trim();
  // Strip leading subshell `(`, `$(`, PowerShell call operator `&`, and POSIX env assignments
  s = s.replace(/^\$?\(\s*/, "").replace(/^&\s*/, "");
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "");
  }
  const tokens = tokenizeSegment(s);
  if (tokens.length === 0) return [];
  const head = (tokens[0]!.split(/[\\/]/).pop() ?? tokens[0]!).toLowerCase();
  if ((head === "env" || head === "command") && tokens.length > 1) {
    return unwrapShellWrappers(tokens.slice(1).join(" "));
  }
  if (
    (head === "cmd" || head === "cmd.exe" || head === "bash" || head === "sh" || head === "powershell" || head === "powershell.exe" || head === "pwsh" || head === "pwsh.exe") &&
    tokens.length >= 3
  ) {
    const flagIdx = tokens.findIndex((t, idx) => idx > 0 && /^(\/c|-c|-command)$/i.test(t));
    if (flagIdx > 0 && flagIdx + 1 < tokens.length) {
      const inner = tokens.slice(flagIdx + 1).join(" ");
      return splitShellSegments(inner).flatMap((sub) => unwrapShellWrappers(sub));
    }
  }
  return [s];
}

function extractPythonSubprocessGh(rawCmd: string): string[] {
  if (!/(?:^|[\s;&|])(?:python3?|py)(?:\.exe)?\s+/i.test(rawCmd)) return [];
  if (!PYTHON_EXEC_RE.test(rawCmd)) return [];
  const found: string[] = [];
  const listRe = /\[\s*["']gh(?:\.exe)?["']\s*,\s*["'](pr|issue|repo|api)["']([^\]]*)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = listRe.exec(rawCmd)) !== null) {
    const rest = m[2]!.replace(/["',]/g, " ").replace(/\s+/g, " ").trim();
    found.push(`${m[1]!.toLowerCase()} ${rest}`.trim());
  }
  const strRe = /["']gh(?:\.exe)?\s+((?:pr|issue|repo|api)\b[^"']*)["']/gi;
  while ((m = strRe.exec(rawCmd)) !== null) {
    found.push(m[1]!.trim());
  }
  return found;
}

function extractAllGhInvocations(rawCmd: string): string[] {
  const results: string[] = [];
  const expanded = splitShellSegments(rawCmd).flatMap((seg) => unwrapShellWrappers(seg));
  for (const cleaned of expanded) {
    const tokens = tokenizeSegment(cleaned);
    if (tokens.length < 2) continue;
    const baseBin = (tokens[0]!.split(/[\\/]/).pop() ?? tokens[0]!).toLowerCase();
    if (NON_GH_LEADING_BINARIES.has(baseBin)) continue;
    if (baseBin === "gh" || baseBin === "gh.exe") {
      results.push(tokens.slice(1).join(" "));
    }
  }
  results.push(...extractPythonSubprocessGh(rawCmd));
  return results;
}

function parseGhTokens(ghArgs: string): {
  group: string;
  sub: string;
  repo?: string;
  number?: number;
} {
  const tokens = tokenizeSegment(ghArgs);
  let repo: string | undefined;
  let number: number | undefined;

  const urlMatch = ghArgs.match(GH_URL_REPO_RE);
  if (urlMatch) {
    repo = urlMatch[1];
    if (urlMatch[2]) number = Number(urlMatch[2]);
  }

  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "--repo" || tok === "-R") {
      const next = tokens[i + 1];
      if (next && REPO_SLUG_RE.test(next)) repo = next;
      i += 1;
      continue;
    }
    if (tok.startsWith("--repo=") || tok.startsWith("-R=")) {
      const val = tok.slice(tok.indexOf("=") + 1);
      if (REPO_SLUG_RE.test(val)) repo = val;
      continue;
    }
    if (tok.startsWith("-")) {
      if (VALUE_TAKING_GH_FLAGS.has(tok)) i += 1;
      continue;
    }
    positionals.push(tok);
  }

  const group = (positionals[0] ?? "").toLowerCase();
  const sub = (positionals[1] ?? "").toLowerCase();
  const arg2 = positionals[2];
  if (arg2) {
    if (!repo && REPO_SLUG_RE.test(arg2)) repo = arg2;
    if (!number && /^#?\d+$/.test(arg2)) number = Number(arg2.replace(/^#/, ""));
  }
  return { group, sub, ...(repo ? { repo } : {}), ...(number ? { number } : {}) };
}

function formatCallActionHint(action: string, argsObj: Record<string, unknown>): string {
  return `world_call_action(action="${action}", args=${JSON.stringify(argsObj)})`;
}

function evaluateGhPrCommand(
  sub: string,
  ghArgs: string,
  repo: string | undefined,
  number: number | undefined,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const repoArg = repo ?? "<owner>/<repo>";
  if (sub === "list") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.list",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置预算裁剪工具读取 GitHub PR 列表，而非 \`gh pr list\`（避免返回超大 body/bot 评论并节省上下文）。请改用：${formatCallActionHint("github.pr.list", { repo: repoArg, state: "open", limit: 15 })}`,
    };
  }
  if (!hasGitHubAccount) return null;

  if (sub === "view") {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<prNumber>" };
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.info",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置工具读取 PR 详情，而非 \`gh pr view\`。请改用：${formatCallActionHint("github.issue.info", argsObj)}（如需文件改动列表请用 github.pr.files，如需源码 diff 可使用 gh pr diff）。`,
    };
  }
  if (sub === "checks" && (repo || number)) {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<prNumber>" };
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.checks",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请使用内置工具查看 PR CI 检查状态：${formatCallActionHint("github.pr.checks", argsObj)}`,
    };
  }
  if (sub === "comment") {
    const scopeHint = `github/<botId>/repo/${repoArg}/pr/${number ?? "<prNumber>"}`;
    return {
      kind: "write_redirect",
      suggestedTool: "world_send_message",
      ...(repo ? { repo } : {}),
      reason: `禁止在 IM 会话中直接用本机 \`gh pr comment\` 冒充主人个人账号发言。请使用已授权的 GitHub App 通道：world_send_message(scopeKey="${scopeHint}", text="...")。`,
    };
  }
  if (sub === "review") {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<prNumber>", event: "COMMENT", body: "..." };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.review",
      ...(repo ? { repo } : {}),
      reason: `禁止在 IM 会话中直接用本机 \`gh pr review\` 冒充主人个人账号提交评审。请改用 GitHub App：${formatCallActionHint("github.pr.review", argsObj)}`,
    };
  }
  if (sub === "merge") {
    return {
      kind: "write_redirect",
      suggestedTool: "world_request_action",
      suggestedAction: "github_pr_merge",
      hardBlock: true,
      ...(repo ? { repo } : {}),
      reason: `合并 PR 属于高危不可逆操作，禁止在 IM 会话中直接执行 \`gh pr merge\`。请改用 world_request_action(action="github_pr_merge", ...) 提交本机审批。`,
    };
  }
  if (sub === "close" || sub === "reopen") {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<prNumber>", state: sub === "close" ? "closed" : "open" };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.state",
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新 PR 状态：${formatCallActionHint("github.issue.state", argsObj)}`,
    };
  }
  if (sub === "edit" && /--(?:add-label|remove-label|add-assignee|add-reviewer)\b/.test(ghArgs)) {
    const action = /--remove-label\b/.test(ghArgs)
      ? "github.label.remove"
      : /--add-assignee\b/.test(ghArgs)
        ? "github.assignees.set"
        : /--add-reviewer\b/.test(ghArgs)
          ? "github.pr.reviewers.request"
          : "github.label.add";
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<prNumber>" };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: action,
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新标签/指派人/审查人，而非本机 \`gh pr edit\`：${formatCallActionHint(action, argsObj)}`,
    };
  }
  return null;
}

function evaluateGhIssueCommand(
  sub: string,
  ghArgs: string,
  repo: string | undefined,
  number: number | undefined,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const repoArg = repo ?? "<owner>/<repo>";
  if (sub === "list") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.list",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置预算裁剪工具读取 GitHub Issue 列表，而非 \`gh issue list\`。请改用：${formatCallActionHint("github.issue.list", { repo: repoArg, state: "open", limit: 15 })}`,
    };
  }
  if (!hasGitHubAccount) return null;

  if (sub === "view") {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<issueNumber>" };
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.info",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置工具读取 Issue 详情，而非 \`gh issue view\`。请改用：${formatCallActionHint("github.issue.info", argsObj)}`,
    };
  }
  if (sub === "comment") {
    const scopeHint = `github/<botId>/repo/${repoArg}/issue/${number ?? "<issueNumber>"}`;
    return {
      kind: "write_redirect",
      suggestedTool: "world_send_message",
      ...(repo ? { repo } : {}),
      reason: `禁止在 IM 会话中直接用本机 \`gh issue comment\` 冒充主人个人账号评论。请使用 GitHub App 通道：world_send_message(scopeKey="${scopeHint}", text="...")。`,
    };
  }
  if (sub === "create") {
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.create",
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道创建 Issue，而非本机 \`gh issue create\`：${formatCallActionHint("github.issue.create", { repo: repoArg, title: "...", body: "..." })}`,
    };
  }
  if (sub === "close" || sub === "reopen") {
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<issueNumber>", state: sub === "close" ? "closed" : "open" };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.state",
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新 Issue 状态：${formatCallActionHint("github.issue.state", argsObj)}`,
    };
  }
  if (sub === "edit" && /--(?:add-label|remove-label|add-assignee)\b/.test(ghArgs)) {
    const action = /--remove-label\b/.test(ghArgs)
      ? "github.label.remove"
      : /--add-assignee\b/.test(ghArgs)
        ? "github.assignees.set"
        : "github.label.add";
    const argsObj: Record<string, unknown> = { repo: repoArg, number: number ?? "<issueNumber>" };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: action,
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新 Issue 标签/指派人：${formatCallActionHint(action, argsObj)}`,
    };
  }
  return null;
}

function evaluateGhApiCommand(
  ghArgs: string,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  if (/\bgraphql\b/i.test(ghArgs) && /\bmutation\b/i.test(ghArgs)) {
    if (!hasGitHubAccount) return null;
    if (/\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/i.test(ghArgs)) {
      return {
        kind: "write_redirect",
        suggestedTool: "world_request_action",
        suggestedAction: "github_pr_merge",
        hardBlock: true,
        reason: "合并 PR 属于高危不可逆操作，禁止通过 `gh api graphql` 合并。请改用 world_request_action(action=\"github_pr_merge\", ...) 提交本机审批。",
      };
    }
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "graphql_mutation",
      reason: "禁止在 IM 会话中通过 `gh api graphql` 发起 GitHub 写变更（会冒充主人个人账号）。请改用已授权的 GitHub App 通道（world_send_message / world_call_action / world_request_action）。",
    };
  }
  const apiMatch = ghArgs.match(GH_API_REPOS_RE);
  if (!apiMatch) return null;
  const repo = apiMatch[1]!;
  const tail = (apiMatch[2] ?? "").replace(/\/+$/, "").toLowerCase();

  const isExplicitGet = EXPLICIT_GET_RE.test(ghArgs);
  const isWrite = !isExplicitGet && (WRITE_HTTP_METHOD_RE.test(ghArgs) || WRITE_API_FIELD_RE.test(ghArgs));
  if (isWrite) {
    if (!hasGitHubAccount) return null;
    if (/^pulls\/\d+\/merge$/.test(tail)) {
      return {
        kind: "write_redirect",
        suggestedTool: "world_request_action",
        suggestedAction: "github_pr_merge",
        hardBlock: true,
        repo,
        reason: "合并 PR 属于高危不可逆操作，禁止通过 `gh api` 直接合并。请改用 world_request_action(action=\"github_pr_merge\", ...) 提交本机审批。",
      };
    }
    const methodMatch = ghArgs.match(WRITE_HTTP_METHOD_RE);
    const httpVerb = (methodMatch?.[1] ?? "POST").toUpperCase();
    const endpointGroup = tail.split("/")[0] || "root";
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: `api_${httpVerb}_${endpointGroup}`,
      repo,
      reason: `禁止在 IM 会话中直接用 \`gh api\` 发起 GitHub 写操作（会冒充主人个人账号）。请改用 world_send_message（评论）或 world_call_action（review / issue / label / assignees，传 args: { repo: "${repo}" }）。`,
    };
  }

  if (!tail || tail === "readme") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.repo.overview",
      repo,
      reason: `IM 会话请优先使用内置预算裁剪工具获取仓库概览/README/近期提交，而非 \`gh api\`：${formatCallActionHint("github.repo.overview", { repo })}`,
    };
  }
  if (tail === "commits") {
    const q = ghArgs.match(GH_API_QUERY_RE)?.[1] ?? "";
    if (/\b(?:sha|path|since|until)=/i.test(q)) return null;
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.repo.overview",
      repo,
      reason: `IM 会话请优先使用内置预算裁剪工具获取默认分支近期提交，而非 \`gh api\`：${formatCallActionHint("github.repo.overview", { repo })}`,
    };
  }
  if (tail === "pulls") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.list",
      repo,
      reason: `IM 会话请优先使用内置预算裁剪工具获取 PR 列表，而非 \`gh api\`：${formatCallActionHint("github.pr.list", { repo, state: "open", limit: 15 })}`,
    };
  }
  if (tail === "issues") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.list",
      repo,
      reason: `IM 会话请优先使用内置预算裁剪工具获取 Issue 列表，而非 \`gh api\`：${formatCallActionHint("github.issue.list", { repo, state: "open", limit: 15 })}`,
    };
  }
  if (!hasGitHubAccount) return null;
  const singleNum = tail.match(/^(?:issues|pulls)\/(\d+)$/);
  if (singleNum) {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.info",
      repo,
      reason: `IM 会话请优先使用内置工具获取 Issue/PR 详情，而非 \`gh api\`：${formatCallActionHint("github.issue.info", { repo, number: Number(singleNum[1]) })}`,
    };
  }
  const prFiles = tail.match(/^pulls\/(\d+)\/files$/);
  if (prFiles) {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.files",
      repo,
      reason: `IM 会话请优先使用内置工具获取 PR 变更文件列表，而非 \`gh api\`：${formatCallActionHint("github.pr.files", { repo, number: Number(prFiles[1]) })}`,
    };
  }
  return null;
}

function evaluateSingleGhInvocation(
  ghArgs: string,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const { group, sub, repo, number } = parseGhTokens(ghArgs);
  if (group === "pr") return evaluateGhPrCommand(sub, ghArgs, repo, number, hasGitHubAccount);
  if (group === "issue") return evaluateGhIssueCommand(sub, ghArgs, repo, number, hasGitHubAccount);
  if (group === "repo" && sub === "view") {
    const repoArg = repo ?? "<owner>/<repo>";
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.repo.overview",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置预算裁剪工具获取仓库概览（元数据 + 近期提交 + 裁剪 README），而非 \`gh repo view\`。请改用：${formatCallActionHint("github.repo.overview", { repo: repoArg })}`,
    };
  }
  if (group === "api") return evaluateGhApiCommand(ghArgs, hasGitHubAccount);
  return null;
}

function decisionKeyPart(decision: ImGitHubCliGuardDecision): string {
  return `${decision.kind}:${decision.suggestedAction ?? decision.suggestedTool}:${(decision.repo ?? "").toLowerCase()}`;
}

function finalizeDecision(
  chosen: ImGitHubCliGuardDecision,
  allDecisions: ImGitHubCliGuardDecision[],
  rawCmd: string,
): ImGitHubCliGuardDecision {
  const uniqueParts = Array.from(new Set(allDecisions.map(decisionKeyPart))).sort();
  const escalationKey = uniqueParts.join("+");
  const allowPersonalOverride = !chosen.hardBlock && hasUnquotedPersonalGhMarker(rawCmd);
  const suffix = chosen.hardBlock
    ? ""
    : chosen.kind === "read_redirect"
      ? READ_ESCALATION_SUFFIX
      : WRITE_ESCALATION_SUFFIX;
  return {
    ...chosen,
    escalationKey,
    allowPersonalOverride,
    reason: suffix ? `${chosen.reason}${suffix}` : chosen.reason,
  };
}

/**
 * Evaluates whether an exec/shell tool call inside an IM turn should be
 * nudged/redirected to World's builtin GitHub actions.
 * Returns `null` when the call should be allowed through untouched.
 */
export function evaluateImGitHubCliGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  opts: ImGitHubCliGuardOptions,
): ImGitHubCliGuardDecision | null {
  if (opts.triggerTier === "local_desktop") return null;
  if (!EXEC_TOOL_NAMES.has(toolName.toLowerCase())) return null;

  const rawCmd = extractCommandString(args);
  if (!rawCmd) return null;
  const ghInvocations = extractAllGhInvocations(rawCmd);
  if (ghInvocations.length === 0) return null;

  const hasGitHubAccount = opts.hasGitHubAccount === true;
  const matched: ImGitHubCliGuardDecision[] = [];
  let firstReadDecision: ImGitHubCliGuardDecision | null = null;
  let firstWriteDecision: ImGitHubCliGuardDecision | null = null;
  for (const ghArgs of ghInvocations) {
    const decision = evaluateSingleGhInvocation(ghArgs, hasGitHubAccount);
    if (!decision) continue;
    matched.push(decision);
    if (decision.hardBlock) return finalizeDecision(decision, matched, rawCmd);
    if (decision.kind === "write_redirect" && !firstWriteDecision) firstWriteDecision = decision;
    if (decision.kind === "read_redirect" && !firstReadDecision) firstReadDecision = decision;
  }
  const chosen = firstWriteDecision ?? firstReadDecision;
  return chosen ? finalizeDecision(chosen, matched, rawCmd) : null;
}
