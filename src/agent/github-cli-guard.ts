/**
 * Mechanical Harness guard for IM sessions that redirects covered `gh` CLI shell
 * calls to World's budgeted, authorized builtin GitHub tools (`world_call_action`,
 * `world_send_message`, `world_request_action`).
 *
 * Design invariants:
 * - NEVER interferes with `local_desktop` turns (returns `null` immediately).
 * - NEVER blocks legitimate local dev or uncovered commands (`git *`, `gh pr diff`,
 *   `gh pr checkout`, `gh run *`, `gh workflow *`, `gh release *`, `gh auth *`,
 *   `gh repo clone`, `gh repo list`, `gh search *`, `vitest`, `grep`, etc.).
 * - Catches direct `gh ...`, PowerShell-prefixed `[Console]::...; gh ...`, and
 *   Python subprocess `['gh', 'pr', ...]` invocations inside IM turns.
 *
 * Zero dependencies; strict L5 leaf module.
 */

const EXEC_TOOL_NAMES = new Set(["exec_command", "run_command", "bash", "shell"]);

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

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FLAG_REPO_RE = /(?:--repo|-R)(?:=|\s+)["']?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)["']?/;
const GH_URL_REPO_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/(?:pull|issues)\/(\d+))?/i;
const GH_API_REPOS_RE = /\brepos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/([^\s"'`?]+))?/;
const WRITE_HTTP_METHOD_RE = /(?:-X|--method)(?:=|\s+)["']?(POST|PATCH|PUT|DELETE)["']?/i;
const WRITE_API_FIELD_RE = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:=|\s)/;

export interface ImGitHubCliGuardDecision {
  kind: "read_redirect" | "write_redirect";
  suggestedTool: "world_call_action" | "world_send_message" | "world_request_action";
  suggestedAction?: string;
  repo?: string;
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

function stripLeadingPrefix(segment: string): string {
  let s = segment.trim();
  // Strip leading PowerShell call operator `&` or POSIX env assignments `FOO=bar`
  s = s.replace(/^&\s+/, "");
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "");
  }
  return s.trim();
}

function extractPythonSubprocessGh(text: string): string | undefined {
  if (!/(?:^|[\s;&|])(?:python3?|py)(?:\.exe)?\s+/i.test(text)) return undefined;
  const listMatch = text.match(/\[\s*["']gh(?:\.exe)?["']\s*,\s*["'](pr|issue|repo|api)["']([^\]]*)\]/i);
  if (listMatch) {
    const rest = listMatch[2]!.replace(/["',]/g, " ").replace(/\s+/g, " ").trim();
    return `${listMatch[1]!.toLowerCase()} ${rest}`.trim();
  }
  const strMatch = text.match(/["']gh(?:\.exe)?\s+((?:pr|issue|repo|api)\b[^"']*)["']/i);
  return strMatch ? strMatch[1]!.trim() : undefined;
}

function extractGhCommandText(rawCmd: string): string | undefined {
  const segments = rawCmd.split(/(?:&&|\|\||;|\r?\n|\|)/);
  for (const seg of segments) {
    const cleaned = stripLeadingPrefix(seg);
    if (!cleaned) continue;
    const firstToken = cleaned.split(/\s+/)[0]?.replace(/^["']|["']$/g, "").toLowerCase() ?? "";
    const baseBin = firstToken.split(/[\\/]/).pop() ?? firstToken;
    if (NON_GH_LEADING_BINARIES.has(baseBin)) continue;
    if (baseBin === "gh" || baseBin === "gh.exe") {
      return cleaned.replace(/^["']?[^\s"']*gh(?:\.exe)?["']?\s*/i, "");
    }
  }
  return extractPythonSubprocessGh(rawCmd);
}

function extractRepoAndNumber(ghArgs: string, positionalIndex: number): { repo?: string; number?: number } {
  let repo: string | undefined;
  let number: number | undefined;

  const flagMatch = ghArgs.match(FLAG_REPO_RE);
  if (flagMatch) repo = flagMatch[1];

  const urlMatch = ghArgs.match(GH_URL_REPO_RE);
  if (urlMatch) {
    repo = repo ?? urlMatch[1];
    if (urlMatch[2]) number = Number(urlMatch[2]);
  }

  const tokens = ghArgs.split(/\s+/).filter(Boolean);
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!.replace(/^["']|["']$/g, "");
    if (tok.startsWith("-")) {
      // Skip value for common flags that take an argument
      if (/^(--repo|-R|--state|-s|--limit|-L|--json|--jq|--template|-t|--body|-b|--title|--head|-H|--base|-B|-X|--method|-f|-F)$/.test(tok)) {
        i += 1;
      }
      continue;
    }
    positionals.push(tok);
  }

  const cand = positionals[positionalIndex];
  if (cand) {
    if (!repo && REPO_SLUG_RE.test(cand)) repo = cand;
    if (!number && /^#?\d+$/.test(cand)) number = Number(cand.replace(/^#/, ""));
  }
  return { ...(repo ? { repo } : {}), ...(number ? { number } : {}) };
}

function formatCallActionHint(action: string, argsObj: Record<string, unknown>): string {
  return `world_call_action(action="${action}", args=${JSON.stringify(argsObj)})`;
}

function evaluateGhPrCommand(
  sub: string,
  ghArgs: string,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const { repo, number } = extractRepoAndNumber(ghArgs, 2);
  const repoArg = repo ?? "<owner>/<repo>";

  if (sub === "list") {
    const hint = formatCallActionHint("github.pr.list", { repo: repoArg, state: "open", limit: 15 });
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.list",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置预算裁剪工具读取 GitHub PR 列表，而非 \`gh pr list\`（避免返回超大 body/bot 评论并节省上下文）。请改用：${hint}`,
    };
  }
  if (sub === "view") {
    const argsObj: Record<string, unknown> = { repo: repoArg, ...(number ? { number } : { number: "<prNumber>" }) };
    const hint = formatCallActionHint("github.issue.info", argsObj);
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.info",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置工具读取 PR 详情，而非 \`gh pr view\`。请改用：${hint}（如需看文件改动列表再用 github.pr.files，如需看源码 diff 可使用 gh pr diff）。`,
    };
  }
  if (sub === "checks" && (repo || number)) {
    const argsObj: Record<string, unknown> = { repo: repoArg, ...(number ? { number } : { number: "<prNumber>" }) };
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.pr.checks",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请使用内置工具查看 PR CI 检查状态：${formatCallActionHint("github.pr.checks", argsObj)}`,
    };
  }
  if (!hasGitHubAccount) return null;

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
    const argsObj: Record<string, unknown> = { repo: repoArg, ...(number ? { number } : { number: "<prNumber>" }), event: "COMMENT", body: "..." };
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
      ...(repo ? { repo } : {}),
      reason: `合并 PR 属于高危不可逆操作，禁止在 IM 会话中直接执行 \`gh pr merge\`。请改用 world_request_action(action="github_pr_merge", ...) 提交本机审批。`,
    };
  }
  if (sub === "edit" && /--(?:add-label|remove-label|add-assignee)\b/.test(ghArgs)) {
    const action = /--remove-label\b/.test(ghArgs)
      ? "github.label.remove"
      : /--add-assignee\b/.test(ghArgs)
        ? "github.assignees.set"
        : "github.label.add";
    const argsObj: Record<string, unknown> = { repo: repoArg, ...(number ? { number } : { number: "<prNumber>" }) };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: action,
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新标签/指派人，而非本机 \`gh pr edit\`：${formatCallActionHint(action, argsObj)}`,
    };
  }
  return null;
}

function evaluateGhIssueCommand(
  sub: string,
  ghArgs: string,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const { repo, number } = extractRepoAndNumber(ghArgs, 2);
  const repoArg = repo ?? "<owner>/<repo>";

  if (sub === "list") {
    const hint = formatCallActionHint("github.issue.list", { repo: repoArg, state: "open", limit: 15 });
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.list",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置预算裁剪工具读取 GitHub Issue 列表，而非 \`gh issue list\`。请改用：${hint}`,
    };
  }
  if (sub === "view") {
    const argsObj: Record<string, unknown> = { repo: repoArg, ...(number ? { number } : { number: "<issueNumber>" }) };
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.info",
      ...(repo ? { repo } : {}),
      reason: `IM 会话请优先使用内置工具读取 Issue 详情，而非 \`gh issue view\`。请改用：${formatCallActionHint("github.issue.info", argsObj)}`,
    };
  }
  if (!hasGitHubAccount) return null;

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
    const hint = formatCallActionHint("github.issue.create", { repo: repoArg, title: "...", body: "..." });
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.create",
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道创建 Issue，而非本机 \`gh issue create\`：${hint}`,
    };
  }
  if (sub === "close" || sub === "reopen") {
    const argsObj: Record<string, unknown> = {
      repo: repoArg,
      ...(number ? { number } : { number: "<issueNumber>" }),
      state: sub === "close" ? "closed" : "open",
    };
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.issue.state",
      ...(repo ? { repo } : {}),
      reason: `请使用已授权的 GitHub App 通道更新 Issue 状态：${formatCallActionHint("github.issue.state", argsObj)}`,
    };
  }
  return null;
}

