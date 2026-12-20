/**
 * Secondary Inspector Tabs for `WorldScopeDetailCard`:
 * - Tab 2 (`sessions`): Bound sessions, context isolation / cross-group sharing, attach/create session
 * - Tab 3 (`history`): Local history switch, purge, and recent message transcript
 * - Tab 4 (`deliveries`): Delivery audit receipts
 */
import { Badge, Button, Notice, Skeleton, Switch } from "@prismshadow/penguin-ui";
import type {
  WorldDeliveryRecord,
  WorldScopeIsolationInfo,
  WorldScopeMessagesResponse,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { DELIVERY_BADGE_META, HISTORY_SOURCE_BADGE_META } from "../../api-meta";
import { formatAttachmentPill, formatIsolationBadge } from "./scope-helpers";

/** Props for `ScopeSessionsTab`. */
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

/** Card managing context isolation splitting and cross-group sharing approval requests. */
function ScopeIsolationCard({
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
  const isoBadge = formatIsolationBadge(selectedIsolation);
  const isolationDesc =
    selectedIsolation.mode === "shared"
      ? `🔗 ${isoBadge?.text.replace(/^🔗\s*/, "") ?? "共享上下文"}：共享后两边互相能看到聊过的内容。如果希望分开记忆，可以一键拆成独立对话。`
      : selectedIsolation.mode === "independent"
        ? "🔒 独立对话（不串群）：这个群拥有独立 AI 记忆，不会和其他群的内容混在一起。"
        : "这个群还没有绑定对话，先绑定对话后即可按需拆分或发起跨群共享。";

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-fg">上下文隔离与跨群共享</span>
        {isoBadge ? (
          <Badge tone={isoBadge.tone} size="sm">
            {isoBadge.text}
          </Badge>
        ) : (
          <Badge tone="neutral" size="sm">
            未绑定对话
          </Badge>
        )}
      </div>
      <div className="text-[11px] leading-relaxed text-fg-subtle">{isolationDesc}</div>

      {splitFeedback && splitFeedback.scopeKey === selectedScope.scopeKey && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-xs">
          <span className="text-fg">{splitFeedback.summary}</span>
          {splitFeedback.newSessionId && onOpenSession && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => onOpenSession(splitFeedback.newSessionId!)}
            >
              打开对话 →
            </Button>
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
            拆成独立对话
          </Button>
        )}

        {onRequestCrossGroupShare && (
          <div className="flex flex-wrap items-center gap-1.5">
            {peerScopes.length > 0 && (
              <select
                aria-label="选择要共享上下文的目标群"
                value={shareTargetKey}
                onChange={(e) => onShareTargetChange(e.target.value)}
                className="h-8 max-w-[14rem] rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                {peerScopes.map((peer) => (
                  <option key={peer.scopeKey} value={peer.scopeKey}>
                    [{peer.platformLabel}] {peer.chatLabel}
                    {peer.topicLabel ? ` / ${peer.topicLabel}` : ""}
                  </option>
                ))}
              </select>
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
          </div>
        )}
      </div>
    </div>
  );
}

