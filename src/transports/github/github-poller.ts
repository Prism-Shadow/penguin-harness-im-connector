/**
 * GitHub multi-repo incremental ETag poller and startup baseline seeder.
 *
 * Keeps `GitHubWorldTransport` compact while preserving zero-quota 304 ETag
 * polling for Issue/PR comments, open Issues, PR inline review comments, and
 * GraphQL Discussions.
 */

import {
  buildGitHubScopeKey,
  type WorldGitHubResourceKind,
} from "../../shared/vocabulary.js";
import { isRecord, type WorldTransportInboundPayload } from "../types.js";
import {
  detectGitHubMention,
  extractIssueNumberFromUrl,
  formatPrReviewCommentBody,
  GITHUB_MAX_DIFF_HUNK_CHARS,
  GITHUB_MAX_SEEN_IDS,
  type GitHubAuthClient,
  parseIssueNumber,
  parseRepoSlug,
  pruneSet,
  type CachedGitHubIssueMeta,
} from "./github-auth.js";
import {
  pollRepoDiscussions,
  seedDiscussionsBaseline,
  type GitHubDiscussionsContext,
} from "./github-discussions.js";

export interface GitHubPollerContext {
  readonly botId: string;
  readonly apiBaseUrl: string;
  readonly auth: GitHubAuthClient;
  readonly seenCommentIds: Set<string>;
  readonly seenCommentUpdatedAt?: Map<string, string>;
  readonly seenIssueIds: Set<string>;
  readonly seenReviewCommentIds: Set<string>;
  readonly commentEtagByRepo: Map<string, string>;
  readonly issueEtagByRepo: Map<string, string>;
  readonly reviewCommentEtagByRepo: Map<string, string>;
  readonly lastPollSinceByRepo: Map<string, string>;
  readonly issueMetaCache: Map<string, CachedGitHubIssueMeta>;
  isStopped(): boolean;
  onInbound(payload: WorldTransportInboundPayload): void | Promise<void>;
  getDiscussionsContext(): GitHubDiscussionsContext;
}

