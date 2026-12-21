/**
 * Pure formatting and partitioning helpers for `WorldInboxDrawer`.
 * Keeps Markdown stripping, queue partitioning, and scope label resolution
 * separate from drawer rendering to maintain strict file and function size bounds.
 */
import type {
  WorldApprovalRecord,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldWorkerRunRecord,
  WorldWorkerRunStatus,
} from "../../shared/vocabulary.js";

/** Penguin `Dot` tone and Chinese label per interactive question status. */
export const QUESTION_STATUS_META: Readonly<
  Record<WorldQuestionStatus, { label: string; tone: "attention" | "success" | "neutral" }>
> = {
  pending: { label: "待回答", tone: "attention" },
  answered: { label: "已回答", tone: "success" },
  expired: { label: "已超时", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

/** Penguin `Dot` tone and Chinese label per background worker run status. */
export const WORKER_STATUS_META: Readonly<
  Record<WorldWorkerRunStatus, { label: string; tone: "info" | "success" | "attention" | "danger" }>
> = {
  running: { label: "运行中", tone: "info" },
  completed: { label: "已完成", tone: "success" },
  awaiting_human: { label: "待确认", tone: "attention" },
  failed: { label: "失败", tone: "danger" },
};

/** Partitioned human-in-the-loop queues for the Inbox Drawer's `pending` and `history` tabs. */
export interface InboxQueues {
  pendingApprovals: WorldApprovalRecord[];
  resolvedApprovals: WorldApprovalRecord[];
  pendingOwners: WorldPendingOwnerClaim[];
  pendingQuestions: WorldQuestionRecord[];
  historyQuestions: WorldQuestionRecord[];
  activeWorkers: WorldWorkerRunRecord[];
  historyWorkers: WorldWorkerRunRecord[];
  pendingCount: number;
  historyCount: number;
}

/** Splits overview queues into actionable pending items vs. completed/resolved history items. */
export function partitionInboxItems(overview: WorldOverviewResponse | null): InboxQueues {
  const approvals = overview?.approvals ?? [];
  const pendingOwners = overview?.pendingOwners ?? [];
  const questions = overview?.questions ?? [];
  const workers = overview?.workers ?? [];

  const pendingApprovals = approvals.filter((item) => item.status === "pending");
  const resolvedApprovals = approvals.filter((item) => item.status !== "pending");
  const pendingQuestions = questions.filter((item) => item.status === "pending");
  const historyQuestions = questions.filter((item) => item.status !== "pending");
  const activeWorkers = workers.filter(
    (item) => item.status === "running" || item.status === "awaiting_human",
  );
  const historyWorkers = workers.filter(
    (item) => item.status !== "running" && item.status !== "awaiting_human",
  );

  return {
    pendingApprovals,
    resolvedApprovals,
    pendingOwners,
    pendingQuestions,
    historyQuestions,
    activeWorkers,
    historyWorkers,
    pendingCount:
      pendingApprovals.length +
      pendingOwners.length +
      pendingQuestions.length +
      activeWorkers.length,
    historyCount: resolvedApprovals.length + historyQuestions.length + historyWorkers.length,
  };
}

/** Builds a scopeKey -> readable platform/chat label map from overview scopes. */
export function buildInboxScopeLabelMap(overview: WorldOverviewResponse | null): Map<string, string> {
  const map = new Map<string, string>();
  for (const scope of overview?.scopes ?? []) {
    const topic = scope.topicLabel ? ` / ${scope.topicLabel}` : "";
    map.set(scope.scopeKey, `${scope.platformLabel} · ${scope.chatLabel}${topic}`);
  }
  for (const disc of overview?.discoveredScopes ?? []) {
    if (!map.has(disc.scopeKey)) {
      const topic = disc.topicLabel ? ` / ${disc.topicLabel}` : "";
      map.set(disc.scopeKey, `${disc.platform} · ${disc.chatLabel}${topic}`);
    }
  }
  return map;
}

/** Formats a first-message owner claim sender handle or ID for display. */
export function formatPendingOwnerSender(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (!label) return claim.senderId;
  return label.startsWith("@") ? label : `@${label}`;
}

/** Formats the responder identity for an answered interactive question. */
export function formatQuestionAnsweredBy(answeredBy?: string): string | undefined {
  const trimmed = answeredBy?.trim();
  if (!trimmed) return undefined;
  return trimmed === "local_desktop" ? "电脑端" : trimmed;
}

/** Strips raw Markdown syntax markers (`**`, `` ` ``, `#`, list numbers, links) into readable plain text. */
export function stripMarkdownToPlain(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/```[^\n]*\n?/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:\d+\.\s+|[-*+]\s+)/, "")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, "$1$2")
        .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, "$1$2")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  return lines.join("\n");
}

const HEADLINE_MAX_CHARS = 88;

/** Extracts a single-line plain-text headline and optional full summary for a background worker. */
export function formatWorkerHeadline(worker: WorldWorkerRunRecord): {
  headline: string;
  fullSummary: string | null;
} {
  const raw = worker.summary || worker.promptPreview || worker.scopeKey;
  const cleaned = stripMarkdownToPlain(raw);
  if (!cleaned) {
    return { headline: worker.scopeKey, fullSummary: null };
  }
  const lines = cleaned.split("\n");
  const firstLine = lines[0] ?? worker.scopeKey;
  const truncated =
    firstLine.length > HEADLINE_MAX_CHARS
      ? `${firstLine.slice(0, HEADLINE_MAX_CHARS - 1)}…`
      : firstLine;
  const hasMore = lines.length > 1 || firstLine.length > HEADLINE_MAX_CHARS;
  return {
    headline: truncated,
    fullSummary: hasMore ? cleaned : null,
  };
}
