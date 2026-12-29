/**
 * GitHub PR REST Actions Module:
 * - `github.pr.files` (with large-PR diff budget: `maxFiles`, `maxPatchCharsPerFile`, `maxTotalPatchChars`)
 * - `github.pr.checks`, `github.pr.review`, `github.pr.reviewers.request`
 * - `github.pr.merge` (with structured 405/409 merge-conflict recovery metadata)
 *
 * ZERO imports from `./github-actions.js`, `./github-issue-actions.js`, or `./github-transport.js`.
 */
import type { WorldChatKind, WorldGitHubResourceKind } from "../../shared/vocabulary.js";
import { isRecord, type WorldTransportActionResult } from "../types.js";
import {
  formatGitHubIntegrationError,
  type CachedGitHubIssueMeta,
  type GitHubAuthClient,
} from "./github-auth.js";

const DEFAULT_PR_MAX_FILES = 30;
const DEFAULT_PR_FILE_PATCH_CHARS = 3_000;
const DEFAULT_PR_TOTAL_PATCH_CHARS = 24_000;

const VALID_PR_REVIEW_EVENTS = new Set(["COMMENT", "APPROVE", "REQUEST_CHANGES"]);
const VALID_PR_MERGE_METHODS = new Set(["merge", "squash", "rebase"]);

export interface ParsedGitHubTarget {
  owner: string;
  repo: string;
  issueNumber: number;
  number: number;
  resourceKind: WorldGitHubResourceKind;
}

export type GitHubActionResult = WorldTransportActionResult & {
  conflict?: boolean;
  mergeableState?: string;
  suggestedAction?: string;
  httpStatus?: number;
  detail?: string;
};

export interface GitHubActionRequest {
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface GitHubActionsContext {
  botId: string;
  apiBaseUrl: string;
  auth: GitHubAuthClient;
  seenIssueIds: Set<string>;
  issueMetaCache: Map<string, CachedGitHubIssueMeta>;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(min, Math.min(max, Math.floor(raw)));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Math.max(min, Math.min(max, Math.floor(Number(raw.trim()))));
  }
  return fallback;
}

export const GITHUB_PR_ACTION_NAMES = new Set([
  "github.pr.files",
  "github.pr.checks",
  "github.pr.review",
  "github.pr.reviewers.request",
  "github.pr.merge",
]);

function applyPatchBudget(
  rawPatch: string,
  maxPerFile: number,
  remainingBudget: number,
): { patch: string; nextBudget: number; truncated: boolean } {
  let p = rawPatch;
  let truncated = false;
  if (p.length > maxPerFile) {
    p = `${p.slice(0, maxPerFile)}\n... [truncated]`;
    truncated = true;
  }
  if (remainingBudget <= 0) {
    return {
      patch: "[truncated: total patch size limit reached]",
      nextBudget: 0,
      truncated: true,
    };
  }
  if (p.length > remainingBudget) {
    return {
      patch: `${p.slice(0, remainingBudget)}\n... [truncated]`,
      nextBudget: 0,
      truncated: true,
    };
  }
  return { patch: p, nextBudget: remainingBudget - p.length, truncated };
}

