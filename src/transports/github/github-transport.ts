/**
 * GitHub App Live Transport (`GitHubWorldTransport`):
 * - Lifecycle, outbound Issue/PR/Discussion delivery, remote history fetch, and actions.
 * - Cohesively delegates to 5 zero-circular submodules under `./github/`:
 *   - `github-auth.ts`: RS256 App JWT, Installation Access Token caching, `probeGitHubCredentials`
 *   - `github-poller.ts`: Multi-repo startup baseline seeding & ETag (`304`) incremental polling
 *   - `github-actions.ts`: PR diff budget, checks, review, reviewers, 405/409 merge conflict, issues/labels/reactions
 *   - `github-discussions.ts`: GraphQL Discussions polling, history, reply & Q&A answer marking
 *   - `github-webhook.ts`: HMAC-SHA256 signature verification, bounded delivery cache & event normalizer
 */

import {
  parseGitHubScopePath,
  type WorldChatKind,
  type WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import { fetchSafeAvatarImage } from "../avatar-cache.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  computeReconnectDelayMs,
  isAbortError,
  isRecord,
  normalizeBaseUrl,
  sleepAbortable,
  type WorldAvatarPayload,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportAvatarRequest,
  type WorldTransportCatchUpInput,
  type WorldTransportHistoryResult,
  type WorldTransportInboundPayload,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
  type WorldTransportWatermarkUpdate,
} from "../types.js";
import {
  formatGitHubIntegrationError,
  GitHubAuthClient,
  parseRepoSlug,
  probeGitHubCredentials,
  pruneSet,
  type CachedGitHubIssueMeta,
} from "./github-auth.js";
import {
  executeGitHubRestAction,
  fetchGitHubIssuePrHistory,
  parseGitHubTarget,
} from "./github-actions.js";
import {
  fetchDiscussionHistory,
  markDiscussionCommentAsAnswer,
  sendDiscussionComment,
  type GitHubDiscussionsContext,
} from "./github-discussions.js";
import {
  collectRepoCatchUpOnce,
  pollRepoOnce,
  seedBaselineForRepo,
  type GitHubPollerContext,
} from "./github-poller.js";

// Re-export public helpers from submodules (zero circular imports)
export {
  GitHubAuthClient,
  probeGitHubCredentials,
  signGitHubAppJwt,
  type CachedGitHubIssueMeta,
  type GitHubGraphQLResult,
} from "./github-auth.js";
export {
  GITHUB_REPO_READ_ACTIONS,
  executeGitHubRestAction,
  executePublicGitHubRepoReadAction,
  normalizeGitHubReaction,
  parseGitHubRepoTarget,
  parseGitHubTarget,
  type GitHubActionRequest,
  type GitHubActionResult,
  type GitHubActionsContext,
  type ParsedGitHubTarget,
} from "./github-actions.js";
export {
  fetchDiscussionHistory,
  isDiscussionsUnavailableError,
  markDiscussionCommentAsAnswer,
  pollRepoDiscussions,
  resolveDiscussionNodeId,
  seedDiscussionsBaseline,
  sendDiscussionComment,
  type GitHubDiscussionsContext,
} from "./github-discussions.js";
export {
  GitHubWebhookDeliveryCache,
  normalizeGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
  type GitHubWebhookNormalizeResult,
} from "./github-webhook.js";

const DEFAULT_POLL_INTERVAL_MS = 5_000;

function extractReviewCommentReplyId(req: WorldTransportOutboundRequest): string | null {
  const metaVal = req.metadata?.reviewCommentId;
  if (typeof metaVal === "number" && Number.isInteger(metaVal) && metaVal > 0) {
    return String(metaVal);
  }
  if (typeof metaVal === "string" && metaVal.trim() !== "") {
    const cleaned = metaVal.trim().replace(/^pr_review_comment:/i, "").trim();
    if (/^\d+$/.test(cleaned)) return cleaned;
  }
  const replyTo = typeof req.replyToMessageId === "string" ? req.replyToMessageId.trim() : "";
  if (/^pr_review_comment:/i.test(replyTo)) {
    const cleaned = replyTo.replace(/^pr_review_comment:/i, "").trim();
    if (/^\d+$/.test(cleaned)) return cleaned;
  }
  return null;
}

