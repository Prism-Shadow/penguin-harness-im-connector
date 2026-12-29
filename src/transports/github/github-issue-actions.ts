/**
 * GitHub Issue, Label, Assignee, Reaction & Remote History Actions Module:
 * - `github.issue.create`, `github.issue.info`, `github.issue.state`
 * - `github.label.add`, `github.label.remove`, `github.assignees.set`, `reaction.add`
 * - `fetchGitHubIssuePrHistory` (chronological OP + issue comments + PR review comments)
 *
 * ZERO imports from `./github-actions.js` or `./github-transport.js`.
 */
import { buildGitHubScopeKey, type WorldHistoryMessage } from "../../shared/vocabulary.js";
import { isRecord, type WorldTransportHistoryResult } from "../types.js";
import {
  formatGitHubIntegrationError,
  formatPrReviewCommentBody,
  parseIssueNumber,
  pruneSet,
  type GitHubAuthClient,
} from "./github-auth.js";
import type {
  GitHubActionRequest,
  GitHubActionResult,
  GitHubActionsContext,
  ParsedGitHubTarget,
} from "./github-pr-actions.js";

const VALID_ISSUE_STATE_REASONS = new Set(["completed", "not_planned", "reopened"]);

const VALID_GITHUB_REACTIONS = new Set(["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"]);

const EMOJI_TO_GITHUB_REACTION: Readonly<Record<string, string>> = {
  "👍": "+1", "👍🏻": "+1", "👍🏼": "+1", "👍🏽": "+1", "👍🏾": "+1", "👍🏿": "+1",
  thumbs_up: "+1", thumbsup: "+1", "✅": "+1",
  "👎": "-1", thumbs_down: "-1", thumbsdown: "-1",
  "😄": "laugh", "😀": "laugh", "😆": "laugh", "😂": "laugh",
  "😕": "confused", "❤️": "heart", "❤": "heart", "♥": "heart",
  "🎉": "hooray", "🎊": "hooray", tada: "hooray",
  "🚀": "rocket", "🔥": "rocket", "👀": "eyes",
};

function ghIssueFail(action: string, errorCode: string, errorMessage: string): GitHubActionResult {
  return { ok: false, action, errorCode, errorMessage };
}

function ghRespMsg(body: unknown, status: number, repoFullName?: string): string {
  const raw = isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${status}`;
  return repoFullName ? formatGitHubIntegrationError(status, raw, repoFullName) : raw;
}

/** Normalizes emoji or GitHub reaction keyword into a valid GitHub Reactions API `content` value. */
export function normalizeGitHubReaction(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "+1";
  const mappedExact = EMOJI_TO_GITHUB_REACTION[trimmed];
  if (mappedExact) return mappedExact;
  const lower = trimmed.toLowerCase();
  const mappedLower = EMOJI_TO_GITHUB_REACTION[lower];
  if (mappedLower) return mappedLower;
  if (VALID_GITHUB_REACTIONS.has(lower)) return lower;
  return "+1";
}

export async function executeGitHubIssueCreate(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  repoTarget: { owner: string; repo: string },
): Promise<GitHubActionResult> {
  const title = typeof req.args?.title === "string" ? req.args.title.trim() : "";
  if (!title) {
    return ghIssueFail(req.action, "invalid_args", "创建 Issue 必须提供非空标题（title）。");
  }
  const payload: Record<string, unknown> = { title };
  if (typeof req.args?.body === "string") payload.body = req.args.body;
  if (Array.isArray(req.args?.labels)) {
    payload.labels = req.args.labels.map((l) => String(l).trim()).filter(Boolean);
  }
  if (Array.isArray(req.args?.assignees)) {
    payload.assignees = req.args.assignees.map((a) => String(a).trim()).filter(Boolean);
  }

  const { owner, repo } = repoTarget;
  const res = await ctx.auth.fetchWithAuth(
    `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    return ghIssueFail(
      req.action,
      `github_issue_create_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
    );
  }
  const createdNumber = parseIssueNumber(body.number) ?? 0;
  if (body.id !== undefined && body.id !== null) {
    ctx.seenIssueIds.add(`${owner}/${repo}:${String(body.id)}`);
    pruneSet(ctx.seenIssueIds);
  }
  const createdTitle = typeof body.title === "string" ? body.title : title;
  const url = typeof body.html_url === "string" ? body.html_url : "";
  const state = typeof body.state === "string" ? body.state : "open";
  const scopeKey = buildGitHubScopeKey({
    botId: ctx.botId,
    owner,
    repo,
    resourceKind: "issue",
    number: createdNumber,
  });
  if (createdNumber > 0) {
    ctx.issueMetaCache.set(`${owner}/${repo}#${createdNumber}`, {
      title: createdTitle,
      isPullRequest: false,
      ...(url ? { htmlUrl: url } : {}),
    });
  }
  return {
    ok: true,
    action: req.action,
    result: { owner, repo, number: createdNumber, url, title: createdTitle, state, scopeKey },
  };
}