function evaluateGhApiCommand(
  ghArgs: string,
  hasGitHubAccount: boolean,
): ImGitHubCliGuardDecision | null {
  const apiMatch = ghArgs.match(GH_API_REPOS_RE);
  if (!apiMatch) return null;
  const repo = apiMatch[1]!;
  const tail = (apiMatch[2] ?? "").replace(/\/+$/, "").toLowerCase();

  const isWrite = WRITE_HTTP_METHOD_RE.test(ghArgs) || WRITE_API_FIELD_RE.test(ghArgs);
  if (isWrite) {
    if (!hasGitHubAccount) return null;
    return {
      kind: "write_redirect",
      suggestedTool: "world_call_action",
      repo,
      reason: `禁止在 IM 会话中直接用 \`gh api\` 发起 GitHub 写操作（会冒充主人个人账号）。请改用 world_send_message（评论）或 world_call_action（review / issue / label / assignees，传 args: { repo: "${repo}" }）。`,
    };
  }

  if (!tail || tail === "commits" || tail === "readme") {
    return {
      kind: "read_redirect",
      suggestedTool: "world_call_action",
      suggestedAction: "github.repo.overview",
      repo,
      reason: `IM 会话请优先使用内置预算裁剪工具获取仓库概览/README/近期提交，而非 \`gh api\`：${formatCallActionHint("github.repo.overview", { repo })}`,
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

/**
 * Evaluates whether an exec/shell tool call inside an IM turn should be
 * mechanically redirected to World's builtin GitHub actions.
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
  const ghArgs = extractGhCommandText(rawCmd);
  if (!ghArgs) return null;

  const tokens = ghArgs.split(/\s+/).filter(Boolean);
  const group = tokens[0]?.toLowerCase() ?? "";
  const sub = tokens[1]?.toLowerCase() ?? "";
  const hasGitHubAccount = opts.hasGitHubAccount !== false;

  if (group === "pr") return evaluateGhPrCommand(sub, ghArgs, hasGitHubAccount);
  if (group === "issue") return evaluateGhIssueCommand(sub, ghArgs, hasGitHubAccount);
  if (group === "repo" && sub === "view") {
    const { repo } = extractRepoAndNumber(ghArgs, 2);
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