/** Fetches or returns cached Issue/PR title and PR flag for a repository item. */
export async function getOrFetchGitHubIssueMeta(
  ctx: GitHubPollerContext,
  owner: string,
  repo: string,
  issueNumber: number,
  signal?: AbortSignal,
): Promise<CachedGitHubIssueMeta> {
  const cacheKey = `${owner}/${repo}#${issueNumber}`;
  const cached = ctx.issueMetaCache.get(cacheKey);
  if (cached) return cached;

  try {
    const res = await ctx.auth.fetchWithAuth(
      `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
      { signal },
    );
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (body) {
        const meta: CachedGitHubIssueMeta = {
          title: typeof body.title === "string" ? body.title : "",
          isPullRequest: Boolean(body.pull_request),
          ...(typeof body.html_url === "string" ? { htmlUrl: body.html_url } : {}),
        };
        ctx.issueMetaCache.set(cacheKey, meta);
        return meta;
      }
    }
  } catch {
    // Fall back cleanly
  }

  return { title: "", isPullRequest: false };
}

const COMMENT_UPDATED_AT_FALLBACK = new WeakMap<Set<string>, Map<string, string>>();

function getCommentUpdatedAtMap(ctx: GitHubPollerContext): Map<string, string> {
  if (ctx.seenCommentUpdatedAt) return ctx.seenCommentUpdatedAt;
  let map = COMMENT_UPDATED_AT_FALLBACK.get(ctx.seenCommentIds);
  if (!map) {
    map = new Map<string, string>();
    COMMENT_UPDATED_AT_FALLBACK.set(ctx.seenCommentIds, map);
  }
  return map;
}

function pruneMap(map: Map<string, string>, maxSize = GITHUB_MAX_SEEN_IDS): void {
  if (map.size <= maxSize) return;
  const excess = map.size - maxSize;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed++;
    if (removed >= excess) break;
  }
}

function recordSeenIds(
  targetSet: Set<string>,
  repoFullName: string,
  items: unknown,
): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!isRecord(item) || item.id === undefined || item.id === null) continue;
    targetSet.add(`${repoFullName}:${String(item.id)}`);
  }
  pruneSet(targetSet);
}

function recordSeenComments(
  targetSet: Set<string>,
  updatedAtMap: Map<string, string>,
  repoFullName: string,
  items: unknown,
): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!isRecord(item) || item.id === undefined || item.id === null) continue;
    const key = `${repoFullName}:${String(item.id)}`;
    targetSet.add(key);
    if (typeof item.updated_at === "string" && item.updated_at.trim() !== "") {
      updatedAtMap.set(key, item.updated_at);
    }
  }
  pruneSet(targetSet);
  pruneMap(updatedAtMap);
}

async function seedCommentsBaseline(
  ctx: GitHubPollerContext,
  repoBase: string,
  repoFullName: string,
  baseSince: string,
  signal?: AbortSignal,
): Promise<void> {
  const updatedAtMap = getCommentUpdatedAtMap(ctx);
  try {
    const histRes = await ctx.auth.fetchWithAuth(
      `${repoBase}/issues/comments?sort=updated&direction=desc&per_page=50`,
      { signal },
    );
    if (histRes.ok) {
      recordSeenComments(
        ctx.seenCommentIds,
        updatedAtMap,
        repoFullName,
        await histRes.json().catch(() => null),
      );
    }
  } catch {
    // Best-effort baseline comment scan
  }

  try {
    const primeRes = await ctx.auth.fetchWithAuth(
      `${repoBase}/issues/comments?since=${encodeURIComponent(baseSince)}&sort=updated&direction=asc&per_page=30`,
      { signal },
    );
    if (!primeRes.ok) return;
    const etag = primeRes.headers.get("etag");
    if (etag) ctx.commentEtagByRepo.set(repoFullName, etag);
    recordSeenComments(
      ctx.seenCommentIds,
      updatedAtMap,
      repoFullName,
      await primeRes.json().catch(() => null),
    );
  } catch {
    // Will retry in poll loop
  }
}

async function seedIssuesBaseline(
  ctx: GitHubPollerContext,
  repoBase: string,
  repoFullName: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const issuesRes = await ctx.auth.fetchWithAuth(
      `${repoBase}/issues?state=open&sort=updated&direction=desc&per_page=30`,
      { signal },
    );
    if (!issuesRes.ok) return;
    const etag = issuesRes.headers.get("etag");
    if (etag) ctx.issueEtagByRepo.set(repoFullName, etag);
    const items = (await issuesRes.json().catch(() => null)) as unknown;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item.id !== undefined && item.id !== null) {
        ctx.seenIssueIds.add(`${repoFullName}:${String(item.id)}`);
      }
      const num = parseIssueNumber(item.number);
      if (num) {
        ctx.issueMetaCache.set(`${repoFullName}#${num}`, {
          title: typeof item.title === "string" ? item.title : "",
          isPullRequest: Boolean(item.pull_request),
          ...(typeof item.html_url === "string" ? { htmlUrl: item.html_url } : {}),
        });
      }
    }
    pruneSet(ctx.seenIssueIds);
  } catch {
    // Best-effort baseline issue scan
  }
}

async function seedReviewCommentsBaseline(
  ctx: GitHubPollerContext,
  repoBase: string,
  repoFullName: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const reviewRes = await ctx.auth.fetchWithAuth(
      `${repoBase}/pulls/comments?sort=updated&direction=desc&per_page=30`,
      { signal },
    );
    if (!reviewRes.ok) return;
    const etag = reviewRes.headers.get("etag");
    if (etag) ctx.reviewCommentEtagByRepo.set(repoFullName, etag);
    recordSeenIds(ctx.seenReviewCommentIds, repoFullName, await reviewRes.json().catch(() => null));
  } catch {
    // Best-effort baseline PR review comment scan
  }
}

