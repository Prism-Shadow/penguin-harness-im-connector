/**
 * Budgeted, repository-level read-only GitHub REST actions:
 * - `github.repo.overview` (metadata + up to 8 recent commits + <= 1200-char README excerpt)
 * - `github.pr.list` (compact PR list without giant bodies or bot comments, default 15, max 30)
 * - `github.issue.list` (compact non-PR issue list with exact Link pagination, default 15, max 30)
 *
 * Automatically falls back to the public unauthenticated GitHub REST API when an
 * installed GitHub App returns non-rate-limited 403/404 for an external public repository,
 * or when no GitHub App transport is online (read-only only; never leaks credentials or
 * private repo slugs).
 *
 * ZERO imports from `./github-actions.js` or `./github-transport.js`.
 */
import { isRecord } from "../types.js";
import {
  GITHUB_API_VERSION,
  GITHUB_CALL_TIMEOUT_MS,
  GITHUB_USER_AGENT,
  isValidGitHubSegment,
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
const MAX_REF_CHARS = 60;
const MAX_LABEL_CHARS = 32;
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

function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function trimLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const firstLine = raw.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return firstLine.length > maxChars ? `${sliceUtf16Safe(firstLine, maxChars - 1).trimEnd()}…` : firstLine;
}

interface JsonFetchOutcome {
  ok: boolean;
  status: number;
  body: unknown;
  authSource: "app" | "public";
  hasNextPage: boolean;
}

function parseHasNextPage(headers: Headers): boolean {
  const link = headers.get("link") ?? "";
  return /\brel="next"/i.test(link);
}

function isRateLimitedResponse(res: Response): boolean {
  const remaining = res.headers.get("x-ratelimit-remaining");
  if (remaining === "0") return true;
  return Boolean(res.headers.get("retry-after"));
}

async function fetchPublicJson(
  url: string,
  fetchImpl: FetchLike,
): Promise<JsonFetchOutcome> {
  try {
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
    return {
      ok: res.ok,
      status: res.status,
      body,
      authSource: "public",
      hasNextPage: parseHasNextPage(res.headers),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      body: { message: msg },
      authSource: "public",
      hasNextPage: false,
    };
  }
}

async function fetchRepoJson(
  ctx: GitHubActionsContext | null,
  apiPath: string,
  fetchImpl: FetchLike = fetch,
  opts?: { allowPublicFallback?: boolean },
): Promise<JsonFetchOutcome> {
  const base = (ctx?.apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, "");
  const url = `${base}${apiPath}`;
  const allowPublicFallback = opts?.allowPublicFallback !== false;
  let app403Body: unknown = null;
  let app403Status = 0;

  if (ctx) {
    try {
      const res = await ctx.auth.fetchWithAuth(url, { method: "GET" });
      const body = await res.json().catch(() => null);
      const hasNextPage = parseHasNextPage(res.headers);
      if (res.ok) return { ok: true, status: res.status, body, authSource: "app", hasNextPage };
      if (
        !allowPublicFallback ||
        (res.status !== 403 && res.status !== 404) ||
        isRateLimitedResponse(res)
      ) {
        return { ok: false, status: res.status, body, authSource: "app", hasNextPage };
      }
      if (res.status === 403) {
        app403Body = body;
        app403Status = res.status;
      }
    } catch {
      if (!allowPublicFallback) {
        return { ok: false, status: 0, body: { message: "GitHub App request failed" }, authSource: "app", hasNextPage: false };
      }
    }
  }
  const pub = await fetchPublicJson(url, fetchImpl);
  if (!pub.ok && pub.status === 404 && app403Status === 403) {
    return { ok: false, status: 403, body: app403Body, authSource: "app", hasNextPage: false };
  }
  return pub;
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
      ? `${sliceUtf16Safe(cleaned, maxChars).trimEnd()}\n… [truncated, fullLen=${cleaned.length}]`
      : cleaned;
  } catch {
    return undefined;
  }
}