async function handleGitHubPrFiles(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const maxFiles = clampInt(req.args?.maxFiles, DEFAULT_PR_MAX_FILES, 1, 100);
  const rawIncludePatch = req.args?.includePatch;
  const includePatch =
    rawIncludePatch !== undefined
      ? rawIncludePatch === true || rawIncludePatch === "true"
      : req.args?.maxPatchCharsPerFile != null || req.args?.maxTotalPatchChars != null;
  const maxPatchCharsPerFile = clampInt(
    req.args?.maxPatchCharsPerFile,
    DEFAULT_PR_FILE_PATCH_CHARS,
    100,
    50_000,
  );
  const maxTotalPatchChars = clampInt(
    req.args?.maxTotalPatchChars,
    DEFAULT_PR_TOTAL_PATCH_CHARS,
    500,
    200_000,
  );

  const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/files?per_page=100`);
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok || !Array.isArray(body)) {
    const msg =
      isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_files_${res.status}`,
      errorMessage: ctx.auth.redact(msg),
    };
  }

  const validItems = body.filter((item): item is Record<string, unknown> => isRecord(item));
  const totalFiles = validItems.length;
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const item of validItems) {
    totalAdditions += typeof item.additions === "number" ? item.additions : 0;
    totalDeletions += typeof item.deletions === "number" ? item.deletions : 0;
  }

  const selectedItems = validItems.slice(0, maxFiles);
  const returnedFiles = selectedItems.length;
  const truncatedFiles = Math.max(0, totalFiles - returnedFiles);

  let remainingPatchBudget = maxTotalPatchChars;
  let truncatedPatchCount = 0;
  const files: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
  }> = [];

  for (const item of selectedItems) {
    const additions = typeof item.additions === "number" ? item.additions : 0;
    const deletions = typeof item.deletions === "number" ? item.deletions : 0;
    const changes = typeof item.changes === "number" ? item.changes : additions + deletions;

    let patch: string | undefined;
    if (includePatch && typeof item.patch === "string") {
      const budgeted = applyPatchBudget(item.patch, maxPatchCharsPerFile, remainingPatchBudget);
      remainingPatchBudget = budgeted.nextBudget;
      if (budgeted.truncated) truncatedPatchCount += 1;
      patch = budgeted.patch;
    }

    files.push({
      filename: typeof item.filename === "string" ? item.filename : "",
      status: typeof item.status === "string" ? item.status : "modified",
      additions,
      deletions,
      changes,
      ...(patch !== undefined ? { patch } : {}),
    });
  }

  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      fileCount: returnedFiles,
      totalFiles,
      returnedFiles,
      truncatedFiles,
      truncatedPatchCount,
      totalAdditions,
      totalDeletions,
      truncated: truncatedFiles > 0 || truncatedPatchCount > 0,
      ...(!includePatch
        ? {
            patchesOmitted: true,
            hint: "Diff patches omitted by default to save context; pass args: { includePatch: true } to inspect code diffs.",
          }
        : {}),
      files,
    },
  };
}

async function handleGitHubPrChecks(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const prRes = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}`);
  const prBody = (await prRes.json().catch(() => null)) as Record<string, unknown> | null;
  if (!prRes.ok || !prBody) {
    const msg = typeof prBody?.message === "string" ? prBody.message : `HTTP ${prRes.status}`;
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_checks_${prRes.status}`,
      errorMessage: ctx.auth.redact(msg),
    };
  }
  const head = isRecord(prBody.head) ? prBody.head : null;
  const sha = typeof head?.sha === "string" ? head.sha.trim() : "";
  if (!sha) {
    return {
      ok: false,
      action: req.action,
      errorCode: "github_pr_checks_no_sha",
      errorMessage: `无法获取 PR #${issueNumber} 的 head commit SHA。`,
    };
  }

  const [checkRunsRes, statusRes] = await Promise.all([
    ctx.auth.fetchWithAuth(`${repoBase}/commits/${encodeURIComponent(sha)}/check-runs?per_page=50`),
    ctx.auth.fetchWithAuth(`${repoBase}/commits/${encodeURIComponent(sha)}/status`),
  ]);

  const checkRunsBody = checkRunsRes.ok
    ? ((await checkRunsRes.json().catch(() => null)) as Record<string, unknown> | null)
    : null;
  const statusBody = statusRes.ok
    ? ((await statusRes.json().catch(() => null)) as Record<string, unknown> | null)
    : null;

  if (!checkRunsRes.ok && !statusRes.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_checks_${checkRunsRes.status}`,
      errorMessage: `获取 PR #${issueNumber} 检查状态失败（HTTP ${checkRunsRes.status}）。`,
    };
  }

  let passed = 0;
  let failed = 0;
  let pending = 0;

  const rawRuns = Array.isArray(checkRunsBody?.check_runs) ? checkRunsBody.check_runs : [];
  const checkRuns = rawRuns
    .filter((r): r is Record<string, unknown> => isRecord(r))
    .map((r) => {
      const status = typeof r.status === "string" ? r.status : "queued";
      const conclusion = typeof r.conclusion === "string" ? r.conclusion : null;
      if (status !== "completed") {
        pending++;
      } else if (
        conclusion === "success" ||
        conclusion === "neutral" ||
        conclusion === "skipped"
      ) {
        passed++;
      } else {
        failed++;
      }
      return {
        name: typeof r.name === "string" ? r.name : "",
        status,
        conclusion,
        htmlUrl: typeof r.html_url === "string" ? r.html_url : "",
      };
    });

  const rawStatuses = Array.isArray(statusBody?.statuses) ? statusBody.statuses : [];
  const statuses = rawStatuses
    .filter((s): s is Record<string, unknown> => isRecord(s))
    .map((s) => {
      const state = typeof s.state === "string" ? s.state : "pending";
      if (state === "success") passed++;
      else if (state === "pending") pending++;
      else failed++;
      return {
        context: typeof s.context === "string" ? s.context : "",
        state,
        description: typeof s.description === "string" ? s.description : "",
        targetUrl: typeof s.target_url === "string" ? s.target_url : "",
      };
    });

  const state =
    failed > 0
      ? "failure"
      : pending > 0
        ? "pending"
        : passed > 0
          ? "success"
          : typeof statusBody?.state === "string"
            ? statusBody.state
            : "pending";

  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      sha,
      state,
      totalChecks: checkRuns.length + statuses.length,
      passed,
      failed,
      pending,
      checkRuns,
      statuses,
    },
  };
}

