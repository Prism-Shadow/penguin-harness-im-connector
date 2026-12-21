/**
 * Section renderers for `WorldInboxDrawer`:
 * Renders first-message owner claims, interactive AI questions (pending & history),
 * and background workers (active & history) using Penguin-native `RuledSection` and `ListRow`.
 */
import {
  Button,
  Dot,
  EmptyState,
  ListRow,
  RuledSection,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldPendingOwnerClaim,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldWorkerRunRecord,
} from "../../shared/vocabulary.js";
import {
  formatPendingOwnerSender,
  formatQuestionAnsweredBy,
  formatWorkerHeadline,
  type InboxQueues,
  QUESTION_STATUS_META,
  WORKER_STATUS_META,
} from "./inbox-helpers";
import { ResolvedApprovalRows } from "./WorldApprovalModal";

/** Renders pending first-message owner claim rows with one-click confirmation. */
export function PendingOwnersSection({
  pendingOwners,
  busy,
  claimingKey,
  onClaim,
}: {
  pendingOwners: readonly WorldPendingOwnerClaim[];
  busy: boolean;
  claimingKey: string | null;
  onClaim: (claim: WorldPendingOwnerClaim) => Promise<void>;
}) {
  if (pendingOwners.length === 0) return null;
  return (
    <RuledSection
      title="首消息认主"
      count={pendingOwners.length}
      level={3}
      info="首次给机器人发消息的人，确认后将设为本机可信主人并自动开启私聊。"
    >
      <div>
        {pendingOwners.map((claim) => {
          const key = `${claim.platform}:${claim.botId}:${claim.senderId}`;
          const senderDisplay = formatPendingOwnerSender(claim);
          const isClaiming = claimingKey === key;
          return (
            <ListRow
              key={key}
              leading={<Dot tone="attention" />}
              title={`${senderDisplay} → ${claim.botLabel}`}
              description={claim.firstMessagePreview}
              meta={claim.platformLabel}
              trailing={
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || isClaiming}
                  onClick={() => void onClaim(claim)}
                >
                  {isClaiming ? "确认中…" : "确认认主"}
                </Button>
              }
            />
          );
        })}
      </div>
    </RuledSection>
  );
}

