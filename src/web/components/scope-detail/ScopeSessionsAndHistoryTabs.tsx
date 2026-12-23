/**
 * Secondary Inspector Views rendered inside right-side Drawers:
 * - `ScopeSessionsTab`: Bound sessions, split/share isolation controls, attach/create session
 * - `ScopeHistoryTab`: Local history retention toggle, purge, and transcript rows
 * - `ScopeDeliveriesTab`: Recent outbound delivery audit rows
 */
import {
  Button,
  Dot,
  ListRow,
  Notice,
  RuledSection,
  Select,
  SettingsGroup,
  Skeleton,
  TextAction,
  ToggleRow,
} from "@prismshadow/penguin-ui";
import type {
  WorldDeliveryRecord,
  WorldScopeIsolationInfo,
  WorldScopeMessagesResponse,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { DELIVERY_BADGE_META, HISTORY_SOURCE_BADGE_META } from "../../api-meta";
import { formatAttachmentPill } from "./scope-helpers";

export interface ScopeSessionsTabProps {
  selectedScope: WorldScopeNode;
  selectedIsolation: WorldScopeIsolationInfo;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  sessionTitleById: ReadonlyMap<string, string>;
  peerScopes: readonly WorldScopeNode[];
  targetSessionId: string;
  onTargetSessionChange: (sid: string) => void;
  shareTargetKey: string;
  onShareTargetChange: (key: string) => void;
  splitFeedback: { scopeKey: string; newSessionId?: string; summary: string } | null;
  busy: boolean;
  onSplitSelected: (scope: WorldScopeNode) => Promise<void>;
  onRequestCrossGroupShare?: (scope: WorldScopeNode, targetScopeKey?: string) => Promise<void>;
  onAttachExisting: (scope: WorldScopeNode) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

function ScopeIsolationSection({
  selectedScope,
  selectedIsolation,
  peerScopes,
  shareTargetKey,
  onShareTargetChange,
  splitFeedback,
  busy,
  onSplitSelected,
  onRequestCrossGroupShare,
  onOpenSession,
}: Pick<
  ScopeSessionsTabProps,
  | "selectedScope"
  | "selectedIsolation"
  | "peerScopes"
  | "shareTargetKey"
  | "onShareTargetChange"
  | "splitFeedback"
  | "busy"
  | "onSplitSelected"
  | "onRequestCrossGroupShare"
  | "onOpenSession"
>) {
  const isolationSummary =
    selectedIsolation.mode === "shared"
      ? `与 ${selectedIsolation.sharedWith.length || 1} 个群共享上下文`
      : selectedIsolation.mode === "independent"
        ? "独立对话"
        : "未绑定";

  return (
    <RuledSection
      title="隔离与跨群共享"
      level={3}
      info="独立对话互不串话；跨群共享需经本机审批后多个空间共用同一份 AI 上下文。"
      actions={<span className="text-xs text-fg-muted">{isolationSummary}</span>}
    >
      <div className="space-y-3">
        {splitFeedback && splitFeedback.scopeKey === selectedScope.scopeKey && (
          <div className="flex items-center justify-between gap-2 border-b border-line-muted pb-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-fg">
              <Dot tone="success" />
              <span className="truncate">{splitFeedback.summary}</span>
            </span>
            {splitFeedback.newSessionId && onOpenSession && (
              <TextAction onClick={() => onOpenSession(splitFeedback.newSessionId!)}>
                打开对话
              </TextAction>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {selectedScope.boundSessionIds.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void onSplitSelected(selectedScope)}
            >
              拆回独立对话
            </Button>
          )}

          {onRequestCrossGroupShare && (
            <>
              {peerScopes.length > 0 && (
                <div className="min-w-[11rem] flex-1">
                  <Select
                    aria-label="选择要共享上下文的目标空间"
                    size="sm"
                    value={shareTargetKey}
                    onChange={(e) => onShareTargetChange(e.target.value)}
                  >
                    {peerScopes.map((peer) => (
                      <option key={peer.scopeKey} value={peer.scopeKey}>
                        [{peer.platformLabel}] {peer.chatLabel}
                        {peer.topicLabel ? ` / ${peer.topicLabel}` : ""}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void onRequestCrossGroupShare(selectedScope, shareTargetKey || undefined)
                }
              >
                发起跨群共享审批
              </Button>
            </>
          )}
        </div>
      </div>
    </RuledSection>
  );
}

export function ScopeSessionsTab(props: ScopeSessionsTabProps) {
  const {
    selectedScope,
    currentSessionId,
    availableSessions,
    sessionTitleById,
    targetSessionId,
    onTargetSessionChange,
    busy,
    onAttachExisting,
    onCreateSessionAndBind,
    onOpenSession,
  } = props;

  return (
    <div className="space-y-6">
      <RuledSection title="已关联对话" count={selectedScope.boundSessionIds.length} level={3}>
        {selectedScope.boundSessionIds.length === 0 ? (
          <div className="py-2 text-xs text-fg-muted">暂未关联对话</div>
        ) : (
          <div className="divide-y divide-line-muted">
            {selectedScope.boundSessionIds.map((sid) => {
              const isCurrent = sid === currentSessionId;
              const label =
                sessionTitleById.get(sid) ?? (isCurrent ? "当前对话" : `对话 ${sid.slice(0, 12)}`);
              return (
                <ListRow
                  key={sid}
                  leading={<Dot tone={isCurrent ? "success" : "neutral"} />}
                  title={label}
                  meta={isCurrent ? "当前" : undefined}
                  trailing={
                    onOpenSession ? (
                      <TextAction onClick={() => onOpenSession(sid)}>打开</TextAction>
                    ) : undefined
                  }
                />
              );
            })}
          </div>
        )}
      </RuledSection>

      <ScopeIsolationSection
        selectedScope={selectedScope}
        selectedIsolation={props.selectedIsolation}
        peerScopes={props.peerScopes}
        shareTargetKey={props.shareTargetKey}
        onShareTargetChange={props.onShareTargetChange}
        splitFeedback={props.splitFeedback}
        busy={busy}
        onSplitSelected={props.onSplitSelected}
        onRequestCrossGroupShare={props.onRequestCrossGroupShare}
        onOpenSession={onOpenSession}
      />

      <RuledSection title="切换或新建关联对话" level={3}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[11rem] flex-1">
            <Select
              aria-label="选择要关联的对话"
              size="sm"
              value={targetSessionId}
              onChange={(e) => onTargetSessionChange(e.target.value)}
            >
              <option value={currentSessionId}>当前打开的对话</option>
              {availableSessions
                .filter((s) => s.sessionId !== currentSessionId)
                .map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {s.title || s.sessionId}
                  </option>
                ))}
            </Select>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void onAttachExisting(selectedScope)}
          >
            关联已有
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void onCreateSessionAndBind(selectedScope)}
          >
            新建专属对话
          </Button>
        </div>
      </RuledSection>
    </div>
  );
}

export function ScopeHistoryTab({
  selectedScope,
  historyData,
  historyLoading,
  historyBusy,
  onToggleHistory,
  onPurge,
}: {
  selectedScope: WorldScopeNode;
  historyData: WorldScopeMessagesResponse | null;
  historyLoading: boolean;
  historyBusy: boolean;
  onToggleHistory: (scope: WorldScopeNode, retain: boolean) => Promise<void>;
  onPurge: (scope: WorldScopeNode) => Promise<void>;
}) {
  const effectiveSource =
    historyData?.source ??
    (selectedScope.capabilities.localHistoryEnabled ? "local_db" : "none");
  const sourceMeta = HISTORY_SOURCE_BADGE_META[effectiveSource];
  const hasMessages = Boolean(historyData && historyData.messages.length > 0);
  const canPurge =
    !historyBusy &&
    hasMessages &&
    !(effectiveSource === "remote" && !selectedScope.capabilities.localHistoryEnabled);

  return (
    <RuledSection
      title="聊天记录"
      count={historyData?.messages.length}
      level={3}
      info="支持按需拉取平台远端历史或保存本机局部记录；关闭本机记录时不落盘。"
      actions={
        <div className="flex items-center gap-2 text-xs">
          <span className="text-fg-muted">{sourceMeta.label}</span>
          {canPurge && (
            <TextAction tone="danger" onClick={() => void onPurge(selectedScope)}>
              清空
            </TextAction>
          )}
        </div>
      }
    >
      <div className="space-y-3">
        <SettingsGroup>
          <ToggleRow
            label="保存本机记录"
            info="仅保存在本机数据库，绝不上传。"
            checked={selectedScope.capabilities.localHistoryEnabled}
            disabled={historyBusy}
            onChange={(next) => void onToggleHistory(selectedScope, next)}
          />
        </SettingsGroup>

        {historyData?.notice && (
          <Notice tone={historyData.remoteErrorCode ? "attention" : "info"}>
            {historyData.notice}
          </Notice>
        )}

        {historyLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : hasMessages ? (
          <div className="divide-y divide-line-muted border-t border-line-muted">
            {historyData!.messages.map((m) => (
              <div key={m.id} className="py-2 text-xs">
                <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                  <span className="font-medium text-fg-subtle">
                    {m.direction === "outbound" ? "机器人" : m.senderLabel || "成员"}
                  </span>
                  <span className="tabular-nums">
                    {new Date(m.createdAtMs).toLocaleTimeString()}
                  </span>
                </div>
                {m.body && (
                  <div className="mt-0.5 whitespace-pre-wrap break-words text-fg">{m.body}</div>
                )}
                {m.attachments && m.attachments.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-fg-muted">
                    {m.attachments.map((att, idx) => (
                      <span key={`${m.id}-att-${idx}`}>{formatAttachmentPill(att)}</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="py-4 text-center text-xs text-fg-muted">
            {effectiveSource === "none" ? "未开启本机记录" : "暂无最近消息"}
          </div>
        )}
      </div>
    </RuledSection>
  );
}

export function ScopeDeliveriesTab({
  deliveries,
}: {
  deliveries: readonly WorldDeliveryRecord[];
}) {
  return (
    <RuledSection
      title="投递状态"
      count={deliveries.length}
      level={3}
      info="记录最近发出的消息是否送达、延迟或因目标变更被安全拦截。"
    >
      {deliveries.length === 0 ? (
        <div className="py-4 text-center text-xs text-fg-muted">暂无投递记录</div>
      ) : (
        <div className="divide-y divide-line-muted">
          {deliveries.slice(0, 12).map((d) => {
            const meta = DELIVERY_BADGE_META[d.state];
            return (
              <ListRow
                key={d.id}
                leading={<Dot tone={meta.tone} />}
                title={meta.label}
                description={d.reason || meta.hint}
                meta={new Date(d.updatedAt).toLocaleTimeString()}
              />
            );
          })}
        </div>
      )}
    </RuledSection>
  );
}