/** Live GitHub App / PAT transport supporting Issues, PRs, PR inline reviews, and Discussions. */
export class GitHubWorldTransport implements WorldPlatformTransport {
  readonly platform = "github" as const;
  readonly botId: string;

  private readonly auth: GitHubAuthClient;
  private readonly configuredRepos: string[];
  private readonly apiBaseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private watchedRepos: string[] = [];
  private readonly seenCommentIds = new Set<string>();
  private readonly seenIssueIds = new Set<string>();
  private readonly seenReviewCommentIds = new Set<string>();
  private readonly seenDiscussionIds = new Set<string>();
  private readonly seenDiscussionCommentIds = new Set<string>();
  private readonly commentEtagByRepo = new Map<string, string>();
  private readonly issueEtagByRepo = new Map<string, string>();
  private readonly reviewCommentEtagByRepo = new Map<string, string>();
  private readonly lastPollSinceByRepo = new Map<string, string>();
  private readonly issueMetaCache = new Map<string, CachedGitHubIssueMeta>();
  private readonly discussionNodeIdCache = new Map<string, string>();
  private readonly discussionsUnavailableByRepo = new Map<string, string>();

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private status: WorldTransportStatusInfo;
  private readonly hasInitialWatermark: boolean;
  private hydratedSinceIso: string | null = null;
  private baselineHandled = false;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.github);
    this.auth = new GitHubAuthClient({
      credentials: opts.credentials,
      apiBaseUrl: this.apiBaseUrl,
    });
    this.configuredRepos = Array.isArray(opts.credentials.repos)
      ? [
          ...new Set(
            opts.credentials.repos
              .map((r) => parseRepoSlug(String(r))?.fullName ?? "")
              .filter(Boolean),
          ),
        ]
      : [];
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 500;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;

    const wm = opts.initialWatermark;
    this.hasInitialWatermark = Boolean(wm && wm.cursorType === "github_since_iso" && wm.cursorValue.trim());
    if (this.hasInitialWatermark && wm) {
      this.hydratedSinceIso = wm.cursorValue.trim();
      for (const repo of this.configuredRepos) {
        this.lastPollSinceByRepo.set(repo, this.hydratedSinceIso);
      }
      this.hydrateSeenIds(wm.seenIds);
    }

    this.status = {
      platform: "github",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
    };
  }

  private hydrateSeenIds(seenIds: readonly string[]): void {
    for (const raw of seenIds) {
      const id = raw.trim();
      if (!id) continue;
      if (id.startsWith("c:")) {
        this.seenCommentIds.add(id.slice(2));
      } else if (id.startsWith("i:")) {
        this.seenIssueIds.add(id.slice(2));
      } else if (id.startsWith("r:")) {
        this.seenReviewCommentIds.add(id.slice(2));
      } else {
        this.seenCommentIds.add(id);
        this.seenIssueIds.add(id);
        this.seenReviewCommentIds.add(id);
      }
    }
  }

  private collectTaggedSeenIds(): string[] {
    const out: string[] = [];
    for (const id of [...this.seenCommentIds].slice(-80)) out.push(`c:${id}`);
    for (const id of [...this.seenIssueIds].slice(-60)) out.push(`i:${id}`);
    for (const id of [...this.seenReviewCommentIds].slice(-60)) out.push(`r:${id}`);
    return out.slice(-200);
  }

  getWatermarkSnapshot(): WorldTransportWatermarkUpdate | null {
    const timestamps = [...this.lastPollSinceByRepo.values()].filter(Boolean).sort();
    const cursorValue = timestamps[timestamps.length - 1] ?? this.hydratedSinceIso;
    if (!cursorValue) return null;
    return {
      scopeKey: "*",
      cursorType: "github_since_iso",
      cursorValue,
      seenIds: this.collectTaggedSeenIds(),
    };
  }

  private emitWatermark(): void {
    const snap = this.getWatermarkSnapshot();
    if (snap) this.opts.onWatermarkUpdate?.(snap);
  }

  async fetchOfflineCatchUp(
    input: WorldTransportCatchUpInput,
  ): Promise<WorldTransportInboundPayload[]> {
    const wm = input.watermarks.find((w) => w.cursorType === "github_since_iso");
    const sinceIso = wm?.cursorValue.trim() || this.hydratedSinceIso;
    if (!sinceIso) return [];
    if (wm) this.hydrateSeenIds(wm.seenIds);

    const abort = new AbortController();
    try {
      if (this.auth.isAppAuthMode()) {
        const jwt = await this.auth.createAppJwt();
        await this.auth.fetchAppIdentity(jwt, abort.signal).catch(() => {});
        await this.auth.getAuthToken(false, abort.signal);
      }
      if (this.watchedRepos.length === 0) {
        this.watchedRepos = await this.discoverWatchedRepos(abort.signal);
      }
      const pollerCtx = this.getPollerContext();
      const collected: WorldTransportInboundPayload[] = [];
      for (const repoFull of this.watchedRepos) {
        this.lastPollSinceByRepo.set(repoFull, sinceIso);
        const batch = await collectRepoCatchUpOnce(
          pollerCtx,
          repoFull,
          sinceIso,
          input.offlineDurationMs,
          abort.signal,
        );
        collected.push(...batch);
        this.lastPollSinceByRepo.set(repoFull, new Date().toISOString());
      }
      this.baselineHandled = true;
      this.emitWatermark();
      return collected;
    } catch {
      return [];
    }
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
  }

  /** Invalidates cached GitHub App Installation Access Token and resets Discussions capability cache. */
  invalidateAuthCache(): void {
    this.auth.invalidateInstallToken();
    this.discussionsUnavailableByRepo.clear();
  }

  /** Returns clean diagnostic notes for repos where GitHub Discussions are disabled or lack permission. */
  getDiscussionsDiagnostics(): Record<string, string> {
    return Object.fromEntries(this.discussionsUnavailableByRepo.entries());
  }

  private getDiscussionsContext(): GitHubDiscussionsContext {
    return {
      botId: this.botId,
      auth: this.auth,
      seenDiscussionIds: this.seenDiscussionIds,
      seenDiscussionCommentIds: this.seenDiscussionCommentIds,
      discussionNodeIdCache: this.discussionNodeIdCache,
      discussionsUnavailableByRepo: this.discussionsUnavailableByRepo,
      isStopped: () => this.stopped,
      onInbound: (payload) => this.opts.callbacks.onInbound(payload),
      log: this.opts.callbacks.log,
    };
  }

  private getPollerContext(): GitHubPollerContext {
    return {
      botId: this.botId,
      apiBaseUrl: this.apiBaseUrl,
      auth: this.auth,
      seenCommentIds: this.seenCommentIds,
      seenIssueIds: this.seenIssueIds,
      seenReviewCommentIds: this.seenReviewCommentIds,
      commentEtagByRepo: this.commentEtagByRepo,
      issueEtagByRepo: this.issueEtagByRepo,
      reviewCommentEtagByRepo: this.reviewCommentEtagByRepo,
      lastPollSinceByRepo: this.lastPollSinceByRepo,
      issueMetaCache: this.issueMetaCache,
      isStopped: () => this.stopped,
      onInbound: (payload) => this.opts.callbacks.onInbound(payload),
      getDiscussionsContext: () => this.getDiscussionsContext(),
    };
  }

  private setStatus(patch: Partial<WorldTransportStatusInfo>): void {
    const nextState = patch.state ?? this.status.state;
    const nextError =
      patch.lastError !== undefined ? this.auth.redact(patch.lastError) : this.status.lastError;
    this.status = {
      ...this.status,
      ...patch,
      state: nextState,
      stateLabel: patch.stateLabel ?? TRANSPORT_STATE_LABELS[nextState],
      ...(nextError !== undefined ? { lastError: nextError } : {}),
    };
    if ("lastError" in patch && patch.lastError === undefined) {
      delete this.status.lastError;
    }
    this.opts.callbacks.onStatusChange?.(this.getStatus());
  }

  async probe(): Promise<WorldTransportProbeResult> {
    return probeGitHubCredentials(this.auth, {
      botId: this.botId,
      configuredRepos: this.configuredRepos,
    });
  }

  private async discoverWatchedRepos(signal?: AbortSignal): Promise<string[]> {
    if (this.configuredRepos.length > 0) {
      return [...this.configuredRepos];
    }
    try {
      const res = await this.auth.fetchWithAuth(
        `${this.apiBaseUrl}/installation/repositories?per_page=50`,
        { signal },
      );
      if (!res.ok) return [];
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const list = Array.isArray(body?.repositories) ? body.repositories : [];
      const found: string[] = [];
      for (const item of list) {
        if (!isRecord(item)) continue;
        const fullName =
          typeof item.full_name === "string" ? parseRepoSlug(item.full_name)?.fullName : null;
        if (fullName && !found.includes(fullName)) found.push(fullName);
      }
      return found;
    } catch {
      return [];
    }
  }

  private async initBaselineIfNeeded(
    pollerCtx: GitHubPollerContext,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.baselineHandled) return;
    if (this.hasInitialWatermark && this.hydratedSinceIso) {
      for (const repoFull of this.watchedRepos) {
        if (!this.lastPollSinceByRepo.has(repoFull)) {
          this.lastPollSinceByRepo.set(repoFull, this.hydratedSinceIso);
        }
      }
      this.baselineHandled = true;
      return;
    }
    for (const repoFull of this.watchedRepos) {
      if (this.stopped || signal.aborted) return;
      await seedBaselineForRepo(pollerCtx, repoFull, signal);
    }
    this.emitWatermark();
    this.baselineHandled = true;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollAbort = new AbortController();
    const signal = this.pollAbort.signal;

    this.setStatus({ state: "connecting", lastError: undefined });

    let identityLabel = `GitHub App (${this.auth.appId || this.botId})`;
    try {
      if (this.auth.isAppAuthMode()) {
        const jwt = await this.auth.createAppJwt();
        const appInfo = await this.auth.fetchAppIdentity(jwt, signal);
        const slug = appInfo.ok && appInfo.slug ? appInfo.slug : this.auth.getSelfSlug();
        if (slug) identityLabel = `${slug}[bot] (${this.auth.appId})`;
        await this.auth.getAuthToken(false, signal);
      } else if (this.auth.directToken) {
        identityLabel = `GitHub Bot (${this.botId})`;
      }

      const pollerCtx = this.getPollerContext();
      if (this.watchedRepos.length === 0) {
        this.watchedRepos = await this.discoverWatchedRepos(signal);
      }
      await this.initBaselineIfNeeded(pollerCtx, signal);
      if (this.stopped || signal.aborted) return;

      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        identityLabel,
        lastError: undefined,
      });
    } catch (err) {
      if (this.stopped || signal.aborted) return;
      this.setStatus({
        state: "reconnecting",
        reconnectAttempts: 1,
        identityLabel,
        lastError: this.auth.sanitizeError(err),
      });
    }

    this.pollLoopPromise = this.runPollLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => {});
      this.pollLoopPromise = null;
    }
    this.emitWatermark();
    this.setStatus({ state: "disconnected" });
  }

  private async pollWatchedReposTick(signal: AbortSignal): Promise<void> {
    const pollerCtx = this.getPollerContext();
    if (this.watchedRepos.length === 0) {
      this.watchedRepos = await this.discoverWatchedRepos(signal);
      if (!this.hasInitialWatermark && !this.baselineHandled) {
        for (const repoFull of this.watchedRepos) {
          if (this.stopped || signal.aborted) return;
          await seedBaselineForRepo(pollerCtx, repoFull, signal);
        }
        this.baselineHandled = true;
      }
    }

    for (const repoFull of this.watchedRepos) {
      if (this.stopped || signal.aborted) return;
      await pollRepoOnce(pollerCtx, repoFull, signal);
      this.lastPollSinceByRepo.set(repoFull, new Date().toISOString());
    }
    if (this.watchedRepos.length > 0) {
      this.emitWatermark();
    }

    if (this.status.state !== "connected" || this.status.reconnectAttempts > 0) {
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        lastError: undefined,
      });
    }
  }

  private async runPollLoop(): Promise<void> {
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;

      await sleepAbortable(this.pollIntervalMs, signal);
      if (this.stopped || signal.aborted) break;

      try {
        await this.pollWatchedReposTick(signal);
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.status.reconnectAttempts + 1;
        this.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: this.auth.sanitizeError(err),
        });
        const delayMs = computeReconnectDelayMs(attempts, this.reconnectBaseMs, this.reconnectMaxMs);
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const target = parseGitHubTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      threadId: req.threadId,
    });
    if (!target) {
      return {
        ok: false,
        errorCode: "invalid_github_target",
        errorMessage: "无法解析 GitHub 仓库与 Issue/PR/Discussion 编号，请提供 owner/repo 与编号。",
      };
    }

    const { owner, repo, number: num, resourceKind } = target;
    const repoFullName = `${owner}/${repo}`;
    const repoBase = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    try {
      if (resourceKind === "discussion") {
        return await sendDiscussionComment(
          this.getDiscussionsContext(),
          owner,
          repo,
          num,
          req.text,
          req.metadata,
        );
      }

      const reviewCommentReplyId = extractReviewCommentReplyId(req);
      if (reviewCommentReplyId) {
        const res = await this.auth.fetchWithAuth(
          `${repoBase}/pulls/${num}/comments/${encodeURIComponent(reviewCommentReplyId)}/replies`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body: req.text }),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body || body.id === undefined || body.id === null) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            errorCode: `github_review_reply_${res.status}`,
            errorMessage: this.auth.redact(formatGitHubIntegrationError(res.status, msg, repoFullName)),
          };
        }
        const remoteMessageId = String(body.id);
        this.seenReviewCommentIds.add(`${repoFullName}:${remoteMessageId}`);
        pruneSet(this.seenReviewCommentIds);
        return { ok: true, remoteMessageId };
      }

      const res = await this.auth.fetchWithAuth(`${repoBase}/issues/${num}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: req.text }),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body || body.id === undefined || body.id === null) {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          errorCode: `github_send_${res.status}`,
          errorMessage: this.auth.redact(formatGitHubIntegrationError(res.status, msg, repoFullName)),
        };
      }
      const remoteMessageId = String(body.id);
      this.seenCommentIds.add(`${repoFullName}:${remoteMessageId}`);
      pruneSet(this.seenCommentIds);
      return { ok: true, remoteMessageId };
    } catch (err) {
      return {
        ok: false,
        errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
        errorMessage: this.auth.sanitizeError(err),
        uncertain: isAbortError(err),
      };
    }
  }

  async fetchHistory(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult> {
    const target = parseGitHubTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      threadId: req.threadId,
    });
    if (!target) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "invalid_github_target",
        notice: "无法解析 GitHub 仓库与 Issue/PR/Discussion 编号，无法拉取远端讨论记录。",
      };
    }

    const { owner, repo, number: issueNumber, resourceKind } = target;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(req.limit || 30)));
    try {
      if (resourceKind === "discussion") {
        return await fetchDiscussionHistory(
          this.getDiscussionsContext(),
          req.scopeKey,
          owner,
          repo,
          issueNumber,
          safeLimit,
        );
      }
      return await fetchGitHubIssuePrHistory({
        auth: this.auth,
        apiBaseUrl: this.apiBaseUrl,
        scopeKey: req.scopeKey,
        owner,
        repo,
        issueNumber,
        resourceKind,
        safeLimit,
      });
    } catch (err) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "transport_error",
        notice: this.auth.sanitizeError(err),
      };
    }
  }

  async callAction(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  }): Promise<WorldTransportActionResult> {
    try {
      if (req.action === "github.discussion.answer") {
        return await markDiscussionCommentAsAnswer(this.getDiscussionsContext(), req);
      }
      return await executeGitHubRestAction(
        {
          botId: this.botId,
          apiBaseUrl: this.apiBaseUrl,
          auth: this.auth,
          seenIssueIds: this.seenIssueIds,
          issueMetaCache: this.issueMetaCache,
        },
        req,
      );
    } catch (err) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_error",
        errorMessage: this.auth.sanitizeError(err),
      };
    }
  }

  private async fetchGitHubUserAvatarByLogin(
    login: string,
    source: string,
  ): Promise<WorldAvatarPayload | null> {
    const cleaned = login.trim();
    if (!cleaned || cleaned.length > 100 || /[/?#\\]/.test(cleaned)) return null;
    // Numeric GitHub IDs can belong to GitHub App Bots whose real avatar lives at
    // `avatars.githubusercontent.com/in/<appId>` (while `/u/<id>` returns an identicon).
    // Resolve the canonical `avatar_url` via `/user/<id>` first, falling back to `/u/<id>`.
    if (/^\d+$/.test(cleaned)) {
      try {
        const res = await this.auth.fetchWithAuth(`${this.apiBaseUrl}/user/${cleaned}`, {
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          const url = typeof body?.avatar_url === "string" ? body.avatar_url.trim() : "";
          if (url) {
            const img = await fetchSafeAvatarImage(url, { source });
            if (img) return img;
          }
        }
      } catch {
        // Fall through to public `/u/<id>` fallback
      }
      return fetchSafeAvatarImage(`https://avatars.githubusercontent.com/u/${cleaned}?s=96`, {
        source,
      });
    }
    if (/^[A-Za-z0-9-]+$/.test(cleaned)) {
      const fast = await fetchSafeAvatarImage(
        `https://avatars.githubusercontent.com/${encodeURIComponent(cleaned)}?s=96`,
        { source },
      );
      if (fast) return fast;
    }
    try {
      const res = await this.auth.fetchWithAuth(
        `${this.apiBaseUrl}/users/${encodeURIComponent(cleaned)}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const url = typeof body?.avatar_url === "string" ? body.avatar_url.trim() : "";
      return url ? fetchSafeAvatarImage(url, { source }) : null;
    } catch {
      return null;
    }
  }

  async resolveAvatar(req: WorldTransportAvatarRequest): Promise<WorldAvatarPayload | null> {
    if (req.kind === "bot") {
      try {
        if (this.auth.isAppAuthMode()) {
          const jwt = await this.auth.createAppJwt();
          const identity = await this.auth.fetchAppIdentity(jwt, AbortSignal.timeout(8_000));
          const slug = identity?.slug?.trim();
          if (slug) {
            const botImg = await this.fetchGitHubUserAvatarByLogin(`${slug}[bot]`, "github.bot");
            if (botImg) return botImg;
          }
        } else {
          const res = await this.auth.fetchWithAuth(`${this.apiBaseUrl}/user`, {
            signal: AbortSignal.timeout(8_000),
          });
          if (res.ok) {
            const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            const url = typeof body?.avatar_url === "string" ? body.avatar_url.trim() : "";
            if (url) return fetchSafeAvatarImage(url, { source: "github.bot" });
          }
        }
      } catch {
        // Fall through to botId login attempt
      }
      return this.fetchGitHubUserAvatarByLogin(this.botId, "github.bot");
    }

    if (req.kind === "chat") {
      const fromScope = req.scopeKey ? parseGitHubScopePath(req.scopeKey)?.owner : undefined;
      const rawTarget = req.targetId.trim();
      const owner = fromScope ?? rawTarget.split("/")[0]?.split("#")[0]?.trim() ?? "";
      return owner ? this.fetchGitHubUserAvatarByLogin(owner, "github.repo") : null;
    }

    return this.fetchGitHubUserAvatarByLogin(req.targetId.trim(), "github.user");
  }
}
