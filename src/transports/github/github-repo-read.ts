/**
 * Budgeted, repository-level read-only GitHub REST actions:
 * - `github.repo.overview` (metadata + up to 8 recent commits + <= 1200-char README excerpt)
 * - `github.pr.list` (compact PR list without giant bodies or bot comments, default 15, max 30)
 * - `github.issue.list` (compact non-PR issue list, default 15, max 30)
 *
 * Automatically falls back to the public unauthenticated GitHub REST API when an
 * installed GitHub App returns 403/404 for an external public repository, or when no
 * GitHub App transport is online (read-only only; never leaks credentials).
 *
 * ZERO imports from `./github-actions.js` or `./github-transport.js`.
 */
import { isRecord } from "../types.js";
import {
  GITHUB_API_VERSION,
  GITHUB_CALL_TIMEOUT_MS,
  GITHUB_USER_AGENT,
  parseRepoSlug,
} from "./github-auth.js";
import type {
  GitHubActionRequest,
  GitHubActionResult,
  GitHubActionsContext,
} from "./github-pr-actions.js";

export const GITHUB_REPO_READ_ACTIONS = new Set([
  "github.repo.overview",
  "github.pr.list",
  "github.issue.list",
]);

const DEFAULT_API_BASE = "https://api.github.com";
const MAX_README_EXCERPT_CHARS = 1_200;
const MAX_COMMIT_MSG_CHARS = 100;
const MAX_TITLE_CHARS = 140;
const DEFAULT_LIST_LIMIT = 15;
const MAX_LIST_LIMIT = 30;
const DEFAULT_RECENT_COMMITS = 8;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function clampListLimit(raw: unknown, fallback = DEFAULT_LIST_LIMIT, max = MAX_LIST_LIMIT): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.min(max, Math.floor(raw)));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Math.max(1, Math.min(max, Math.floor(Number(raw.trim()))));
  }
  return fallback;
}

function normalizeStateFilter(raw: unknown): "open" | "closed" | "all" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "closed" || s === "all") return s;
  return "open";
}

function trimLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const firstLine = raw.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return firstLine.length > maxChars ? `${firstLine.slice(0, maxChars - 1)}…` : firstLine;
}

interface JsonFetchOutcome {
  ok: boolean;
  status: number;
  body: unknown;
  authSource: "app" | "public";
}

async function fetchPublicJson(
  url: string,
  fetchImpl: FetchLike,
): Promise<JsonFetchOutcome> {
  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": GITHUB_USER_AGENT,
    },
    signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body, authSource: "public" };
}

async function fetchRepoJson(
  ctx: GitHubActionsContext | null,
  apiPath: string,
  fetchImpl: FetchLike = fetch,
): Promise<JsonFetchOutcome> {
  const base = (ctx?.apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, "");
  const url = `${base}${apiPath}`;
  if (ctx) {
    try {
      const res = await ctx.auth.fetchWithAuth(url, { method: "GET" });
      const body = await res.json().catch(() => null);
      if (res.ok) return { ok: true, status: res.status, body, authSource: "app" };
      if (res.status !== 403 && res.status !== 404) {
        return { ok: false, status: res.status, body, authSource: "app" };
      }
    } catch {
      // Fall through to public unauthenticated read for external public repositories.
    }
  }
  return fetchPublicJson(url, fetchImpl);
}

function decodeReadmeExcerpt(body: unknown, maxChars: number): string | undefined {
  if (!isRecord(body) || typeof body.content !== "string") return undefined;
  const encoding = typeof body.encoding === "string" ? body.encoding : "base64";
  try {
    const raw =
      encoding === "base64"
        ? Buffer.from(body.content.replace(/\s+/g, ""), "base64").toString("utf8")
        : body.content;
    const cleaned = raw.replace(/\r\n/g, "\n").trim();
    if (!cleaned) return undefined;
    return cleaned.length > maxChars
      ? `${cleaned.slice(0, maxChars).trimEnd()}\n… [truncated, fullLen=${cleaned.length}]`
      : cleaned;
  } catch {
    return undefined;
  }
}