const DEFAULT_ISSUE_BODY_EXCERPT_CHARS = 600;

/** Linear O(N) HTML comment stripper (avoids quadratic ReDoS on repeated unclosed `<!--`). */
function stripHtmlCommentsLinear(raw: string): string {
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const start = raw.indexOf("<!--", pos);
    if (start === -1) {
      out += raw.slice(pos);
      break;
    }
    out += raw.slice(pos, start);
    const end = raw.indexOf("-->", start + 4);
    if (end === -1) {
      out += raw.slice(start);
      break;
    }
    pos = end + 3;
  }
  return out;
}

function parseBodyCharsArg(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(100, Math.min(2_400, Math.floor(raw)));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Math.max(100, Math.min(2_400, Math.floor(Number(raw.trim()))));
  }
  return DEFAULT_ISSUE_BODY_EXCERPT_CHARS;
}

function formatIssueBodyExcerpt(
  rawBody: unknown,
  maxChars: number,
  redact: (s: string) => string,
): { bodyExcerpt: string; bodyLength: number; bodyTruncated: boolean } | undefined {
  if (typeof rawBody !== "string") return undefined;
  const cleaned = redact(
    stripHtmlCommentsLinear(rawBody)
      .replace(/\r\n?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  ).trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxChars) {
    return { bodyExcerpt: cleaned, bodyLength: cleaned.length, bodyTruncated: false };
  }
  let end = maxChars;
  if (end > 0) {
    const code = cleaned.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return {
    bodyExcerpt: `${cleaned.slice(0, end).trimEnd()}\n… [truncated, fullLen=${cleaned.length}]`,
    bodyLength: cleaned.length,
    bodyTruncated: true,
  };
}

async function handleGitHubIssueInfo(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    return ghIssueFail(
      req.action,
      `github_issue_info_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status)),
    );
  }

  const title = typeof body.title === "string" ? body.title : "";
  const isPullRequest = Boolean(body.pull_request);
  const htmlUrl = typeof body.html_url === "string" ? body.html_url : "";
  ctx.issueMetaCache.set(`${owner}/${repo}#${issueNumber}`, {
    title,
    isPullRequest,
    ...(htmlUrl ? { htmlUrl } : {}),
  });

  const labels = Array.isArray(body.labels)
    ? body.labels
        .map((l) =>
          isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
        )
        .filter(Boolean)
    : [];
  const assignees = Array.isArray(body.assignees)
    ? body.assignees
        .map((a) =>
          isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : "",
        )
        .filter(Boolean)
    : [];
  const author = isRecord(body.user) && typeof body.user.login === "string" ? body.user.login : "";
  const commentsCount = typeof body.comments === "number" ? body.comments : 0;
  const maxBodyChars = parseBodyCharsArg(req.args?.bodyChars);
  const excerpt = formatIssueBodyExcerpt(body.body, maxBodyChars, (s) => ctx.auth.redact(s));

  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      title,
      state: typeof body.state === "string" ? body.state : "open",
      isPullRequest,
      labels,
      assignees,
      author,
      commentsCount,
      ...(excerpt ? excerpt : {}),
      htmlUrl,
      scopeKey: buildGitHubScopeKey({
        botId: ctx.botId,
        owner,
        repo,
        resourceKind: isPullRequest ? "pr" : "issue",
        number: issueNumber,
      }),
    },
  };
}

