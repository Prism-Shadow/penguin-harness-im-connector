/**
 * Local visual approval modal for World actions:
 * cross-group sharing, group reopen authorization, external file send approval,
 * and high-risk GitHub PR merge confirmation.
 */
import { useState } from "react";
import { Badge, Button, EmptyState, Input, Modal, Notice } from "@prismshadow/penguin-ui";
import type { WorldApprovalRecord } from "../../shared/vocabulary.js";
import { ApprovalResultBanner, type ApprovedResultNotice } from "./ApprovalResultBanner";
import {
  APPROVAL_KIND_LABEL,
  APPROVAL_KIND_TONE,
  APPROVAL_STATUS_META,
  extractGitHubPrMergeMeta,
  formatFriendlyScope,
  makeApprovalInteractionId,
  type GitHubPrMergeMeta,
} from "./approval-modal-helpers";

export type { ApprovedResultNotice };

/** Metadata passed alongside an approval decision for optimistic concurrency & idempotency. */
export interface ApprovalResolveMeta {
  note?: string;
  viewVersion: number;
  interactionId: string;
}

/** Props for `WorldApprovalModal`. */
export interface WorldApprovalModalProps {
  open: boolean;
  approvals: readonly WorldApprovalRecord[];
  busyId: string | null;
  conflictBanner?: string | null;
  lastApprovedResult?: ApprovedResultNotice | null;
  onDismissApprovedResult?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onClearConflict?: () => void;
  onRefresh?: () => Promise<void>;
  onClose: () => void;
  onResolve: (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => Promise<void>;
}

/** Renders the structured repository, PR number, and merge method grid for GitHub PR merge approvals. */
function GitHubPrMergeSummary({ meta }: { meta: GitHubPrMergeMeta }) {
  return (
    <div className="grid grid-cols-1 gap-1.5 rounded-lg border border-red-500/25 bg-surface px-2.5 py-2 text-xs sm:grid-cols-2">
      {meta.repo && (
        <div className="min-w-0">
          <span className="text-[11px] text-fg-muted">目标仓库：</span>
          <span className="break-all font-mono text-[11px] font-medium text-fg">{meta.repo}</span>
        </div>
      )}
      {meta.prNumber && (
        <div className="min-w-0">
          <span className="text-[11px] text-fg-muted">PR 编号：</span>
          <span className="font-mono text-[11px] font-semibold text-fg">#{meta.prNumber}</span>
        </div>
      )}
      <div className="min-w-0 sm:col-span-2">
        <span className="text-[11px] text-fg-muted">合并方式：</span>
        <span className="break-words text-[11px] font-medium text-fg">{meta.mergeMethodLabel}</span>
      </div>
      {meta.requestedBy && (
        <div className="min-w-0 sm:col-span-2">
          <span className="text-[11px] text-fg-muted">发起人：</span>
          <span className="break-words text-[11px] font-medium text-fg">{meta.requestedBy}</span>
        </div>
      )}
      {meta.commitTitle && (
        <div className="min-w-0 sm:col-span-2">
          <span className="text-[11px] text-fg-muted">提交标题：</span>
          <span className="break-words text-[11px] text-fg">{meta.commitTitle}</span>
        </div>
      )}
    </div>
  );
}

/** Renders a single pending approval card with impact breakdown, note input, and approve/reject actions. */
function PendingApprovalCard({
  item,
  acting,
  note,
  onChangeNote,
  onResolve,
}: {
  item: WorldApprovalRecord;
  acting: boolean;
  note: string;
  onChangeNote: (next: string) => void;
  onResolve: WorldApprovalModalProps["onResolve"];
}) {
  const viewVersion = item.viewVersion ?? 1;
  const isGitHubPrMerge = item.kind === "github_pr_merge";
  const prMergeMeta = isGitHubPrMerge ? extractGitHubPrMergeMeta(item) : null;
  const kindLabel = item.kindLabel || APPROVAL_KIND_LABEL[item.kind];

  const resolveWith = (decision: "approve" | "reject") =>
    void onResolve(item.id, decision, {
      note: note.trim() || undefined,
      viewVersion,
      interactionId: makeApprovalInteractionId(item.id, decision, viewVersion),
    });

  return (
    <div
      className={`space-y-2.5 rounded-xl border p-3 ${
        isGitHubPrMerge ? "border-red-500/45 bg-red-500/5" : "border-line bg-surface-subtle/60"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone={APPROVAL_KIND_TONE[item.kind] ?? "attention"} size="sm">
            {kindLabel}
          </Badge>
          {isGitHubPrMerge && (
            <Badge tone="danger" variant="solid" size="sm">
              高风险代码合并
            </Badge>
          )}
          <span className="break-words text-sm font-medium text-fg">{item.title}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Badge tone="neutral" size="sm">
            版本 v{viewVersion}
          </Badge>
          <Badge tone="attention" size="sm">
            待确认
          </Badge>
        </div>
      </div>

      {isGitHubPrMerge && (
        <Notice tone="danger">
          <span className="text-xs leading-relaxed">
            高风险提醒：批准后将直接合并该 PR 并改动仓库目标分支的提交历史，操作通常难以撤回，请务必核对下方仓库、PR 编号与合并方式。
          </span>
        </Notice>
      )}

      <p className="break-words text-xs leading-relaxed text-fg">{item.summary}</p>
      {prMergeMeta && <GitHubPrMergeSummary meta={prMergeMeta} />}

      <div className="rounded-lg border border-line/80 bg-surface px-2.5 py-2 text-xs">
        <div className="font-medium text-fg-subtle">批准后会发生什么</div>
        <div className="mt-1 break-words leading-relaxed text-fg">{item.impact}</div>
        {(item.sourceScopeKey || item.targetScopeKey) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
            <span>涉及空间：</span>
            {item.sourceScopeKey && (
              <span title={item.sourceScopeKey}>{formatFriendlyScope(item.sourceScopeKey)}</span>
            )}
            {item.sourceScopeKey && item.targetScopeKey && <span>→</span>}
            {item.targetScopeKey && (
              <span title={item.targetScopeKey}>{formatFriendlyScope(item.targetScopeKey)}</span>
            )}
          </div>
        )}
      </div>

      <Input
        value={note}
        onChange={(e) => onChangeNote(e.target.value)}
        placeholder="可选：留一句备注（仅保存在本机）"
        disabled={acting}
      />

      <div className="flex items-center justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={acting} onClick={() => resolveWith("reject")}>
          拒绝
        </Button>
        <Button variant="primary" size="sm" disabled={acting} onClick={() => resolveWith("approve")}>
          {acting ? "处理中…" : "批准执行"}
        </Button>
      </div>
    </div>
  );
}

/** Collapsible list of up to 10 recently resolved approval records. */
function ResolvedApprovalHistory({ resolved }: { resolved: readonly WorldApprovalRecord[] }) {
  return (
    <details className="rounded-xl border border-line/80 bg-surface-subtle/40 px-3 py-2">
      <summary className="cursor-pointer select-none text-xs font-medium text-fg-subtle">
        已处理记录（{resolved.length}）
      </summary>
      <div className="mt-2 space-y-2">
        {resolved.slice(0, 10).map((item) => {
          const st = APPROVAL_STATUS_META[item.status];
          return (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <span className="font-medium text-fg">{item.title}</span>
                <span className="ml-2 text-fg-muted">{item.kindLabel}</span>
                {item.viewVersion && (
                  <span className="ml-1.5 text-[11px] text-fg-muted">(v{item.viewVersion})</span>
                )}
                {item.resolutionNote && (
                  <div className="text-[11px] text-fg-muted">备注：{item.resolutionNote}</div>
                )}
              </div>
              <Badge tone={st.tone} size="sm">
                {st.label}
              </Badge>
            </div>
          );
        })}
      </div>
    </details>
  );
}

/**
 * Modal dialog displaying pending local security approvals, stale-view conflict banners,
 * post-approval result notices, and collapsible resolution history.
 */
export function WorldApprovalModal({
  open,
  approvals,
  busyId,
  conflictBanner,
  lastApprovedResult,
  onDismissApprovedResult,
  onOpenSession,
  onClearConflict,
  onRefresh,
  onClose,
  onResolve,
}: WorldApprovalModalProps) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const pending = approvals.filter((a) => a.status === "pending");
  const resolved = approvals.filter((a) => a.status !== "pending");

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setRefreshing(true);
    try {
      await onRefresh();
      onClearConflict?.();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="本机敏感操作确认"
      widthClass="sm:max-w-lg"
      footer={
        <div className="flex justify-end gap-2">
          {onRefresh && (
            <Button variant="secondary" size="sm" disabled={refreshing} onClick={() => void handleRefresh()}>
              {refreshing ? "刷新中…" : "刷新最新状态"}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        {lastApprovedResult && (
          <ApprovalResultBanner
            result={lastApprovedResult}
            onDismiss={onDismissApprovedResult}
            onOpenSession={onOpenSession}
            onCloseModal={onClose}
          />
        )}

        <Notice tone="info">
          遇到跨群转发消息、给群重新开新对话、向外发送文件或合并 GitHub PR 时，系统会先停下来请你点一下确认，不会擅自执行。
        </Notice>

        {conflictBanner && (
          <Notice tone="attention">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{conflictBanner}</span>
              {onRefresh && (
                <Button variant="primary" size="sm" disabled={refreshing} onClick={() => void handleRefresh()}>
                  {refreshing ? "刷新中…" : "刷新查看最新状态"}
                </Button>
              )}
            </div>
          </Notice>
        )}

        {pending.length === 0 ? (
          <EmptyState
            title="当前没有待确认项"
            description="当有跨群共享、重开群授权、外部文件发送或合并 GitHub PR 请求时，会在这里高亮提醒。"
          />
        ) : (
          <div className="space-y-2.5">
            {pending.map((item) => (
              <PendingApprovalCard
                key={item.id}
                item={item}
                acting={busyId === item.id}
                note={notes[item.id] ?? ""}
                onChangeNote={(next) => setNotes((prev) => ({ ...prev, [item.id]: next }))}
                onResolve={onResolve}
              />
            ))}
          </div>
        )}

        {resolved.length > 0 && <ResolvedApprovalHistory resolved={resolved} />}
      </div>
    </Modal>
  );
}