function errMsg(body: unknown, status: number): string {
  return isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${status}`;
}

async function runRepoOverview(
  ctx: GitHubActionsContext | null,
  owner: string,
  repo: string,
  args: Record<string, unknown> | undefined,
  fetchImpl: FetchLike,
): Promise<GitHubActionResult> {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const commitLimit = clampListLimit(args?.commitsLimit, DEFAULT_RECENT_COMMITS, 15);
  const readmeChars = clampListLimit(args?.readmeChars, MAX_README_EXCERPT_CHARS, 2_400);

  const [repoRes, commitsRes, readmeRes] = await Promise.all([
    fetchRepoJson(ctx, repoPath, fetchImpl),
    fetchRepoJson(ctx, `${repoPath}/commits?per_page=${commitLimit}`, fetchImpl),
    fetchRepoJson(ctx, `${repoPath}/readme`, fetchImpl),
  ]);

  if (!repoRes.ok || !isRecord(repoRes.body)) {
    return {
      ok: false,
      action: "github.repo.overview",
      errorCode: `github_repo_overview_${repoRes.status}`,
      errorMessage: `无法读取仓库 ${owner}/${repo} 概览：${errMsg(repoRes.body, repoRes.status)}`,
    };
  }
  const r = repoRes.body;
  const license = isRecord(r.license) && typeof r.license.spdx_id === "string" ? r.license.spdx_id : undefined;
  const recentCommits = Array.isArray(commitsRes.body)
    ? commitsRes.body
        .filter(isRecord)
        .slice(0, commitLimit)
        .map((c) => {
          const commit = isRecord(c.commit) ? c.commit : {};
          const authorObj = isRecord(commit.author) ? commit.author : {};
          const login = isRecord(c.author) && typeof c.author.login === "string" ? c.author.login : undefined;
          return {
            sha: typeof c.sha === "string" ? c.sha.slice(0, 7) : "",
            date: typeof authorObj.date === "string" ? authorObj.date : undefined,
            author: login ?? (typeof authorObj.name === "string" ? authorObj.name : undefined),
            message: trimLine(commit.message, MAX_COMMIT_MSG_CHARS),
          };
        })
    : [];
  const readmeExcerpt = readmeRes.ok ? decodeReadmeExcerpt(readmeRes.body, readmeChars) : undefined;

  return {
    ok: true,
    action: "github.repo.overview",
    result: {
      repo: typeof r.full_name === "string" ? r.full_name : `${owner}/${repo}`,
      description: trimLine(r.description, 240) || undefined,
      url: typeof r.html_url === "string" ? r.html_url : `https://github.com/${owner}/${repo}`,
      stars: typeof r.stargazers_count === "number" ? r.stargazers_count : 0,
      forks: typeof r.forks_count === "number" ? r.forks_count : 0,
      openIssues: typeof r.open_issues_count === "number" ? r.open_issues_count : 0,
      language: typeof r.language === "string" ? r.language : undefined,
      ...(license ? { license } : {}),
      defaultBranch: typeof r.default_branch === "string" ? r.default_branch : "main",
      pushedAt: typeof r.pushed_at === "string" ? r.pushed_at : undefined,
      createdAt: typeof r.created_at === "string" ? r.created_at : undefined,
      authSource: repoRes.authSource,
      recentCommits,
      ...(readmeExcerpt ? { readmeExcerpt } : {}),
    },
  };
}