async function handleGitHubIssueState(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const rawState = typeof req.args?.state === "string" ? req.args.state.trim().toLowerCase() : "";
  if (rawState !== "open" && rawState !== "closed") {
    return ghIssueFail(req.action, "invalid_args", 'state 参数必须为 "open" 或 "closed"。');
  }
  const rawReason = req.args?.state_reason ?? req.args?.stateReason;
  let stateReason: string | undefined;
  if (rawReason !== undefined && rawReason !== null && String(rawReason).trim() !== "") {
    const normalizedReason = String(rawReason).trim().toLowerCase();
    if (!VALID_ISSUE_STATE_REASONS.has(normalizedReason)) {
      return ghIssueFail(
        req.action,
        "invalid_args",
        'state_reason 必须为 "completed"、"not_planned" 或 "reopened"。',
      );
    }
    stateReason = normalizedReason;
  }
  const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: rawState, ...(stateReason ? { state_reason: stateReason } : {}) }),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    return ghIssueFail(
      req.action,
      `github_issue_state_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
    );
  }
  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      state: typeof body.state === "string" ? body.state : rawState,
      ...(typeof body.state_reason === "string"
        ? { stateReason: body.state_reason }
        : stateReason
          ? { stateReason }
          : {}),
      htmlUrl: typeof body.html_url === "string" ? body.html_url : "",
    },
  };
}

async function handleGitHubLabelAdd(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const requestedLabels = Array.isArray(req.args?.labels)
    ? req.args.labels.map((l) => String(l).trim()).filter(Boolean)
    : [String(req.args?.label ?? "world-triaged").trim()].filter(Boolean);
  const labels = requestedLabels.length > 0 ? requestedLabels : ["world-triaged"];

  const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}/labels`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ labels }),
  });
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    return ghIssueFail(
      req.action,
      `github_label_add_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
    );
  }
  const returnedLabels = Array.isArray(body)
    ? body
        .map((l) =>
          isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
        )
        .filter(Boolean)
    : labels;
  return {
    ok: true,
    action: req.action,
    result: { owner, repo, number: issueNumber, labels: returnedLabels },
  };
}

async function handleGitHubLabelRemove(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const labelsToRemove = Array.isArray(req.args?.labels)
    ? req.args.labels.map((l) => String(l).trim()).filter(Boolean)
    : typeof req.args?.label === "string" && req.args.label.trim()
      ? [req.args.label.trim()]
      : [];
  if (labelsToRemove.length === 0) {
    return ghIssueFail(req.action, "invalid_args", "请提供要移除的标签名称（label 或 labels）。");
  }
  const removed: string[] = [];
  const notFound: string[] = [];
  let remainingLabels: string[] | undefined;

  for (const labelName of labelsToRemove) {
    const res = await ctx.auth.fetchWithAuth(
      `${repoBase}/issues/${issueNumber}/labels/${encodeURIComponent(labelName)}`,
      { method: "DELETE" },
    );
    if (res.status === 404) {
      notFound.push(labelName);
      continue;
    }
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      return ghIssueFail(
        req.action,
        `github_label_remove_${res.status}`,
        ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
      );
    }
    removed.push(labelName);
    if (Array.isArray(body)) {
      remainingLabels = body
        .map((l) =>
          isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
        )
        .filter(Boolean);
    }
  }
  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      removed,
      notFound,
      ...(remainingLabels !== undefined ? { labels: remainingLabels } : {}),
    },
  };
}

async function handleGitHubAssigneesSet(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  let assignees: string[];
  if (Array.isArray(req.args?.assignees)) {
    assignees = req.args.assignees.map((a) => String(a).trim()).filter(Boolean);
  } else if (typeof req.args?.assignee === "string") {
    const single = req.args.assignee.trim();
    assignees = single ? [single] : [];
  } else {
    return ghIssueFail(
      req.action,
      "invalid_args",
      "请提供 assignees 数组（传空数组 [] 可清空负责人）。",
    );
  }
  const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assignees }),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    return ghIssueFail(
      req.action,
      `github_assignees_set_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
    );
  }
  const returnedAssignees = Array.isArray(body.assignees)
    ? body.assignees
        .map((a) =>
          isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : "",
        )
        .filter(Boolean)
    : assignees;
  return {
    ok: true,
    action: req.action,
    result: { owner, repo, number: issueNumber, assignees: returnedAssignees },
  };
}