function errMsg(ctx: GitHubActionsContext | null, body: unknown, status: number): string {
  const raw =
    isRecord(body) && typeof body.message === "string"
      ? body.message
      : status === 0
        ? "network error or timeout"
        : `HTTP ${status}`;
  return ctx ? ctx.auth.redact(raw) : raw;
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

  // Fetch repo metadata first to determine authSource cleanly (prevents token-refresh storms
  // on external public repos and prevents leaking private repo slugs on missing README 404s).
  const repoRes = await fetchRepoJson(ctx, repoPath, fetchImpl);
  if (!repoRes.ok || !isRecord(repoRes.body)) {
    return {
      ok: false,
      action: "github.repo.overview",
      errorCode: repoRes.status === 0 ? "github_network_error" : `github_repo_overview_${repoRes.status}`,
      errorMessage: `无法读取仓库 ${owner}/${repo} 概览：${errMsg(ctx, repoRes.body, repoRes.status)}`,
    };
  }

  const subCtx = repoRes.authSource === "app" ? ctx : null;
  const subOpts = { allowPublicFallback: repoRes.authSource !== "app" };
  const [commitsRes, readmeRes] = await Promise.all([
    fetchRepoJson(subCtx, `${repoPath}/commits?per_page=${commitLimit}`, fetchImpl, subOpts),
    fetchRepoJson(subCtx, `${repoPath}/readme`, fetchImpl, subOpts),
  ]);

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
      errorCode: res.status === 0 ? "github_network_error" : `github_pr_list_${res.status}`,
      errorMessage: `无法读取 ${owner}/${repo} 的 PR 列表：${errMsg(ctx, res.body, res.status)}`,
    };
  }
  const prs = res.body
    .filter(isRecord)
    .slice(0, limit)
    .map((p) => {
      const user = isRecord(p.user) && typeof p.user.login === "string" ? p.user.login : undefined;
      const head = isRecord(p.head) && typeof p.head.ref === "string" ? trimLine(p.head.ref, MAX_REF_CHARS) : undefined;
      const base = isRecord(p.base) && typeof p.base.ref === "string" ? trimLine(p.base.ref, MAX_REF_CHARS) : undefined;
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
      hasMore: res.hasNextPage,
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
  const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}&sort=updated&direction=desc&per_page=${limit}&page=${page}${labels}`;
  const res = await fetchRepoJson(ctx, apiPath, fetchImpl);
  if (!res.ok || !Array.isArray(res.body)) {
    return {
      ok: false,
      action: "github.issue.list",
      errorCode: res.status === 0 ? "github_network_error" : `github_issue_list_${res.status}`,
      errorMessage: `无法读取 ${owner}/${repo} 的 Issue 列表：${errMsg(ctx, res.body, res.status)}`,
    };
  }
  const records = res.body.filter(isRecord);
  const nonPrRecords = records.filter((item) => !isRecord(item.pull_request));
  const filteredPrCount = records.length - nonPrRecords.length;
  const issues = nonPrRecords.map((iss) => {
    const user = isRecord(iss.user) && typeof iss.user.login === "string" ? iss.user.login : undefined;
    const labelNames = Array.isArray(iss.labels)
      ? iss.labels
          .map((l) => (isRecord(l) && typeof l.name === "string" ? trimLine(l.name, MAX_LABEL_CHARS) : typeof l === "string" ? trimLine(l, MAX_LABEL_CHARS) : ""))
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
      ...(filteredPrCount > 0 ? { filteredPrCount } : {}),
      hasMore: res.hasNextPage,
      authSource: res.authSource,
      issues,
    },
  };
}

/** Executes a repository-level read action via an authenticated GitHub App context (with automatic public fallback). */
export async function executeGitHubRepoReadAction(
  ctx: GitHubActionsContext | null,
  owner: string,
  repo: string,
  req: Pick<GitHubActionRequest, "action" | "args">,
  fetchImpl: FetchLike = fetch,
): Promise<GitHubActionResult> {
  if (!isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_github_repo",
      errorMessage: "无效的 GitHub 仓库名，请使用合法的 owner/repo 格式。",
    };
  }
  if (req.action === "github.repo.overview") {
    return runRepoOverview(ctx, owner, repo, req.args, fetchImpl);
  }
  if (req.action === "github.pr.list") {
    return runPrList(ctx, owner, repo, req.args, fetchImpl);
  }
  if (req.action === "github.issue.list") {
    return runIssueList(ctx, owner, repo, req.args, fetchImpl);
  }
  return {
    ok: false,
    action: req.action,
    errorCode: "unsupported_github_action",
    errorMessage: `GitHub 不支持此仓库只读动作：${req.action}`,
  };
}

function resolvePublicRepoSlug(req: {
  scopeKey?: string;
  chatId?: string;
  args?: Record<string, unknown>;
}): { owner: string; repo: string } | null {
  const argOwner = typeof req.args?.owner === "string" ? req.args.owner.trim() : "";
  const argRepo = typeof req.args?.repo === "string" ? req.args.repo.trim() : "";
  if (argOwner && argRepo && !argRepo.includes("/")) {
    return isValidGitHubSegment(argOwner) && isValidGitHubSegment(argRepo)
      ? { owner: argOwner, repo: argRepo }
      : null;
  }
  const candidates = [
    argRepo,
    typeof req.args?.repository === "string" ? req.args.repository : "",
    req.chatId ?? "",
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const parsed = parseRepoSlug(cand);
    if (parsed) return { owner: parsed.owner, repo: parsed.repo };
  }
  if (req.scopeKey) {
    const m = /\/repo\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(req.scopeKey);
    if (m && isValidGitHubSegment(m[1]!) && isValidGitHubSegment(m[2]!)) {
      return { owner: m[1]!, repo: m[2]! };
    }
  }
  return null;
}

/** Standalone public unauthenticated execution for `GITHUB_REPO_READ_ACTIONS` when no GitHub App transport is online. */
export async function executePublicGitHubRepoReadAction(
  req: {
    action: string;
    scopeKey?: string;
    chatId?: string;
    args?: Record<string, unknown>;
  },
  fetchImpl: FetchLike = fetch,
): Promise<GitHubActionResult> {
  const slug = resolvePublicRepoSlug(req);
  if (!slug) {
    return {
      ok: false,
      action: req.action,
      errorCode: "invalid_github_repo",
      errorMessage: "缺少有效的 GitHub 仓库标识（请传入 args: { repo: \"owner/repo\" } 或合法 github/.../repo/<owner>/<repo> scopeKey）。",
    };
  }
  return executeGitHubRepoReadAction(null, slug.owner, slug.repo, req, fetchImpl);
}