/** Seeds seen IDs & ETags for a repository so startup never replays historical messages. */
export async function seedBaselineForRepo(
  ctx: GitHubPollerContext,
  repoFullName: string,
  signal?: AbortSignal,
): Promise<void> {
  const parsed = parseRepoSlug(repoFullName);
  if (!parsed) return;
  const { owner, repo } = parsed;
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const baseSince = new Date(Date.now() - 2_000).toISOString();
  ctx.lastPollSinceByRepo.set(repoFullName, baseSince);

  await seedCommentsBaseline(ctx, repoBase, repoFullName, baseSince, signal);
  await seedIssuesBaseline(ctx, repoBase, repoFullName, signal);
  await seedReviewCommentsBaseline(ctx, repoBase, repoFullName, signal);
  await seedDiscussionsBaseline(ctx.getDiscussionsContext(), owner, repo, repoFullName, signal);
}

async function handleSeenCommentEdit(
  ctx: GitHubPollerContext,
  updatedAtMap: Map<string, string>,
  params: {
    owner: string;
    repo: string;
    repoFullName: string;
    seenKey: string;
    comment: Record<string, unknown>;
    currentUpdatedAt: string | undefined;
  },
): Promise<void> {
  const { owner, repo, repoFullName, seenKey, comment, currentUpdatedAt } = params;
  if (!currentUpdatedAt) return;
  const prevUpdatedAt = updatedAtMap.get(seenKey);
  if (prevUpdatedAt === undefined) {
    updatedAtMap.set(seenKey, currentUpdatedAt);
    pruneMap(updatedAtMap);
    return;
  }
  if (currentUpdatedAt === prevUpdatedAt) return;

  updatedAtMap.set(seenKey, currentUpdatedAt);
  pruneMap(updatedAtMap);
  if (ctx.auth.isBotOrSelfUser(comment.user)) return;

  const issueNumber =
    extractIssueNumberFromUrl(comment.issue_url) ?? extractIssueNumberFromUrl(comment.html_url);
  if (!issueNumber) return;

  const cachedMeta = ctx.issueMetaCache.get(`${repoFullName}#${issueNumber}`);
  const isPullRequest =
    cachedMeta?.isPullRequest ??
    (typeof comment.html_url === "string" && /\/pull\/\d+/i.test(comment.html_url));
  const resourceKind: WorldGitHubResourceKind = isPullRequest ? "pr" : "issue";

  await ctx.onInbound({
    platform: "github",
    botId: ctx.botId,
    scopeKey: buildGitHubScopeKey({
      botId: ctx.botId,
      owner,
      repo,
      resourceKind,
      number: issueNumber,
    }),
    chatLabel: `${owner}/${repo}`,
    frame: {
      event: "issue_comment",
      action: "edited",
      repository: {
        full_name: repoFullName,
        name: repo,
        owner: { login: owner },
      },
      issue: {
        number: issueNumber,
        ...(cachedMeta?.title ? { title: cachedMeta.title } : {}),
        ...(isPullRequest ? { pull_request: {} } : {}),
        ...(cachedMeta?.htmlUrl ? { html_url: cachedMeta.htmlUrl } : {}),
      },
      comment,
    },
  });
}