/** Renders pending AI multiple-choice questions with direct clickable option buttons. */
export function PendingQuestionsSection({
  questions,
  scopeLabelByKey,
  busy,
  answeringId,
  onAnswer,
}: {
  questions: readonly WorldQuestionRecord[];
  scopeLabelByKey: ReadonlyMap<string, string>;
  busy: boolean;
  answeringId: string | null;
  onAnswer: (question: WorldQuestionRecord, opt: WorldQuestionOption) => Promise<void>;
}) {
  if (questions.length === 0) return null;
  return (
    <RuledSection
      title="AI 提问选择题"
      count={questions.length}
      level={3}
      info="AI 发起的选择题，在电脑端或群聊中任一处点选后结果实时同步。"
    >
      <div>
        {questions.map((question) => {
          const scopeDisplay = scopeLabelByKey.get(question.scopeKey) ?? question.scopeKey;
          const isAnswering = answeringId === question.id;
          return (
            <div
              key={question.id}
              className="space-y-2 border-b border-line-muted py-2.5 last:border-b-0"
            >
              <div className="flex items-start gap-2">
                <span className="mt-1.5 shrink-0">
                  <Dot tone="attention" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="break-words text-sm font-medium text-fg">{question.question}</div>
                  <div className="mt-0.5 text-xs text-fg-muted">{scopeDisplay}</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pl-4">
                {question.options.map((opt) => (
                  <Button
                    key={opt.id}
                    variant="secondary"
                    size="sm"
                    disabled={busy || isAnswering}
                    title={opt.description}
                    onClick={() => void onAnswer(question, opt)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </RuledSection>
  );
}

/** Renders answered, expired, or cancelled AI questions in the History tab. */
export function HistoryQuestionsSection({
  questions,
  scopeLabelByKey,
}: {
  questions: readonly WorldQuestionRecord[];
  scopeLabelByKey: ReadonlyMap<string, string>;
}) {
  if (questions.length === 0) return null;
  return (
    <RuledSection title="AI 提问历史" count={questions.length} level={3}>
      <div>
        {questions.map((question) => {
          const statusMeta = QUESTION_STATUS_META[question.status] ?? QUESTION_STATUS_META.expired;
          const scopeDisplay = scopeLabelByKey.get(question.scopeKey) ?? question.scopeKey;
          const chosenOpt = question.options.find((o) => o.id === question.selectedOptionId);
          const chosenLabel =
            chosenOpt?.label || question.answerText || question.selectedOptionId || "已确认";
          const answeredBy = formatQuestionAnsweredBy(question.answeredBy);
          const descParts = [scopeDisplay];
          if (question.status === "answered") {
            descParts.push(`已选：${chosenLabel}${answeredBy ? `（${answeredBy}）` : ""}`);
          }
          return (
            <ListRow
              key={question.id}
              leading={<Dot tone={statusMeta.tone} />}
              title={question.question}
              description={descParts.join(" · ")}
              meta={statusMeta.label}
            />
          );
        })}
      </div>
    </RuledSection>
  );
}

/** Renders a single background worker row with Markdown-stripped headline and optional summary fold. */
function InboxWorkerRow({
  worker,
  scopeLabel,
  busy,
  stoppingKey,
  onStopTurn,
  onOpenSession,
}: {
  worker: WorldWorkerRunRecord;
  scopeLabel: string;
  busy: boolean;
  stoppingKey: string | null;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const statusMeta = WORKER_STATUS_META[worker.status] ?? WORKER_STATUS_META.running;
  const { headline, fullSummary } = formatWorkerHeadline(worker);
  const descParts = [scopeLabel];
  if (worker.branch) descParts.push(`分支 ${worker.branch}`);
  const stopKey = `${worker.scopeKey}:${worker.sessionId ?? ""}`;

  return (
    <div className="border-b border-line-muted last:border-b-0">
      <ListRow
        leading={<Dot tone={statusMeta.tone} pulse={worker.status === "running"} />}
        title={headline}
        description={descParts.join(" · ")}
        meta={statusMeta.label}
        className="border-b-0"
        trailing={
          <div className="flex items-center gap-2 text-xs">
            {worker.prUrl && (
              <a
                href={worker.prUrl}
                target="_blank"
                rel="noreferrer"
                className="text-fg underline-offset-2 hover:underline"
              >
                PR
              </a>
            )}
            {worker.status === "running" && (
              <TextAction
                tone="danger"
                disabled={busy || stoppingKey === stopKey}
                busy={stoppingKey === stopKey}
                onClick={() => void onStopTurn(worker.scopeKey, worker.sessionId)}
              >
                停止
              </TextAction>
            )}
            {worker.sessionId && onOpenSession && (
              <TextAction onClick={() => onOpenSession(worker.sessionId)}>打开对话</TextAction>
            )}
          </div>
        }
      />
      {fullSummary && (
        <details className="px-3 pb-2.5 text-xs text-fg-muted">
          <summary className="cursor-pointer select-none text-fg-subtle hover:text-fg">
            展开完整摘要
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-fg-subtle">
            {fullSummary}
          </p>
        </details>
      )}
    </div>
  );
}

/** Renders active or finished background worker sections with optional concurrency metadata. */
export function InboxWorkersSection({
  title,
  info,
  workers,
  scopeLabelByKey,
  concurrencyLabel,
  busy,
  stoppingKey,
  onStopTurn,
  onOpenSession,
}: {
  title: string;
  info?: string;
  workers: readonly WorldWorkerRunRecord[];
  scopeLabelByKey: ReadonlyMap<string, string>;
  concurrencyLabel?: string;
  busy: boolean;
  stoppingKey: string | null;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  if (workers.length === 0) return null;
  return (
    <RuledSection
      title={title}
      count={workers.length}
      level={3}
      info={info}
      actions={
        concurrencyLabel ? (
          <span className="text-xs tabular-nums text-fg-muted">{concurrencyLabel}</span>
        ) : undefined
      }
    >
      <div>
        {workers.map((worker) => (
          <InboxWorkerRow
            key={`${worker.sessionId}:${worker.scopeKey}`}
            worker={worker}
            scopeLabel={scopeLabelByKey.get(worker.scopeKey) ?? worker.scopeKey}
            busy={busy}
            stoppingKey={stoppingKey}
            onStopTurn={onStopTurn}
            onOpenSession={onOpenSession}
          />
        ))}
      </div>
    </RuledSection>
  );
}

/** Renders the `历史` tab (resolved approvals, answered/expired questions, finished workers). */
export function InboxHistoryTab({
  queues,
  scopeLabelByKey,
  busy,
  stoppingTurnKey,
  onStopTurn,
  onOpenSession,
}: {
  queues: InboxQueues;
  scopeLabelByKey: ReadonlyMap<string, string>;
  busy: boolean;
  stoppingTurnKey: string | null;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <div className="space-y-5">
      {queues.resolvedApprovals.length > 0 && (
        <RuledSection title="已处理审批" count={queues.resolvedApprovals.length} level={3}>
          <ResolvedApprovalRows resolved={queues.resolvedApprovals} limit={20} />
        </RuledSection>
      )}

      <HistoryQuestionsSection
        questions={queues.historyQuestions}
        scopeLabelByKey={scopeLabelByKey}
      />

      <InboxWorkersSection
        title="历史后台 Worker"
        workers={queues.historyWorkers}
        scopeLabelByKey={scopeLabelByKey}
        busy={busy}
        stoppingKey={stoppingTurnKey}
        onStopTurn={onStopTurn}
        onOpenSession={onOpenSession}
      />

      {queues.historyCount === 0 && <EmptyState title="暂无历史记录" />}
    </div>
  );
}