async function handleGitHubPrReview(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const rawEvent = typeof req.args?.event === "string" ? req.args.event.trim().toUpperCase() : "";
  if (!VALID_PR_REVIEW_EVENTS.has(rawEvent)) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_review_event",
      errorMessage: 'PR 评审 event 必须严格为 "COMMENT"、"APPROVE" 或 "REQUEST_CHANGES"。',
    };
  }
  const reviewBody = typeof req.args?.body === "string" ? req.args.body : "";
  const commitId =
    typeof req.args?.commit_id === "string" && req.args.commit_id.trim()
      ? req.args.commit_id.trim()
      : typeof req.args?.commitId === "string" && req.args.commitId.trim()
        ? req.args.commitId.trim()
        : undefined;
  const comments = Array.isArray(req.args?.comments)
    ? req.args.comments.filter((c): c is Record<string, unknown> => isRecord(c))
    : undefined;

  const payload: Record<string, unknown> = {
    event: rawEvent,
    body: reviewBody,
    ...(commitId ? { commit_id: commitId } : {}),
    ...(comments && comments.length > 0 ? { comments } : {}),
  };
  const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_review_${res.status}`,
      errorMessage: ctx.auth.redact(formatGitHubIntegrationError(res.status, msg, `${owner}/${repo}`)),
    };
  }
  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      reviewId: body.id !== undefined && body.id !== null ? String(body.id) : "",
      event: rawEvent,
      state: typeof body.state === "string" ? body.state : rawEvent,
      htmlUrl: typeof body.html_url === "string" ? body.html_url : "",
    },
  };
}

async function handleGitHubPrReviewersRequest(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const reviewers = Array.isArray(req.args?.reviewers)
    ? req.args.reviewers.map((r) => String(r).trim()).filter(Boolean)
    : typeof req.args?.reviewer === "string" && req.args.reviewer.trim()
      ? [req.args.reviewer.trim()]
      : [];
  const rawTeamReviewers = req.args?.team_reviewers ?? req.args?.teamReviewers;
  const teamReviewers = Array.isArray(rawTeamReviewers)
    ? rawTeamReviewers.map((t) => String(t).trim()).filter(Boolean)
    : [];
  if (reviewers.length === 0 && teamReviewers.length === 0) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_args",
      errorMessage: "请至少提供一名 reviewer（reviewers）或团队审查人（team_reviewers）。",
    };
  }
  const payload: Record<string, unknown> = {
    reviewers,
    ...(teamReviewers.length > 0 ? { team_reviewers: teamReviewers } : {}),
  };
  const res = await ctx.auth.fetchWithAuth(
    `${repoBase}/pulls/${issueNumber}/requested_reviewers`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_reviewers_${res.status}`,
      errorMessage: ctx.auth.redact(formatGitHubIntegrationError(res.status, msg, `${owner}/${repo}`)),
    };
  }
  const requestedReviewers = Array.isArray(body?.requested_reviewers)
    ? body.requested_reviewers
        .map((u) => (isRecord(u) && typeof u.login === "string" ? u.login : ""))
        .filter(Boolean)
    : reviewers;
  return {
    ok: true,
    action: req.action,
    result: { owner, repo, number: issueNumber, reviewers: requestedReviewers, teamReviewers },
  };
}