async function runPrList(
  ctx: GitHubActionsContext | null,
  owner: string,
  repo: string,
  args: Record<string, unknown> | undefined,
  fetchImpl: FetchLike,
): Promise<GitHubActionResult> {
  const state = normalizeStateFilter(args?.state);
  const limit = clampListLimit(args?.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  const page = clampListLimit(args?.page, 1, 20);
  const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}&sort=updated&direction=desc&per_page=${limit}&page=${page}`;
  const res = await fetchRepoJson(ctx, apiPath, fetchImpl);
  if (!res.ok || !Array.isArray(res.body)) {
    return {
      ok: false,
      action: "github.pr.list",
      errorCode: `github_pr_list_${res.status}`,
      errorMessage: `无法读取 ${owner}/${repo} 的 PR 列表：${errMsg(res.body, res.status)}`,
    };
  }
  const prs = res.body
    .filter(isRecord)
    .slice(0, limit)
    .map((p) => {
      const user = isRecord(p.user) && typeof p.user.login === "string" ? p.user.login : undefined;
      const head = isRecord(p.head) && typeof p.head.ref === "string" ? p.head.ref : undefined;
      const base = isRecord(p.base) && typeof p.base.ref === "string" ? p.base.ref : undefined;
      return {
        number: typeof p.number === "number" ? p.number : 0,
        title: trimLine(p.title, MAX_TITLE_CHARS),
        state: typeof p.state === "string" ? p.state : state,
        draft: p.draft === true,
        ...(user ? { author: user } : {}),
        ...(typeof p.updated_at === "string" ? { updatedAt: p.updated_at } : {}),
        ...(head ? { headRef: head } : {}),
        ...(base ? { baseRef: base } : {}),
      };
    });
  return {
    ok: true,
    action: "github.pr.list",
    result: {
      repo: `${owner}/${repo}`,
      state,
      page,
      returned: prs.length,
      hasMore: prs.length >= limit,
      authSource: res.authSource,
      prs,
    },
  };
}

async function runIssueList(
  ctx: GitHubActionsContext | null,
  owner: string,
  repo: string,
  args: Record<string, unknown> | undefined,
  fetchImpl: FetchLike,
): Promise<GitHubActionResult> {
  const state = normalizeStateFilter(args?.state);
  const limit = clampListLimit(args?.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  const page = clampListLimit(args?.page, 1, 20);
  const labels = typeof args?.labels === "string" && args.labels.trim()
    ? `&labels=${encodeURIComponent(args.labels.trim())}`
    : "";
  const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}&sort=updated&direction=desc&per_page=${Math.min(50, limit + 10)}&page=${page}${labels}`;
  const res = await fetchRepoJson(ctx, apiPath, fetchImpl);
  if (!res.ok || !Array.isArray(res.body)) {
    return {
      ok: false,
      action: "github.issue.list",
      errorCode: `github_issue_list_${res.status}`,
      errorMessage: `无法读取 ${owner}/${repo} 的 Issue 列表：${errMsg(res.body, res.status)}`,
    };
  }
  const issues = res.body
    .filter((item): item is Record<string, unknown> => isRecord(item) && !isRecord(item.pull_request))
    .slice(0, limit)
    .map((iss) => {
      const user = isRecord(iss.user) && typeof iss.user.login === "string" ? iss.user.login : undefined;
      const labelNames = Array.isArray(iss.labels)
        ? iss.labels
            .map((l) => (isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : ""))
            .filter(Boolean)
            .slice(0, 6)
        : [];
      return {
        number: typeof iss.number === "number" ? iss.number : 0,
        title: trimLine(iss.title, MAX_TITLE_CHARS),
        state: typeof iss.state === "string" ? iss.state : state,
        ...(user ? { author: user } : {}),
        ...(labelNames.length > 0 ? { labels: labelNames } : {}),
        comments: typeof iss.comments === "number" ? iss.comments : 0,
        ...(typeof iss.updated_at === "string" ? { updatedAt: iss.updated_at } : {}),
      };
    });
  return {
    ok: true,
    action: "github.issue.list",
    result: {
      repo: `${owner}/${repo}`,
      state,
      page,
      returned: issues.length,
      hasMore: issues.length >= limit,
      authSource: res.authSource,
      issues,
    },
  };
}

/** Executes budgeted repository-level GitHub read actions with automatic public fallback. */
export async function executeGitHubRepoReadAction(
  ctx: GitHubActionsContext | null,
  req: Pick<GitHubActionRequest, "action" | "args">,
  repoTarget: { owner: string; repo: string },
  fetchImpl: FetchLike = fetch,
): Promise<GitHubActionResult> {
  if (req.action === "github.repo.overview") {
    return runRepoOverview(ctx, repoTarget.owner, repoTarget.repo, req.args, fetchImpl);
  }
  if (req.action === "github.pr.list") {
    return runPrList(ctx, repoTarget.owner, repoTarget.repo, req.args, fetchImpl);
  }
  if (req.action === "github.issue.list") {
    return runIssueList(ctx, repoTarget.owner, repoTarget.repo, req.args, fetchImpl);
  }
  return {
    ok: false,
    action: req.action,
    errorCode: "unsupported_github_repo_action",
    errorMessage: `未知的仓库级 GitHub 只读动作：${req.action}`,
  };
}

/** Standalone public-API fallback when no live GitHub App transport is mounted. */
export async function executePublicGitHubRepoReadAction(
  req: { action: string; scopeKey?: string; chatId?: string; args?: Record<string, unknown> },
  fetchImpl: FetchLike = fetch,
): Promise<GitHubActionResult> {
  const candidates = [
    typeof req.args?.repo === "string" ? req.args.repo : "",
    typeof req.args?.repository === "string" ? req.args.repository : "",
    typeof req.args?.owner === "string" && typeof req.args?.repo === "string"
      ? `${req.args.owner}/${req.args.repo}`
      : "",
    req.chatId ?? "",
  ];
  let target: { owner: string; repo: string } | null = null;
  for (const cand of candidates) {
    if (!cand) continue;
    const parsed = parseRepoSlug(cand);
    if (parsed) {
      target = { owner: parsed.owner, repo: parsed.repo };
      break;
    }
  }
  if (!target && req.scopeKey) {
    const m = /\/repo\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(req.scopeKey);
    if (m) target = { owner: m[1]!, repo: m[2]! };
  }
  if (!target) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_github_target",
      errorMessage: '无法解析目标 GitHub 仓库，请传 args: { repo: "owner/repo" }。',
    };
  }
  return executeGitHubRepoReadAction(null, req, target, fetchImpl);
}