async function pollRepoCommentsOnce(
  ctx: GitHubPollerContext,
  params: {
    owner: string;
    repo: string;
    repoFullName: string;
    repoBase: string;
    sinceIso: string;
    selfSlug?: string;
    signal: AbortSignal;
  },
): Promise<void> {
  const { owner, repo, repoFullName, repoBase, sinceIso, selfSlug, signal } = params;
  const headers: Record<string, string> = {};
  const prevEtag = ctx.commentEtagByRepo.get(repoFullName);
  if (prevEtag) headers["If-None-Match"] = prevEtag;

  const commentsRes = await ctx.auth.fetchWithAuth(
    `${repoBase}/issues/comments?since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=30`,
    { headers, signal },
  );
  if (commentsRes.status === 304) return;
  if (!commentsRes.ok) {
    const body = (await commentsRes.json().catch(() => null)) as Record<string, unknown> | null;
    const msg = typeof body?.message === "string" ? body.message : `HTTP ${commentsRes.status}`;
    throw new Error(`GitHub comments poll failed for ${repoFullName}: ${msg}`);
  }

  const nextEtag = commentsRes.headers.get("etag");
  if (nextEtag) ctx.commentEtagByRepo.set(repoFullName, nextEtag);
  const rawComments = (await commentsRes.json().catch(() => null)) as unknown;
  if (!Array.isArray(rawComments)) return;

  const updatedAtMap = getCommentUpdatedAtMap(ctx);
  for (const comment of rawComments) {
    if (ctx.isStopped() || signal.aborted) break;
    if (!isRecord(comment) || comment.id === undefined || comment.id === null) continue;
    const commentId = String(comment.id);
    const seenKey = `${repoFullName}:${commentId}`;
    const currentUpdatedAt =
      typeof comment.updated_at === "string" && comment.updated_at.trim() !== ""
        ? comment.updated_at
        : undefined;
    if (ctx.seenCommentIds.has(seenKey)) {
      await handleSeenCommentEdit(ctx, updatedAtMap, {
        owner,
        repo,
        repoFullName,
        seenKey,
        comment,
        currentUpdatedAt,
      });
      continue;
    }
    ctx.seenCommentIds.add(seenKey);
    pruneSet(ctx.seenCommentIds);
    if (currentUpdatedAt) {
      updatedAtMap.set(seenKey, currentUpdatedAt);
      pruneMap(updatedAtMap);
    }

    if (ctx.auth.isBotOrSelfUser(comment.user)) continue;
    const issueNumber = extractIssueNumberFromUrl(comment.issue_url);
    if (!issueNumber) continue;

    const meta = await getOrFetchGitHubIssueMeta(ctx, owner, repo, issueNumber, signal);
    const user = isRecord(comment.user) ? comment.user : {};
    const authorLogin = typeof user.login === "string" ? user.login : "unknown";
    const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
    const bodyText = typeof comment.body === "string" ? comment.body : "";
    const resourceKind: WorldGitHubResourceKind = meta.isPullRequest ? "pr" : "issue";

    await ctx.onInbound({
      platform: "github",
      botId: ctx.botId,
      scopeKey: buildGitHubScopeKey({
        botId: ctx.botId,
        owner,
        repo,
        resourceKind,
        number: issueNumber,
      }),
      chatLabel: `${owner}/${repo}`,
      frame: {
        owner,
        repo,
        number: issueNumber,
        resourceKind,
        isPullRequest: meta.isPullRequest,
        issueTitle: meta.title,
        commentId,
        authorLogin,
        authorId,
        body: bodyText,
        mentioned: detectGitHubMention(bodyText, selfSlug),
        url: typeof comment.html_url === "string" ? comment.html_url : "",
        createdAt:
          typeof comment.created_at === "string" ? comment.created_at : new Date().toISOString(),
      },
    });
  }
}

async function pollRepoIssuesOnce(
  ctx: GitHubPollerContext,
  params: {
    owner: string;
    repo: string;
    repoFullName: string;
    repoBase: string;
    sinceIso: string;
    selfSlug?: string;
    signal: AbortSignal;
  },
): Promise<void> {
  const { owner, repo, repoFullName, repoBase, sinceIso, selfSlug, signal } = params;
  const headers: Record<string, string> = {};
  const prevEtag = ctx.issueEtagByRepo.get(repoFullName);
  if (prevEtag) headers["If-None-Match"] = prevEtag;

  try {
    const issuesRes = await ctx.auth.fetchWithAuth(
      `${repoBase}/issues?state=open&since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=20`,
      { headers, signal },
    );
    if (issuesRes.status !== 200) return;
    const nextEtag = issuesRes.headers.get("etag");
    if (nextEtag) ctx.issueEtagByRepo.set(repoFullName, nextEtag);
    const rawIssues = (await issuesRes.json().catch(() => null)) as unknown;
    if (!Array.isArray(rawIssues)) return;

    for (const issue of rawIssues) {
      if (ctx.isStopped() || signal.aborted) break;
      if (!isRecord(issue)) continue;
      const num = parseIssueNumber(issue.number);
      if (!num) continue;
      const title = typeof issue.title === "string" ? issue.title : "";
      const isPullRequest = Boolean(issue.pull_request);
      ctx.issueMetaCache.set(`${repoFullName}#${num}`, {
        title,
        isPullRequest,
        ...(typeof issue.html_url === "string" ? { htmlUrl: issue.html_url } : {}),
      });

      const issueId = issue.id !== undefined && issue.id !== null ? String(issue.id) : `num_${num}`;
      const seenKey = `${repoFullName}:${issueId}`;
      if (ctx.seenIssueIds.has(seenKey)) continue;
      ctx.seenIssueIds.add(seenKey);
      pruneSet(ctx.seenIssueIds);
      if (ctx.auth.isBotOrSelfUser(issue.user)) continue;

      const user = isRecord(issue.user) ? issue.user : {};
      const authorLogin = typeof user.login === "string" ? user.login : "unknown";
      const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
      const rawBody = typeof issue.body === "string" ? issue.body : "";
      const resourceKind: WorldGitHubResourceKind = isPullRequest ? "pr" : "issue";

      await ctx.onInbound({
        platform: "github",
        botId: ctx.botId,
        scopeKey: buildGitHubScopeKey({
          botId: ctx.botId,
          owner,
          repo,
          resourceKind,
          number: num,
        }),
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: num,
          resourceKind,
          isPullRequest,
          issueTitle: title,
          commentId: `issue_${issueId}`,
          authorLogin,
          authorId,
          body: rawBody || title,
          mentioned: detectGitHubMention(`${title}\n${rawBody}`, selfSlug),
          url: typeof issue.html_url === "string" ? issue.html_url : "",
          createdAt:
            typeof issue.created_at === "string" ? issue.created_at : new Date().toISOString(),
        },
      });
    }
  } catch {
    // Non-fatal
  }
}

