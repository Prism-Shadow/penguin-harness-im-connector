/**
 * Display metadata and payload parsers for `WorldApprovalModal`.
 * Extracts GitHub PR merge fields and formats raw scope keys into readable Chinese labels.
 */
import type { WorldApprovalKind, WorldApprovalRecord } from "../../shared/vocabulary.js";
import { parseGitHubScopeKey } from "../api-meta";

/** Badge tone per approval kind. */
export const APPROVAL_KIND_TONE: Readonly<Record<WorldApprovalKind, "attention" | "info" | "danger">> = {
  cross_group_share: "attention",
  group_reopen: "info",
  file_send: "danger",
  github_pr_merge: "danger",
  extension_write: "danger",
};

/** Fallback Chinese label per approval kind when `item.kindLabel` is omitted. */
export const APPROVAL_KIND_LABEL: Readonly<Record<WorldApprovalKind, string>> = {
  cross_group_share: "跨群信息共享",
  group_reopen: "单群重开对话",
  file_send: "外部文件发送",
  github_pr_merge: "合并 GitHub PR",
  extension_write: "写入或修改扩展插件",
};

/** Status badge metadata for resolved approval history items. */
export const APPROVAL_STATUS_META = {
  pending: { label: "待你确认", tone: "attention" },
  approved: { label: "已批准", tone: "success" },
  rejected: { label: "已拒绝", tone: "neutral" },
} as const;

const MERGE_METHOD_LABELS: Readonly<Record<string, string>> = {
  squash: "squash（压缩合并 · 将多条提交压缩为 1 条提交合入目标分支）",
  merge: "merge（标准合并 · 保留全部提交历史并生成合并节点）",
  rebase: "rebase（变基合并 · 将提交线性重放到目标分支顶部）",
};

const PLATFORM_NAMES: Record<string, string> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub 代码仓",
};

/** Converts a canonical scope key into a user-friendly Chinese platform/chat label. */
export function formatFriendlyScope(scopeKey?: string): string {
  if (!scopeKey) return "";
  const gh = parseGitHubScopeKey(scopeKey);
  if (gh) {
    const item = gh.itemNumber ? ` / ${gh.itemKind ? `${gh.itemKind} ` : ""}#${gh.itemNumber}` : "";
    return `GitHub 代码仓 · 仓库 ${gh.repo}${item}`;
  }
  const parts = scopeKey.split("/").filter(Boolean);
  if (parts.length < 4) return scopeKey;
  const platform = PLATFORM_NAMES[parts[0]!] ?? parts[0]!;
  const kind = parts[2] === "private" ? "私聊" : "群聊";
  const chat = parts[3]!;
  const topic = parts[4] === "topic" && parts[5] ? ` / 话题 ${parts[5]}` : "";
  return `${platform} · ${kind} ${chat}${topic}`;
}

/** Returns the first non-empty trimmed string across candidate values. */
function firstNonEmpty(...vals: unknown[]): string | undefined {
  for (const val of vals) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

/** Returns the first positive integer string across candidate values (stripping leading `#`). */
function firstPositiveInt(...vals: unknown[]): string | undefined {
  for (const val of vals) {
    if (typeof val === "number" && Number.isInteger(val) && val > 0) return String(val);
    if (typeof val === "string") {
      const cleaned = val.trim().replace(/^#/, "");
      if (/^\d+$/.test(cleaned) && Number(cleaned) > 0) return cleaned;
    }
  }
  return undefined;
}

/** Structured GitHub PR merge details extracted from an approval record payload. */
export interface GitHubPrMergeMeta {
  repo?: string;
  prNumber?: string;
  mergeMethodRaw?: string;
  mergeMethodLabel: string;
  requestedBy?: string;
  commitTitle?: string;
}

/** Resolves `owner/repo` from payload fields or the parsed scope key. */
function resolveMergeRepo(
  payload: Record<string, unknown>,
  scopeRepo?: string,
): string | undefined {
  const rawRepo = firstNonEmpty(payload.repo);
  if (rawRepo && rawRepo.includes("/")) return rawRepo;
  const rawOwner = firstNonEmpty(payload.owner);
  if (rawOwner && rawRepo) return `${rawOwner}/${rawRepo}`;
  return firstNonEmpty(payload.repository) ?? scopeRepo;
}

/** Extracts normalized GitHub PR merge metadata for high-risk approval confirmation cards. */
export function extractGitHubPrMergeMeta(item: WorldApprovalRecord): GitHubPrMergeMeta {
  const payload = item.payload ?? {};
  const parsedScope = parseGitHubScopeKey(item.sourceScopeKey || item.targetScopeKey);

  const repo = resolveMergeRepo(payload, parsedScope?.repo);
  const prNumber =
    firstPositiveInt(
      payload.prNumber,
      payload.pullNumber,
      payload.pull_number,
      payload.number,
      payload.issueNumber,
    ) ?? parsedScope?.itemNumber;

  const mergeMethodRaw = firstNonEmpty(
    payload.mergeMethod,
    payload.merge_method,
    payload.method,
  )?.toLowerCase();
  const mergeMethodLabel = mergeMethodRaw
    ? (MERGE_METHOD_LABELS[mergeMethodRaw] ?? mergeMethodRaw)
    : "按仓库默认合并方式";

  const requestedBy = firstNonEmpty(
    item.requestedBy,
    payload.requestedBy,
    payload.requested_by,
    payload.senderLabel,
    payload.senderId,
  );
  const commitTitle = firstNonEmpty(payload.commitTitle, payload.commit_title);

  return {
    ...(repo ? { repo } : {}),
    ...(prNumber ? { prNumber } : {}),
    ...(mergeMethodRaw ? { mergeMethodRaw } : {}),
    mergeMethodLabel,
    ...(requestedBy ? { requestedBy } : {}),
    ...(commitTitle ? { commitTitle } : {}),
  };
}

/** Generates a unique idempotency interaction ID for an approve/reject click. */
export function makeApprovalInteractionId(
  approvalId: string,
  decision: "approve" | "reject",
  viewVersion: number,
): string {
  return `ui_${approvalId}_v${viewVersion}_${decision}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
