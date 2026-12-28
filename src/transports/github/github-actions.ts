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
import { isValidGitHubSegment, parseIssueNumber, parseRepoSlug } from "./github-auth.js";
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
import {
  executeGitHubRepoReadAction,
  executePublicGitHubRepoReadAction,
  GITHUB_REPO_READ_ACTIONS,
} from "./github-repo-read.js";

export {
  executePublicGitHubRepoReadAction,
  fetchGitHubIssuePrHistory,
  GITHUB_REPO_READ_ACTIONS,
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

  if (!owner && repo.includes("/")) {
    const parsed = parseRepoSlug(repo);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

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

  if (!isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) return null;
  return { owner, repo };
}

interface MutableGitHubTarget {
  owner: string;
  repo: string;
  issueNumber: number | null;
  resourceKind: WorldGitHubResourceKind | null;
}

function applyScopeKeyTarget(target: MutableGitHubTarget, scopeKey: string): void {
  const parsedScope = parseGitHubScopePath(scopeKey);
  if (parsedScope) {
    if (!target.owner) target.owner = parsedScope.owner;
    if (!target.repo) target.repo = parsedScope.repo;
    if (!target.issueNumber) target.issueNumber = parsedScope.number;
    if (!target.resourceKind) target.resourceKind = parsedScope.resourceKind;
    return;
  }
  const scopeMatch = /\/repo\/([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)(?:\/|$)/i.exec(
    scopeKey,
  );
  if (!scopeMatch) return;
  if (!target.owner) target.owner = scopeMatch[1]!;
  if (!target.repo) target.repo = scopeMatch[2]!;
  if (!target.issueNumber) target.issueNumber = parseIssueNumber(scopeMatch[4]);
  if (!target.resourceKind) target.resourceKind = normalizeGitHubResourceKind(scopeMatch[3]);
}

function applyChatIdTarget(target: MutableGitHubTarget, chatId: string): void {
  const trimmed = chatId.trim();
  const pathMatch = /^([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)$/i.exec(trimmed);
  if (pathMatch) {
    if (!target.owner) target.owner = pathMatch[1]!;
    if (!target.repo) target.repo = pathMatch[2]!;
    if (!target.issueNumber) target.issueNumber = parseIssueNumber(pathMatch[4]);
    if (!target.resourceKind) target.resourceKind = normalizeGitHubResourceKind(pathMatch[3]);
    return;
  }
  const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(trimmed);
  if (hashMatch) {
    const parsed = parseRepoSlug(hashMatch[1]!);
    if (parsed && (!target.owner || !target.repo)) {
      target.owner = parsed.owner;
      target.repo = parsed.repo;
    }
    if (!target.issueNumber) target.issueNumber = parseIssueNumber(hashMatch[2]);
    return;
  }
  if (!target.owner || !target.repo) {
    const parsed = parseRepoSlug(trimmed);
    if (parsed) {
      target.owner = parsed.owner;
      target.repo = parsed.repo;
    }
  }
}

/** Parses `{ owner, repo, issueNumber, number, resourceKind }` from `args`, `chatId`/`threadId`, or `scopeKey`. */
export function parseGitHubTarget(input: {
  scopeKey?: string;
  chatId?: string;
  threadId?: string;
  args?: Record<string, unknown>;
}): ParsedGitHubTarget | null {
  const prArgNum = parseIssueNumber(input.args?.prNumber);
  const discArgNum = parseIssueNumber(input.args?.discussionNumber);
  const target: MutableGitHubTarget = {
    owner: typeof input.args?.owner === "string" ? input.args.owner.trim() : "",
    repo: typeof input.args?.repo === "string" ? input.args.repo.trim() : "",
    resourceKind: normalizeGitHubResourceKind(input.args?.resourceKind),
    issueNumber:
      parseIssueNumber(input.args?.issueNumber) ??
      prArgNum ??
      discArgNum ??
      parseIssueNumber(input.args?.number) ??
      parseIssueNumber(input.threadId),
  };

  if (!target.resourceKind && prArgNum) target.resourceKind = "pr";
  if (!target.resourceKind && discArgNum) target.resourceKind = "discussion";

  if (!target.owner && target.repo.includes("/")) {
    const parsed = parseRepoSlug(target.repo);
    if (parsed) {
      target.owner = parsed.owner;
      target.repo = parsed.repo;
    } else {
      target.repo = "";
    }
  }

  if ((!target.owner || !target.repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      target.owner = parsed.owner;
      target.repo = parsed.repo;
    }
  }

  if (input.scopeKey) applyScopeKeyTarget(target, input.scopeKey);
  if (input.chatId) applyChatIdTarget(target, input.chatId);

  if (!isValidGitHubSegment(target.owner) || !isValidGitHubSegment(target.repo) || !target.issueNumber) {
    return null;
  }
  const finalKind: WorldGitHubResourceKind = target.resourceKind ?? "issue";
  return {
    owner: target.owner,
    repo: target.repo,
    issueNumber: target.issueNumber,
    number: target.issueNumber,
    resourceKind: finalKind,
  };
}

export async function executeGitHubRestAction(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
): Promise<GitHubActionResult> {
  if (GITHUB_REPO_READ_ACTIONS.has(req.action)) {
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
        errorMessage: '无法解析 GitHub 目标仓库（请提供 args: { repo: "owner/repo" }）。',
      };
    }
    return executeGitHubRepoReadAction(ctx, repoTarget.owner, repoTarget.repo, req);
  }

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
