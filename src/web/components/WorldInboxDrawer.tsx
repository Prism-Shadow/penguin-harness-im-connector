/**
 * Unified Human-in-the-Loop Inbox Drawer ("待处理中心"):
 * Consolidates all 4 queues (local approvals, first-message owner claims, interactive AI questions,
 * and background workers) into two Penguin `Tabs` (`待处理` and `历史`) with zero red-box or badge clutter.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Drawer,
  EmptyState,
  Notice,
  RuledSection,
  Switch,
  Tabs,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldQuestionOption,
  WorldQuestionRecord,
} from "../../shared/vocabulary.js";
import {
  answerWorldQuestion,
  claimWorldFirstOwner,
  getWorldGlobalSettings,
  patchWorldGlobalSettings,
  type ClaimWorldFirstOwnerResponse,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import {
  buildInboxScopeLabelMap,
  formatPendingOwnerSender,
  partitionInboxItems,
} from "./inbox-helpers";
import {
  ApprovalOutcomeNotice,
  PendingApprovalItem,
  type ApprovalResolveMeta,
  type ApprovedResultNotice,
} from "./WorldApprovalModal";
import {
  InboxHistoryTab,
  InboxWorkersSection,
  PendingOwnersSection,
  PendingQuestionsSection,
} from "./WorldInboxSections";

type InboxTabKey = "pending" | "history";

const INBOX_TABS: ReadonlyArray<{ key: InboxTabKey; label: string }> = [
  { key: "pending", label: "待处理" },
  { key: "history", label: "历史" },
];

/** Props for `WorldInboxDrawer`. */
export interface WorldInboxDrawerProps {
  open: boolean;
  overview: WorldOverviewResponse | null;
  busy: boolean;
  resolvingApprovalId: string | null;
  approvalConflict?: string | null;
  lastApprovedResult?: ApprovedResultNotice | null;
  stoppingTurnKey: string | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onResolveApproval: (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => Promise<void>;
  onClearApprovalConflict?: () => void;
  onDismissApprovedResult?: () => void;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

/** Local async action handlers for owner claims, question answers, and manual drawer refresh. */
function useInboxActions({
  onRefresh,
  onClearApprovalConflict,
  onClaimFirstOwner,
}: Pick<
  WorldInboxDrawerProps,
  "onRefresh" | "onClearApprovalConflict" | "onClaimFirstOwner"
>) {
  const [refreshing, setRefreshing] = useState(false);
  const [claimingKey, setClaimingKey] = useState<string | null>(null);
  const [claimSuccess, setClaimSuccess] = useState<{ summary: string; sessionId?: string } | null>(
    null,
  );
  const [answeringId, setAnsweringId] = useState<string | null>(null);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
      onClearApprovalConflict?.();
    } finally {
      setRefreshing(false);
    }
  };

  const handleClaimOwner = async (claim: WorldPendingOwnerClaim) => {
    const key = `${claim.platform}:${claim.botId}:${claim.senderId}`;
    setClaimingKey(key);
    const senderDisplay = formatPendingOwnerSender(claim);
    try {
      const res = onClaimFirstOwner
        ? await onClaimFirstOwner(claim)
        : await claimWorldFirstOwner({
            platform: claim.platform,
            botId: claim.botId,
            senderId: claim.senderId,
            ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
            bindPrivateChat: true,
          });
      const summary =
        res?.summary || res?.message || `已确认 ${senderDisplay} 为 ${claim.botLabel} 的可信主人`;
      setClaimSuccess({ summary, ...(res?.sessionId ? { sessionId: res.sessionId } : {}) });
      if (!onClaimFirstOwner) {
        toastSuccess(summary);
        await onRefresh();
      }
    } catch (err) {
      if (!onClaimFirstOwner) {
        toastError(friendlyWorldError(err, "确认认主失败，请稍后重试。"));
      }
    } finally {
      setClaimingKey(null);
    }
  };

