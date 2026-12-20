/**
 * GitHub REST Actions Dispatcher — thin router delegating to:
 * - `./github-pr-actions.ts`: `github.pr.files`, `github.pr.checks`, `github.pr.review`, `github.pr.reviewers.request`, `github.pr.merge`
 * - `./github-issue-actions.ts`: `github.issue.create`, `github.issue.info`, `github.issue.state`, `github.label.*`, `github.assignees.set`, `reaction.add`, `fetchGitHubIssuePrHistory`
 *
 * ZERO imports from `./github-transport.js`.
 */
import {
  parseGitHubScopePath,
  type WorldGitHubResourceKind,
} from "../../shared/vocabulary.js";
import { parseIssueNumber, parseRepoSlug } from "./github-auth.js";
import {
  executeGitHubIssueAction,
  executeGitHubIssueCreate,
  fetchGitHubIssuePrHistory,
  normalizeGitHubReaction,
} from "./github-issue-actions.js";
import {
  executeGitHubPrAction,
  GITHUB_PR_ACTION_NAMES,
  type GitHubActionRequest,
  type GitHubActionResult,
  type GitHubActionsContext,
  type ParsedGitHubTarget,
} from "./github-pr-actions.js";

export {
  fetchGitHubIssuePrHistory,
  normalizeGitHubReaction,
  type GitHubActionRequest,
  type GitHubActionResult,
  type GitHubActionsContext,
  type ParsedGitHubTarget,
};

function normalizeGitHubResourceKind(raw: unknown): WorldGitHubResourceKind | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "pr" || lower === "pull" || lower === "pull_request") return "pr";
  if (lower === "discussion") return "discussion";
  if (lower === "issue") return "issue";
  return null;
}

/** Parses `{ owner, repo }` without requiring a specific Issue/PR/Discussion number. */
export function parseGitHubRepoTarget(input: {
  scopeKey?: string;
  chatId?: string;
  args?: Record<string, unknown>;
}): { owner: string; repo: string } | null {
  let owner = typeof input.args?.owner === "string" ? input.args.owner.trim() : "";
  let repo = typeof input.args?.repo === "string" ? input.args.repo.trim() : "";

  if ((!owner || !repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

  if ((!owner || !repo) && input.scopeKey) {
    const parsedScope = parseGitHubScopePath(input.scopeKey);
    if (parsedScope) {
      owner = owner || parsedScope.owner;
      repo = repo || parsedScope.repo;
    } else {
      const repoMatch = /\/repo\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(input.scopeKey);
      if (repoMatch) {
        owner = owner || repoMatch[1]!;
        repo = repo || repoMatch[2]!;
      }
    }
  }

  if ((!owner || !repo) && input.chatId) {
    const trimmed = input.chatId.trim();
    const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(trimmed);
    const slugSource = hashMatch ? hashMatch[1]! : trimmed;
    const pathMatch = /^([^/]+)\/([^/]+)\/(?:issue|pr|discussion)\/\d+$/i.exec(trimmed);
    if (pathMatch) {
      owner = owner || pathMatch[1]!;
      repo = repo || pathMatch[2]!;
    } else {
      const parsed = parseRepoSlug(slugSource);
      if (parsed) {
        owner = owner || parsed.owner;
        repo = repo || parsed.repo;
      }
    }
  }

  if (!owner || !repo) return null;
  return { owner, repo };
}

/** Parses `{ owner, repo, issueNumber, number, resourceKind }` from `args`, `chatId`/`threadId`, or `scopeKey`. */
export function parseGitHubTarget(input: {
  scopeKey?: string;
  chatId?: string;
  threadId?: string;
  args?: Record<string, unknown>;
}): ParsedGitHubTarget | null {
  let owner = typeof input.args?.owner === "string" ? input.args.owner.trim() : "";
  let repo = typeof input.args?.repo === "string" ? input.args.repo.trim() : "";
  let resourceKind: WorldGitHubResourceKind | null = normalizeGitHubResourceKind(
    input.args?.resourceKind,
  );
  const prArgNum = parseIssueNumber(input.args?.prNumber);
  const discArgNum = parseIssueNumber(input.args?.discussionNumber);
  let issueNumber =
    parseIssueNumber(input.args?.issueNumber) ??
    prArgNum ??
    discArgNum ??
    parseIssueNumber(input.args?.number) ??
    parseIssueNumber(input.threadId);

  if (!resourceKind && prArgNum) resourceKind = "pr";
  if (!resourceKind && discArgNum) resourceKind = "discussion";

  if ((!owner || !repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

  if (input.scopeKey) {
    const parsedScope = parseGitHubScopePath(input.scopeKey);
    if (parsedScope) {
      if (!owner) owner = parsedScope.owner;
      if (!repo) repo = parsedScope.repo;
      if (!issueNumber) issueNumber = parsedScope.number;
      if (!resourceKind) resourceKind = parsedScope.resourceKind;
    } else {
      const scopeMatch = /\/repo\/([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)(?:\/|$)/i.exec(
        input.scopeKey,
      );
      if (scopeMatch) {
        if (!owner) owner = scopeMatch[1]!;
        if (!repo) repo = scopeMatch[2]!;
        if (!issueNumber) issueNumber = parseIssueNumber(scopeMatch[4]);
        if (!resourceKind) resourceKind = normalizeGitHubResourceKind(scopeMatch[3]);
      }
    }
  }

  if (input.chatId) {
    const trimmed = input.chatId.trim();
    const pathMatch = /^([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)$/i.exec(trimmed);
    if (pathMatch) {
      if (!owner) owner = pathMatch[1]!;
      if (!repo) repo = pathMatch[2]!;
      if (!issueNumber) issueNumber = parseIssueNumber(pathMatch[4]);
      if (!resourceKind) resourceKind = normalizeGitHubResourceKind(pathMatch[3]);
    } else {
      const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(trimmed);
      if (hashMatch) {
        const parsed = parseRepoSlug(hashMatch[1]!);
        if (parsed && (!owner || !repo)) {
          owner = parsed.owner;
          repo = parsed.repo;
        }
        if (!issueNumber) issueNumber = parseIssueNumber(hashMatch[2]);
      } else if (!owner || !repo) {
        const parsed = parseRepoSlug(trimmed);
        if (parsed) {
          owner = parsed.owner;
          repo = parsed.repo;
        }
      }
    }
  }

  if (!owner || !repo || !issueNumber) return null;
  const finalKind: WorldGitHubResourceKind = resourceKind ?? "issue";
  return { owner, repo, issueNumber, number: issueNumber, resourceKind: finalKind };
}

export async function executeGitHubRestAction(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
): Promise<GitHubActionResult> {
  if (req.action === "github.issue.create") {
    const repoTarget = parseGitHubRepoTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      args: req.args,
    });
    if (!repoTarget) {
      return {
        ok: false,
        action: req.action,
        errorCode: "invalid_github_target",
        errorMessage: "无法解析 GitHub 目标仓库（请提供 owner/repo 或 repository 参数）。",
      };
    }
    return executeGitHubIssueCreate(ctx, req, repoTarget);
  }

  const target = parseGitHubTarget({
    scopeKey: req.scopeKey,
    chatId: req.chatId,
    threadId: req.threadId,
    args: req.args,
  });
  if (!target) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_github_target",
      errorMessage: "无法解析 GitHub 仓库与 Issue/PR 编号。",
    };
  }

  if (GITHUB_PR_ACTION_NAMES.has(req.action)) {
    return executeGitHubPrAction(ctx, req, target);
  }

  return executeGitHubIssueAction(ctx, req, target);
}
