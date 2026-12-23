/**
 * GitHub Issues / PRs / Discussions webhook inbound frame normalizer.
 */
import { randomUUID } from "node:crypto";
import {
  parseGitHubScopePath,
  type WorldGitHubResourceKind,
} from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  asTrimmedId,
  firstString,
  firstTrimmedId,
  normalizeAttachments,
  normalizeMessageParts,
  normalizeQuotedMessage,
  omitUndefined,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function resolveGitHubTarget(req: WorldIngestRequest, frame: Record<string, unknown>) {
  const scopeParsed = req.scopeKey ? parseGitHubScopePath(req.scopeKey) : null;
  const owner = asNonEmptyString(frame.owner) ?? scopeParsed?.owner;
  const repo = asNonEmptyString(frame.repo) ?? scopeParsed?.repo;
  const fullRepo =
    owner && repo
      ? `${owner}/${repo}`
      : (firstString(frame.repoFullName, frame.repository) ?? "github/repo");
  const threadId = firstTrimmedId(
    frame.number,
    frame.issueNumber,
    frame.prNumber,
    frame.discussionNumber,
    scopeParsed?.number,
  );
  const rawKind = firstString(frame.resourceKind, frame.kind)?.toLowerCase();
  const resourceKind: WorldGitHubResourceKind =
    rawKind === "discussion"
      ? "discussion"
      : rawKind === "pr" || frame.isPullRequest === true
        ? "pr"
        : (scopeParsed?.resourceKind ?? "issue");

  const issueTitle = firstString(frame.issueTitle, frame.discussionTitle, frame.title);
  let topicLabel = issueTitle;
  if (threadId) {
    const prefix = resourceKind === "discussion" ? `Discussion #${threadId}` : `#${threadId}`;
    topicLabel = issueTitle ? `${prefix} ${issueTitle}` : prefix;
  }

  let defaultChatLabel = fullRepo;
  if (threadId && resourceKind === "discussion") defaultChatLabel = `${fullRepo} Discussion #${threadId}`;
  else if (threadId && resourceKind === "pr") defaultChatLabel = `${fullRepo} #${threadId} (PR)`;

  const chatLabel = firstString(req.chatLabel, frame.chatLabel) ?? defaultChatLabel;
  return { fullRepo, threadId, resourceKind, topicLabel, chatLabel };
}

function buildGitHubMetadata(
  req: WorldIngestRequest,
  frame: Record<string, unknown>,
  resourceKind: WorldGitHubResourceKind,
): Record<string, unknown> {
  const frameMeta = asRecord(frame.metadata);
  const mergedMeta: Record<string, unknown> = {
    ...frameMeta,
    ...(req.metadata ?? {}),
    resourceKind,
  };
  const reviewCommentId = firstTrimmedId(
    frame.reviewCommentId,
    frame.inReplyToId,
    frameMeta.reviewCommentId,
    req.metadata?.reviewCommentId,
  );
  if (reviewCommentId) mergedMeta.reviewCommentId = reviewCommentId;
  const discussionNodeId = firstString(
    frame.discussionNodeId,
    frameMeta.discussionNodeId,
    req.metadata?.discussionNodeId,
  );
  if (discussionNodeId) mergedMeta.discussionNodeId = discussionNodeId;
  const commentKind = firstString(frame.commentKind, frameMeta.commentKind);
  if (commentKind) mergedMeta.commentKind = commentKind;
  const diffPath = firstString(frame.path, frameMeta.path);
  if (diffPath) mergedMeta.path = diffPath;
  if (typeof frame.line === "number") mergedMeta.line = frame.line;
  return mergedMeta;
}

/** Normalizes GitHub webhook comment/issue/PR/discussion frames into canonical `NormalizedFrame` records. */
export function normalizeGitHubFrame(
  req: WorldIngestRequest,
  nowMs: number,
): NormalizedFrame | null {
  const { frame } = req;
  if (frame.isBot === true) return null;

  const target = resolveGitHubTarget(req, frame);
  const eventId =
    firstTrimmedId(frame.commentId, frame.reviewCommentId, frame.id) ??
    `gh_${nowMs}_${randomUUID().slice(0, 8)}`;
  const authorLogin = firstString(frame.authorLogin, frame.author);
  const senderId = asTrimmedId(frame.authorId) ?? authorLogin ?? "gh_user";
  const rawBody = typeof frame.body === "string" ? frame.body : typeof frame.text === "string" ? frame.text : "";
  const att = normalizeAttachments(frame.attachments);
  const mergedMeta = buildGitHubMetadata(req, frame, target.resourceKind);

  return omitUndefined<NormalizedFrame>({
    platform: "github",
    botId: req.botId?.trim() || "default",
    chatKind: "group",
    chatId: target.fullRepo,
    threadId: target.threadId,
    chatLabel: target.chatLabel,
    topicLabel: target.topicLabel,
    eventId,
    senderId,
    senderLabel: authorLogin,
    mentioned: frame.mentioned === true,
    text: rawBody.trim(),
    quotedMessage: normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage),
    replyToMessageId: asNonEmptyString(mergedMeta.reviewCommentId) ?? eventId,
    metadata: mergedMeta,
    githubResourceKind: target.resourceKind,
    parts: normalizeMessageParts(frame.parts),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  });
}