async function handleGitHubPrMerge(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const rawMethod = req.args?.merge_method ?? req.args?.mergeMethod ?? "squash";
  const mergeMethod = String(rawMethod).trim().toLowerCase();
  if (!VALID_PR_MERGE_METHODS.has(mergeMethod)) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_args",
      errorMessage: 'merge_method 必须为 "merge"、"squash" 或 "rebase"。',
    };
  }
  const commitTitle =
    typeof req.args?.commit_title === "string"
      ? req.args.commit_title
      : typeof req.args?.commitTitle === "string"
        ? req.args.commitTitle
        : undefined;
  const commitMessage =
    typeof req.args?.commit_message === "string"
      ? req.args.commit_message
      : typeof req.args?.commitMessage === "string"
        ? req.args.commitMessage
        : undefined;
  const sha =
    typeof req.args?.sha === "string" && req.args.sha.trim() ? req.args.sha.trim() : undefined;

  const payload: Record<string, unknown> = {
    merge_method: mergeMethod,
    ...(commitTitle !== undefined ? { commit_title: commitTitle } : {}),
    ...(commitMessage !== undefined ? { commit_message: commitMessage } : {}),
    ...(sha !== undefined ? { sha } : {}),
  };
  const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/merge`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = ctx.auth.redact(
      typeof body?.message === "string" ? body.message : `HTTP ${res.status}`,
    );
    if (res.status === 403) {
      return {
        ok: false,
        action: req.action,
        errorCode: "permission_denied",
        httpStatus: 403,
        detail: msg,
        errorMessage: `无权限合并 PR #${issueNumber}（HTTP 403）：请确认 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限，且分支保护规则允许合并。(${msg})`,
      };
    }
    if (res.status === 405 || res.status === 409) {
      return {
        ok: false,
        action: req.action,
        errorCode: "merge_conflict",
        conflict: true,
        mergeableState: "dirty",
        suggestedAction: "reopen_worker_rebase",
        httpStatus: res.status,
        detail: msg,
        errorMessage: `PR #${issueNumber} 当前无法合并（HTTP ${res.status}）：可能存在分支冲突、不可合并状态或 head SHA 不匹配。(${msg})`,
        result: {
          owner,
          repo,
          number: issueNumber,
          conflict: true,
          mergeableState: "dirty",
          suggestedAction: "reopen_worker_rebase",
          httpStatus: res.status,
          detail: msg,
        },
      };
    }
    return {
      ok: false,
      action: req.action,
      errorCode: `github_pr_merge_${res.status}`,
      httpStatus: res.status,
      detail: msg,
      errorMessage: msg,
    };
  }
  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      merged: body?.merged === true,
      sha: typeof body?.sha === "string" ? body.sha : "",
      message:
        typeof body?.message === "string" ? body.message : "Pull Request successfully merged",
      mergeMethod,
    },
  };
}

/** Dispatches a GitHub Pull Request REST action to its focused handler. */
export async function executeGitHubPrAction(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
): Promise<GitHubActionResult> {
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  switch (req.action) {
    case "github.pr.files":
      return handleGitHubPrFiles(ctx, req, target, repoBase);
    case "github.pr.checks":
      return handleGitHubPrChecks(ctx, req, target, repoBase);
    case "github.pr.review":
      return handleGitHubPrReview(ctx, req, target, repoBase);
    case "github.pr.reviewers.request":
      return handleGitHubPrReviewersRequest(ctx, req, target, repoBase);
    case "github.pr.merge":
      return handleGitHubPrMerge(ctx, req, target, repoBase);
    default:
      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `GitHub 平台暂不支持动作 ${req.action}`,
      };
  }
}