/** Tab 2: displays bound host sessions, isolation controls, and attach/create session selectors. */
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
    <div className="space-y-2.5">
      {selectedScope.boundSessionIds.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg">已绑定的 AI 对话</div>
          <div className="space-y-1.5">
            {selectedScope.boundSessionIds.map((sid) => {
              const isCurrent = sid === currentSessionId;
              const label =
                sessionTitleById.get(sid) ??
                (isCurrent ? "当前正在查看的对话" : `对话 ${sid.slice(0, 12)}`);
              return (
                <div
                  key={sid}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-1.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-fg">{label}</span>
                    {isCurrent && (
                      <Badge tone="success" size="sm">
                        当前对话
                      </Badge>
                    )}
                  </div>
                  {onOpenSession && (
                    <Button variant="secondary" size="sm" onClick={() => onOpenSession(sid)}>
                      打开对话 →
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <Notice tone="info">
          这个群还没有绑定 AI 对话。你可以直接给它新建一个专属对话（互不串话），或者绑定到已有对话。
        </Notice>
      )}

      <ScopeIsolationCard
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

      <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
        <div className="text-xs font-medium text-fg">添加或切换关联对话</div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="选择要关联的对话"
            value={targetSessionId}
            onChange={(e) => onTargetSessionChange(e.target.value)}
            className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <option value={currentSessionId}>当前打开的对话</option>
            {availableSessions
              .filter((s) => s.sessionId !== currentSessionId)
              .map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title || s.sessionId}
                </option>
              ))}
          </select>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void onAttachExisting(selectedScope)}
          >
            关联已有对话
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void onCreateSessionAndBind(selectedScope)}
          >
            新建专属对话并关联
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Tab 3: local message history retention switch, purge control, and scrollable transcript. */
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
  const isDisabledLocalOnly =
    !hasMessages &&
    (effectiveSource === "none" ||
      (!selectedScope.capabilities.localHistoryEnabled && effectiveSource !== "remote"));

  return (
    <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-fg">保存本机聊天记录</span>
            <Badge tone={sourceMeta.tone} size="sm">
              {sourceMeta.label}
            </Badge>
          </div>
          <div className="text-[11px] text-fg-muted">
            默认关闭以保护隐私；开启后仅保存在你的电脑本地，方便回看，绝不上传。
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={selectedScope.capabilities.localHistoryEnabled}
            disabled={historyBusy}
            onChange={(next) => void onToggleHistory(selectedScope, next)}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={
              historyBusy ||
              (historyData?.messages.length ?? 0) === 0 ||
              (effectiveSource === "remote" && !selectedScope.capabilities.localHistoryEnabled)
            }
            onClick={() => void onPurge(selectedScope)}
          >
            清空记录
          </Button>
        </div>
      </div>

      {historyData?.notice && (
        <div className="break-words rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          {historyData.notice}
        </div>
      )}

      {historyLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : hasMessages ? (
        <div className="max-h-52 space-y-1.5 overflow-y-auto rounded-lg border border-line/60 bg-surface p-2">
          {historyData!.messages.map((m) => (
            <div key={m.id} className="rounded-md bg-surface-subtle/60 px-2 py-1.5 text-xs">
              <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                <span className="font-medium text-fg-subtle">
                  {m.direction === "outbound" ? "机器人回复" : m.senderLabel || "群成员"}
                </span>
                <span>{new Date(m.createdAtMs).toLocaleTimeString()}</span>
              </div>
              {m.body && (
                <div className="mt-0.5 whitespace-pre-wrap break-words text-fg">{m.body}</div>
              )}
              {m.attachments && m.attachments.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {m.attachments.map((att, idx) => (
                    <Badge key={`${m.id}-att-${idx}`} tone="neutral" size="sm">
                      {formatAttachmentPill(att)}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : isDisabledLocalOnly ? (
        <Notice tone="info">
          当前未保存本机聊天记录。打开上方开关后，之后收到的消息会在这里显示。
        </Notice>
      ) : (
        <div className="rounded-lg border border-dashed border-line bg-surface px-3 py-3 text-center text-xs text-fg-muted">
          {effectiveSource === "remote"
            ? "平台远端暂无最近消息。"
            : "已开启本机记录，暂未收到新消息。"}
        </div>
      )}
    </div>
  );
}

/** Tab 4: recent outbound delivery audit receipts for the selected scope. */
export function ScopeDeliveriesTab({
  deliveries,
}: {
  deliveries: readonly WorldDeliveryRecord[];
}) {
  return (
    <div className="space-y-2">
      {deliveries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line bg-surface-subtle/30 px-3 py-4 text-center text-xs text-fg-muted">
          最近还没有发出过回复。机器人回复群消息后，每一条是否送达、有没有被安全拦截都会记在这里。
        </div>
      ) : (
        <div className="space-y-1.5">
          {deliveries.slice(0, 10).map((d) => {
            const meta = DELIVERY_BADGE_META[d.state];
            return (
              <div
                key={d.id}
                className="rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <Badge tone={meta.tone} size="sm">
                    {meta.label}
                  </Badge>
                  <span className="text-[11px] text-fg-muted">
                    {new Date(d.updatedAt).toLocaleTimeString()}
                  </span>
                </div>
                <div className="mt-1 text-[11px] leading-relaxed text-fg">
                  {d.reason || meta.hint}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