async function handleGitHubReactionAdd(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
  repoBase: string,
): Promise<GitHubActionResult> {
  const { owner, repo, issueNumber } = target;
  const rawReaction = String(
    req.args?.content ?? req.args?.reaction ?? req.args?.emoji ?? "👍",
  );
  const content = normalizeGitHubReaction(rawReaction);
  const explicitReviewId =
    req.args?.reviewCommentId !== undefined && req.args?.reviewCommentId !== null
      ? String(req.args.reviewCommentId).trim().replace(/^pr_review_comment:/i, "")
      : "";
  const rawCommentId = String(
    req.args?.commentId ?? req.args?.messageId ?? req.eventId ?? "",
  ).trim();
  const prReviewMatch = /^pr_review_comment:(\d+)$/i.exec(rawCommentId);
  const prReviewCommentId =
    prReviewMatch?.[1] ?? (/^\d+$/.test(explicitReviewId) ? explicitReviewId : "");
  const issueCommentPrefixed = /^(?:issue_comment|comment):(\d+)$/i.exec(rawCommentId);
  const issueCommentId = prReviewCommentId
    ? ""
    : issueCommentPrefixed
      ? issueCommentPrefixed[1]!
      : /^\d+$/.test(rawCommentId)
        ? rawCommentId
        : "";

  const endpoint = prReviewCommentId
    ? `${repoBase}/pulls/comments/${encodeURIComponent(prReviewCommentId)}/reactions`
    : issueCommentId
      ? `${repoBase}/issues/comments/${encodeURIComponent(issueCommentId)}/reactions`
      : `${repoBase}/issues/${issueNumber}/reactions`;

  const res = await ctx.auth.fetchWithAuth(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    return ghIssueFail(
      req.action,
      `github_reaction_${res.status}`,
      ctx.auth.redact(ghRespMsg(body, res.status, `${owner}/${repo}`)),
    );
  }
  return {
    ok: true,
    action: req.action,
    result: {
      owner,
      repo,
      number: issueNumber,
      ...(prReviewCommentId
        ? { reviewCommentId: prReviewCommentId }
        : issueCommentId
          ? { commentId: issueCommentId }
          : {}),
      content,
    },
  };
}

/** Dispatches a GitHub Issue/Label/Assignee/Reaction REST action to its focused handler. */
export async function executeGitHubIssueAction(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
  target: ParsedGitHubTarget,
): Promise<GitHubActionResult> {
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  switch (req.action) {
    case "github.issue.info":
      return handleGitHubIssueInfo(ctx, req, target, repoBase);
    case "github.issue.state":
      return handleGitHubIssueState(ctx, req, target, repoBase);
    case "github.label.add":
      return handleGitHubLabelAdd(ctx, req, target, repoBase);
    case "github.label.remove":
      return handleGitHubLabelRemove(ctx, req, target, repoBase);
    case "github.assignees.set":
      return handleGitHubAssigneesSet(ctx, req, target, repoBase);
    case "reaction.add":
      return handleGitHubReactionAdd(ctx, req, target, repoBase);
    default:
      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `GitHub 平台暂不支持动作 ${req.action}`,
      };
  }
}

async function appendPrReviewCommentsToHistory(params: {
  auth: GitHubAuthClient;
  repoBase: string;
  issueNumber: number;
  safeLimit: number;
  pushEntry: (userObj: unknown, eventId: string, body: string, createdAtRaw: unknown) => void;
  nextSeqId: () => number;
}): Promise<void> {
  const { auth, repoBase, issueNumber, safeLimit, pushEntry, nextSeqId } = params;
  try {
    const reviewRes = await auth.fetchWithAuth(
      `${repoBase}/pulls/${issueNumber}/comments?per_page=${safeLimit}`,
    );
    if (!reviewRes.ok) return;
    const reviewComments = (await reviewRes.json().catch(() => null)) as unknown;
    if (!Array.isArray(reviewComments)) return;
    for (const item of reviewComments) {
      if (!isRecord(item)) continue;
      const filePath = typeof item.path === "string" ? item.path : "";
      const line =
        typeof item.line === "number"
          ? item.line
          : typeof item.original_line === "number"
            ? item.original_line
            : undefined;
      const body = formatPrReviewCommentBody({
        ...(filePath ? { path: filePath } : {}),
        ...(line !== undefined ? { line } : {}),
        body: typeof item.body === "string" ? item.body : "",
        prNumber: issueNumber,
      });
      const eid =
        item.id !== undefined && item.id !== null
          ? `pr_review_comment:${String(item.id)}`
          : `gh_pr_rev_${nextSeqId()}`;
      pushEntry(item.user, eid, body, item.created_at);
    }
  } catch {
    // Best-effort PR review comments merge
  }
}