  const handleAnswerQuestion = async (
    question: WorldQuestionRecord,
    opt: WorldQuestionOption,
  ) => {
    setAnsweringId(question.id);
    try {
      const res = await answerWorldQuestion(question.id, opt.id);
      toastSuccess(res.duplicate ? "该提问已回答" : res.summary || `已选择：${opt.label}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "提交回答失败，请稍后重试。"));
    } finally {
      setAnsweringId(null);
    }
  };

  return {
    refreshing,
    claimingKey,
    claimSuccess,
    setClaimSuccess,
    answeringId,
    handleRefresh,
    handleClaimOwner,
    handleAnswerQuestion,
  };
}

/** Renders the actionable `待处理` tab (approvals, owner claims, pending questions, active workers). */
function InboxPendingTab({
  queues,
  scopeLabelByKey,
  concurrencyLabel,
  busy,
  resolvingApprovalId,
  approvalConflict,
  lastApprovedResult,
  stoppingTurnKey,
  notes,
  onChangeNote,
  actions,
  onClose,
  onResolveApproval,
  onDismissApprovedResult,
  onStopTurn,
  onOpenSession,
}: {
  queues: ReturnType<typeof partitionInboxItems>;
  scopeLabelByKey: ReadonlyMap<string, string>;
  concurrencyLabel: string;
  busy: boolean;
  resolvingApprovalId: string | null;
  approvalConflict?: string | null;
  lastApprovedResult?: ApprovedResultNotice | null;
  stoppingTurnKey: string | null;
  notes: Record<string, string>;
  onChangeNote: (id: string, next: string) => void;
  actions: ReturnType<typeof useInboxActions>;
  onClose: () => void;
  onResolveApproval: WorldInboxDrawerProps["onResolveApproval"];
  onDismissApprovedResult?: () => void;
  onStopTurn: WorldInboxDrawerProps["onStopTurn"];
  onOpenSession?: (sessionId: string) => void;
}) {
  const hasPendingContent =
    queues.pendingCount > 0 ||
    Boolean(approvalConflict) ||
    Boolean(lastApprovedResult) ||
    Boolean(actions.claimSuccess);

  return (
    <div className="space-y-5">
      {lastApprovedResult && (
        <ApprovalOutcomeNotice
          result={lastApprovedResult}
          onDismiss={onDismissApprovedResult}
          onOpenSession={onOpenSession}
          onCloseContainer={onClose}
        />
      )}

      {approvalConflict && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{approvalConflict}</span>
            <Button
              variant="primary"
              size="sm"
              disabled={actions.refreshing}
              onClick={() => void actions.handleRefresh()}
            >
              {actions.refreshing ? "刷新中…" : "刷新最新状态"}
            </Button>
          </div>
        </Notice>
      )}

      {actions.claimSuccess && (
        <Notice tone="success">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{actions.claimSuccess.summary}</span>
            <span className="flex items-center gap-2">
              {actions.claimSuccess.sessionId && onOpenSession && (
                <TextAction
                  onClick={() => {
                    onOpenSession(actions.claimSuccess!.sessionId!);
                    onClose();
                  }}
                >
                  打开私聊
                </TextAction>
              )}
              <TextAction onClick={() => actions.setClaimSuccess(null)}>关闭</TextAction>
            </span>
          </div>
        </Notice>
      )}

      {queues.pendingApprovals.length > 0 && (
        <RuledSection
          title="本机敏感审批"
          count={queues.pendingApprovals.length}
          level={3}
          info="跨群共享、重开群对话、外部文件发送或合并 GitHub PR 前会先停在此处等待本机确认。"
        >
          <div>
            {queues.pendingApprovals.map((item) => (
              <PendingApprovalItem
                key={item.id}
                item={item}
                acting={resolvingApprovalId === item.id}
                note={notes[item.id] ?? ""}
                onChangeNote={(next) => onChangeNote(item.id, next)}
                onResolve={onResolveApproval}
              />
            ))}
          </div>
        </RuledSection>
      )}

      <PendingOwnersSection
        pendingOwners={queues.pendingOwners}
        busy={busy}
        claimingKey={actions.claimingKey}
        onClaim={actions.handleClaimOwner}
      />

      <PendingQuestionsSection
        questions={queues.pendingQuestions}
        scopeLabelByKey={scopeLabelByKey}
        busy={busy}
        answeringId={actions.answeringId}
        onAnswer={actions.handleAnswerQuestion}
      />

      <InboxWorkersSection
        title="后台 Worker"
        info="由 Router 派生出的独立后台任务会话，并发数受全局上限控制。"
        workers={queues.activeWorkers}
        scopeLabelByKey={scopeLabelByKey}
        concurrencyLabel={concurrencyLabel}
        busy={busy}
        stoppingKey={stoppingTurnKey}
        onStopTurn={onStopTurn}
        onOpenSession={onOpenSession}
      />

      {!hasPendingContent && <EmptyState title="当前没有待处理事项" />}
    </div>
  );
}

/**
 * Unified right-side Penguin `Drawer` surfacing all pending approvals, first-message owner claims,
 * interactive AI questions, and background workers under `待处理` and `历史` tabs.
 */
export function WorldInboxDrawer({
  open,
  overview,
  busy,
  resolvingApprovalId,
  approvalConflict,
  lastApprovedResult,
  stoppingTurnKey,
  onClose,
  onRefresh,
  onResolveApproval,
  onClearApprovalConflict,
  onDismissApprovedResult,
  onClaimFirstOwner,
  onStopTurn,
  onOpenSession,
}: WorldInboxDrawerProps) {
  const [activeTab, setActiveTab] = useState<InboxTabKey>("pending");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [trustedAutoApprove, setTrustedAutoApprove] = useState(false);
  const [savingAutoApprove, setSavingAutoApprove] = useState(false);
  const actions = useInboxActions({ onRefresh, onClearApprovalConflict, onClaimFirstOwner });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void getWorldGlobalSettings()
      .then((res) => {
        if (!cancelled && typeof res?.settings?.trustedAutoApprove === "boolean") {
          setTrustedAutoApprove(res.settings.trustedAutoApprove);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleToggleAutoApprove = async (next: boolean) => {
    setSavingAutoApprove(true);
    try {
      const res = await patchWorldGlobalSettings({ trustedAutoApprove: next });
      setTrustedAutoApprove(res?.settings?.trustedAutoApprove ?? next);
      toastSuccess(next ? "已开启可信管理员自动过审批" : "已关闭自动过审批，恢复手动确认");
    } catch (err) {
      toastError(friendlyWorldError(err, "更新自动过审批设置失败，请稍后重试。"));
    } finally {
      setSavingAutoApprove(false);
    }
  };

  const queues = useMemo(() => partitionInboxItems(overview), [overview]);
  const scopeLabelByKey = useMemo(() => buildInboxScopeLabelMap(overview), [overview]);
  const runtime = overview?.runtime;
  const activeWorkerCount = runtime?.activeWorkerCount ?? queues.activeWorkers.length;
  const maxConcurrentWorkers = runtime?.maxConcurrentWorkers ?? 3;
  const queuedDispatchCount = runtime?.queuedDispatchCount ?? 0;
  const concurrencyLabel = `并发 ${activeWorkerCount}/${maxConcurrentWorkers}${
    queuedDispatchCount > 0 ? ` · 排队 ${queuedDispatchCount}` : ""
  }`;

  return (
    <Drawer open={open} side="right" title="待处理中心" widthClass="max-w-xl" onClose={onClose}>
      <div className="flex flex-col gap-4 p-4">
        <div className="flex items-end justify-between gap-2 border-b border-line">
          <div className="-mb-px">
            <Tabs<InboxTabKey> items={INBOX_TABS} active={activeTab} onChange={setActiveTab} />
          </div>
          <div className="pb-1.5">
            <TextAction busy={actions.refreshing} onClick={() => void actions.handleRefresh()}>
              刷新
            </TextAction>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg bg-surface-muted px-3 py-2 text-xs">
          <div className="min-w-0">
            <div className="font-medium text-ink">可信管理员自动过审批</div>
            <div className="text-ink-muted">
              {trustedAutoApprove
                ? "已开启 · 可信管理员在 IM 发起的插件改写与敏感操作自动通过并留存历史"
                : "关闭 · 外部 IM 发起的插件改写与敏感操作需在此手动点通过"}
            </div>
          </div>
          <Switch
            aria-label="待处理中心可信管理员自动过审批"
            checked={trustedAutoApprove}
            disabled={savingAutoApprove}
            onChange={(next) => void handleToggleAutoApprove(next)}
          />
        </div>

        {activeTab === "pending" ? (
          <InboxPendingTab
            queues={queues}
            scopeLabelByKey={scopeLabelByKey}
            concurrencyLabel={concurrencyLabel}
            busy={busy}
            resolvingApprovalId={resolvingApprovalId}
            approvalConflict={approvalConflict}
            lastApprovedResult={lastApprovedResult}
            stoppingTurnKey={stoppingTurnKey}
            notes={notes}
            onChangeNote={(id, next) => setNotes((prev) => ({ ...prev, [id]: next }))}
            actions={actions}
            onClose={onClose}
            onResolveApproval={onResolveApproval}
            onDismissApprovedResult={onDismissApprovedResult}
            onStopTurn={onStopTurn}
            onOpenSession={onOpenSession}
          />
        ) : (
          <InboxHistoryTab
            queues={queues}
            scopeLabelByKey={scopeLabelByKey}
            busy={busy}
            stoppingTurnKey={stoppingTurnKey}
            onStopTurn={onStopTurn}
            onOpenSession={onOpenSession}
          />
        )}
      </div>
    </Drawer>
  );
}
