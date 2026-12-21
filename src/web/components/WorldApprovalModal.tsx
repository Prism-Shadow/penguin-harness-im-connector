/**
 * Local visual approval modal and shared Penguin-native approval blocks:
 * cross-group sharing, group reopen authorization, external file send approval,
 * and high-risk GitHub PR merge confirmation.
 */
import { useState } from "react";
import {
  Button,
  Dot,
  EmptyState,
  Input,
  KeyValue,
  KeyValueRow,
  ListRow,
  Modal,
  Notice,
  RuledSection,
  TextAction,
} from "@prismshadow/penguin-ui";
import type { WorldApprovalRecord } from "../../shared/vocabulary.js";
import type { ApprovedResultNotice } from "./ApprovalResultBanner";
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

/** Renders post-approval execution results cleanly with Penguin `Notice` and `KeyValue`. */
export function ApprovalOutcomeNotice({
  result,
  onDismiss,
  onOpenSession,
  onCloseContainer,
}: {
  result: ApprovedResultNotice;
  onDismiss?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onCloseContainer: () => void;
}) {
  const isFailure = result.applied === false;
  return (
    <Notice tone={isFailure ? "danger" : "success"}>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-fg">
            {isFailure ? "已批准，但执行失败" : "操作已批准生效"} · {result.title}
          </span>
          <span className="flex items-center gap-2">
            {result.newSessionId && onOpenSession && (
              <TextAction
                onClick={() => {
                  onOpenSession(result.newSessionId!);
                  onDismiss?.();
                  onCloseContainer();
                }}
              >
                打开新会话
              </TextAction>
            )}
            {onDismiss && <TextAction onClick={onDismiss}>关闭</TextAction>}
          </span>
        </div>

        <KeyValue size="xs">
          <KeyValueRow label="结果">{result.summary}</KeyValueRow>
          {result.mergedSha && (
            <KeyValueRow label="合并 SHA" mono>
              {result.mergedSha}
            </KeyValueRow>
          )}
          {result.permissionHint && (
            <KeyValueRow label="权限提示">{result.permissionHint}</KeyValueRow>
          )}
        </KeyValue>

        {result.deliveryResults && result.deliveryResults.length > 0 && (
          <div className="space-y-1 border-t border-line-muted pt-1.5 text-xs">
            {result.deliveryResults.map((entry) => (
              <div key={entry.scopeKey} className="flex flex-wrap items-center gap-1.5">
                <Dot tone={entry.delivered ? "success" : "attention"} size="xs" />
                <span className="font-medium text-fg">{entry.chatLabel}</span>
                <span className="text-fg-muted">
                  {entry.delivered ? "已通知进群" : entry.reason || "未发进群通知"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Notice>
  );
}

/** Renders GitHub PR merge details as structured `KeyValueRow` entries. */
function GitHubPrMergeKeyValues({ meta }: { meta: GitHubPrMergeMeta }) {
  return (
    <>
      {meta.repo && (
        <KeyValueRow label="目标仓库" mono>
          {meta.repo}
        </KeyValueRow>
      )}
      {meta.prNumber && (
        <KeyValueRow label="PR 编号" mono>
          #{meta.prNumber}
        </KeyValueRow>
      )}
      <KeyValueRow label="合并方式">{meta.mergeMethodLabel}</KeyValueRow>
      {meta.requestedBy && <KeyValueRow label="发起人">{meta.requestedBy}</KeyValueRow>}
      {meta.commitTitle && <KeyValueRow label="提交标题">{meta.commitTitle}</KeyValueRow>}
    </>
  );
}

/** Renders a single pending approval row with `KeyValue` details, note input, and approve/reject actions. */
export function PendingApprovalItem({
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
  const scopeFlow = [
    item.sourceScopeKey ? formatFriendlyScope(item.sourceScopeKey) : "",
    item.targetScopeKey ? formatFriendlyScope(item.targetScopeKey) : "",
  ]
    .filter(Boolean)
    .join(" → ");

  const resolveWith = (decision: "approve" | "reject") =>
    void onResolve(item.id, decision, {
      note: note.trim() || undefined,
      viewVersion,
      interactionId: makeApprovalInteractionId(item.id, decision, viewVersion),
    });

  return (
    <div className="space-y-2.5 border-b border-line-muted py-3 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Dot tone={APPROVAL_KIND_TONE[item.kind] ?? "attention"} />
          <span className="break-words text-sm font-medium text-fg">{item.title}</span>
        </div>
        <span className="shrink-0 text-xs tabular-nums text-fg-muted">
          {kindLabel} · v{viewVersion}
        </span>
      </div>

      {isGitHubPrMerge && (
        <Notice tone="danger">
          批准后将直接合并该 PR 并修改仓库目标分支提交历史，请先核对仓库、PR 编号与合并方式。
        </Notice>
      )}

      <KeyValue size="xs">
        <KeyValueRow label="概要">{item.summary}</KeyValueRow>
        {prMergeMeta && <GitHubPrMergeKeyValues meta={prMergeMeta} />}
        <KeyValueRow label="批准影响">{item.impact}</KeyValueRow>
        {scopeFlow && <KeyValueRow label="涉及空间">{scopeFlow}</KeyValueRow>}
      </KeyValue>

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

/** Renders resolved approval history entries as borderless Penguin `ListRow`s. */
export function ResolvedApprovalRows({
  resolved,
  limit = 15,
}: {
  resolved: readonly WorldApprovalRecord[];
  limit?: number;
}) {
  return (
    <div>
      {resolved.slice(0, limit).map((item) => {
        const status = APPROVAL_STATUS_META[item.status] ?? APPROVAL_STATUS_META.rejected;
        const kindLabel = item.kindLabel || APPROVAL_KIND_LABEL[item.kind];
        const desc = [
          kindLabel,
          item.viewVersion ? `v${item.viewVersion}` : "",
          item.resolutionNote ? `备注：${item.resolutionNote}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <ListRow
            key={item.id}
            leading={<Dot tone={status.tone} />}
            title={item.title}
            description={desc}
            meta={status.label}
          />
        );
      })}
    </div>
  );
}

/**
 * Modal dialog displaying pending local security approvals, stale-view conflict banners,
 * post-approval result notices, and resolution history.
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
      <div className="space-y-4">
        {lastApprovedResult && (
          <ApprovalOutcomeNotice
            result={lastApprovedResult}
            onDismiss={onDismissApprovedResult}
            onOpenSession={onOpenSession}
            onCloseContainer={onClose}
          />
        )}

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

        <RuledSection
          title="待确认项"
          count={pending.length}
          level={3}
          info="跨群共享、重开群对话、外部文件发送或合并 GitHub PR 前会先停在此处等待本机确认。"
        >
          {pending.length === 0 ? (
            <EmptyState title="当前没有待确认项" />
          ) : (
            <div>
              {pending.map((item) => (
                <PendingApprovalItem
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
        </RuledSection>

        {resolved.length > 0 && (
          <RuledSection title="已处理记录" count={resolved.length} level={3}>
            <ResolvedApprovalRows resolved={resolved} limit={10} />
          </RuledSection>
        )}
      </div>
    </Modal>
  );
}