/**
 * Fetches chronological remote history for a GitHub Issue or PR (including OP, issue comments,
 * and PR inline code review comments when `resourceKind === "pr"` or `issue.pull_request` is set).
 */
export async function fetchGitHubIssuePrHistory(input: {
  auth: GitHubAuthClient;
  apiBaseUrl: string;
  scopeKey: string;
  owner: string;
  repo: string;
  issueNumber: number;
  resourceKind: "issue" | "pr";
  safeLimit: number;
}): Promise<WorldTransportHistoryResult> {
  const { auth, apiBaseUrl, scopeKey, owner, repo, issueNumber, resourceKind, safeLimit } = input;
  const repoBase = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const [issueRes, commentsRes] = await Promise.all([
    auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`),
    auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}/comments?per_page=${safeLimit}`),
  ]);

  if (!issueRes.ok && !commentsRes.ok) {
    return {
      ok: false,
      supported: true,
      source: "none",
      messages: [],
      errorCode: `github_history_${commentsRes.status}`,
      notice: `拉取 GitHub Issue #${issueNumber} 讨论历史失败（HTTP ${commentsRes.status}）。`,
    };
  }

  const mapped: WorldHistoryMessage[] = [];
  let seqId = 1;
  let isPullRequest = resourceKind === "pr";

  const pushEntry = (
    userObj: unknown,
    eventId: string,
    body: string,
    createdAtRaw: unknown,
  ) => {
    const user = isRecord(userObj) ? userObj : {};
    const authorLogin = typeof user.login === "string" ? user.login : "unknown";
    const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
    const tsMs =
      typeof createdAtRaw === "string" && Number.isFinite(Date.parse(createdAtRaw))
        ? Date.parse(createdAtRaw)
        : Date.now();
    mapped.push({
      id: seqId++,
      scopeKey,
      eventId,
      platform: "github",
      senderId: authorId,
      senderLabel: authorLogin,
      direction: auth.isBotOrSelfUser(user) ? "outbound" : "inbound",
      body,
      createdAtMs: tsMs,
    });
  };

  if (issueRes.ok) {
    const issue = (await issueRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (issue) {
      if (issue.pull_request) isPullRequest = true;
      const title = typeof issue.title === "string" ? issue.title.trim() : "";
      const rawBody = typeof issue.body === "string" ? issue.body.trim() : "";
      const opBody = title && rawBody ? `${title}\n\n${rawBody}` : rawBody || title;
      if (opBody) pushEntry(issue.user, `issue_${issueNumber}`, opBody, issue.created_at);
    }
  }

  if (commentsRes.ok) {
    const comments = (await commentsRes.json().catch(() => null)) as unknown;
    if (Array.isArray(comments)) {
      for (const item of comments) {
        if (!isRecord(item)) continue;
        const eid = item.id !== undefined && item.id !== null ? String(item.id) : `gh_hist_${seqId}`;
        pushEntry(item.user, eid, typeof item.body === "string" ? item.body : "", item.created_at);
      }
    }
  }

  if (isPullRequest) {
    await appendPrReviewCommentsToHistory({
      auth,
      repoBase,
      issueNumber,
      safeLimit,
      pushEntry,
      nextSeqId: () => seqId,
    });
  }

  mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const trimmed = mapped.length > safeLimit ? mapped.slice(mapped.length - safeLimit) : mapped;
  return { ok: true, supported: true, source: "remote", messages: trimmed };
}