async function pollPrReviewCommentsOnce(
  ctx: GitHubPollerContext,
  owner: string,
  repo: string,
  repoFullName: string,
  signal: AbortSignal,
  sinceIso?: string,
): Promise<void> {
  const headers: Record<string, string> = {};
  const prevEtag = ctx.reviewCommentEtagByRepo.get(repoFullName);
  if (prevEtag) headers["If-None-Match"] = prevEtag;
  const sinceParam = sinceIso ? `&since=${encodeURIComponent(sinceIso)}` : "";
  const url = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments?sort=updated&direction=desc&per_page=30${sinceParam}`;

  try {
    const res = await ctx.auth.fetchWithAuth(url, { headers, signal });
    if (res.status === 304 || !res.ok) return;
    const nextEtag = res.headers.get("etag");
    if (nextEtag) ctx.reviewCommentEtagByRepo.set(repoFullName, nextEtag);
    const rawComments = (await res.json().catch(() => null)) as unknown;
    if (!Array.isArray(rawComments)) return;

    const selfSlug = ctx.auth.getSelfSlug() ?? undefined;
    for (const comment of [...rawComments].reverse()) {
      if (ctx.isStopped() || signal.aborted) break;
      if (!isRecord(comment) || comment.id === undefined || comment.id === null) continue;
      const reviewCommentId = String(comment.id);
      const seenKey = `${repoFullName}:${reviewCommentId}`;
      if (ctx.seenReviewCommentIds.has(seenKey)) continue;
      ctx.seenReviewCommentIds.add(seenKey);
      pruneSet(ctx.seenReviewCommentIds);
      if (ctx.auth.isBotOrSelfUser(comment.user)) continue;

      const prNumber =
        extractIssueNumberFromUrl(comment.pull_request_url) ??
        extractIssueNumberFromUrl(comment.html_url);
      if (!prNumber) continue;

      const meta = await getOrFetchGitHubIssueMeta(ctx, owner, repo, prNumber, signal);
      const user = isRecord(comment.user) ? comment.user : {};
      const authorLogin = typeof user.login === "string" ? user.login : "unknown";
      const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
      const filePath = typeof comment.path === "string" ? comment.path : "";
      const line =
        typeof comment.line === "number"
          ? comment.line
          : typeof comment.original_line === "number"
            ? comment.original_line
            : undefined;
      const rawDiffHunk = typeof comment.diff_hunk === "string" ? comment.diff_hunk : "";
      const diffHunk =
        rawDiffHunk.length > GITHUB_MAX_DIFF_HUNK_CHARS
          ? `${rawDiffHunk.slice(0, GITHUB_MAX_DIFF_HUNK_CHARS)}…`
          : rawDiffHunk;
      const rawBody = typeof comment.body === "string" ? comment.body : "";
      const formattedText = formatPrReviewCommentBody({
        ...(filePath ? { path: filePath } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(diffHunk ? { diffHunk } : {}),
        body: rawBody,
        prNumber,
      });

      await ctx.onInbound({
        platform: "github",
        botId: ctx.botId,
        scopeKey: buildGitHubScopeKey({
          botId: ctx.botId,
          owner,
          repo,
          resourceKind: "pr",
          number: prNumber,
        }),
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: prNumber,
          prNumber,
          resourceKind: "pr",
          isPullRequest: true,
          isReviewComment: true,
          issueTitle: meta.title,
          commentId: `pr_review_comment:${reviewCommentId}`,
          reviewCommentId,
          path: filePath,
          ...(line !== undefined ? { line } : {}),
          ...(diffHunk ? { diffHunk } : {}),
          authorLogin,
          authorId,
          body: formattedText,
          text: formattedText,
          rawBody,
          mentioned: detectGitHubMention(rawBody, selfSlug),
          url: typeof comment.html_url === "string" ? comment.html_url : "",
          createdAt:
            typeof comment.created_at === "string" ? comment.created_at : new Date().toISOString(),
        },
      });
    }
  } catch {
    // Non-fatal
  }
}

/** Runs one incremental ETag poll pass across comments, open issues, PR reviews, and Discussions. */
export async function pollRepoOnce(
  ctx: GitHubPollerContext,
  repoFullName: string,
  signal: AbortSignal,
): Promise<void> {
  const parsed = parseRepoSlug(repoFullName);
  if (!parsed) return;
  const { owner, repo } = parsed;
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const sinceIso =
    ctx.lastPollSinceByRepo.get(repoFullName) ?? new Date(Date.now() - 2_000).toISOString();
  const selfSlug = ctx.auth.getSelfSlug() ?? undefined;

  await pollRepoCommentsOnce(ctx, {
    owner,
    repo,
    repoFullName,
    repoBase,
    sinceIso,
    selfSlug,
    signal,
  });
  await pollRepoIssuesOnce(ctx, {
    owner,
    repo,
    repoFullName,
    repoBase,
    sinceIso,
    selfSlug,
    signal,
  });
  await pollPrReviewCommentsOnce(ctx, owner, repo, repoFullName, signal, sinceIso);
  await pollRepoDiscussions(ctx.getDiscussionsContext(), owner, repo, repoFullName, signal);
}

/**
 * Collects missed GitHub Issues, Issue/PR comments, and PR review comments updated since `sinceIso`
 * into an offline catch-up batch (strictly deduplicated against persisted `seenIds`).
 */
export async function collectRepoCatchUpOnce(
  ctx: GitHubPollerContext,
  repoFullName: string,
  sinceIso: string,
  offlineDurationMs: number,
  signal: AbortSignal,
): Promise<WorldTransportInboundPayload[]> {
  const parsed = parseRepoSlug(repoFullName);
  if (!parsed) return [];
  const { owner, repo } = parsed;
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const selfSlug = ctx.auth.getSelfSlug() ?? undefined;
  const collected: WorldTransportInboundPayload[] = [];
  const collectCtx: GitHubPollerContext = {
    ...ctx,
    isStopped: () => false,
    onInbound: (payload) => {
      const createdRaw = typeof payload.frame.createdAt === "string" ? Date.parse(payload.frame.createdAt) : Number.NaN;
      const offlineAgeMs = Number.isFinite(createdRaw)
        ? Math.max(0, Date.now() - createdRaw)
        : Math.max(0, offlineDurationMs);
      collected.push({
        ...payload,
        isOfflineCatchUp: true,
        offlineAgeMs,
      });
    },
  };

  await pollRepoIssuesOnce(collectCtx, {
    owner,
    repo,
    repoFullName,
    repoBase,
    sinceIso,
    selfSlug,
    signal,
  });
  await pollRepoCommentsOnce(collectCtx, {
    owner,
    repo,
    repoFullName,
    repoBase,
    sinceIso,
    selfSlug,
    signal,
  });
  await pollPrReviewCommentsOnce(collectCtx, owner, repo, repoFullName, signal, sinceIso);
  return collected;
}
