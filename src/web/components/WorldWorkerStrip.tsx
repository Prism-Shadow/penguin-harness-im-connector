/**
 * Background Worker Status Strip ("后台 Worker"):
 * Renders active and recent background worker runs as ruled rows.
 */
import { Dot, ListRow, RuledSection, TextAction } from "@prismshadow/penguin-ui";
import type { WorldWorkerRunRecord, WorldWorkerRunStatus } from "../../shared/vocabulary.js";

const WORKER_STATUS_META: Readonly<
  Record<WorldWorkerRunStatus, { label: string; tone: "info" | "success" | "attention" | "danger" }>
> = {
  running: { label: "运行中", tone: "info" },
  completed: { label: "已完成", tone: "success" },
  awaiting_human: { label: "待确认", tone: "attention" },
  failed: { label: "失败", tone: "danger" },
};

export interface WorldWorkerStripProps {
  workers: readonly WorldWorkerRunRecord[];
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  queuedDispatchCount?: number;
  busy: boolean;
  stoppingKey: string | null;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

export function WorldWorkerStrip({
  workers,
  activeWorkerCount,
  maxConcurrentWorkers = 3,
  queuedDispatchCount = 0,
  busy,
  stoppingKey,
  onStopTurn,
  onOpenSession,
}: WorldWorkerStripProps) {
  const activeWorkers = workers.filter((w) => w.status === "running" || w.status === "awaiting_human");
  const recentFinished = workers.filter((w) => w.status !== "running" && w.status !== "awaiting_human");
  const runningCount = workers.filter((w) => w.status === "running").length;
  const resolvedActive = activeWorkerCount ?? runningCount;

  if (workers.length === 0 && resolvedActive <= 0 && queuedDispatchCount <= 0) {
    return null;
  }

  const renderWorkerRow = (worker: WorldWorkerRunRecord) => {
    const statusMeta = WORKER_STATUS_META[worker.status] ?? WORKER_STATUS_META.running;
    const title = worker.summary || worker.promptPreview || worker.scopeKey;
    const descParts = [worker.scopeKey];
    if (worker.branch) descParts.push(`分支 ${worker.branch}`);
    const stopKey = `${worker.scopeKey}:${worker.sessionId ?? ""}`;
    return (
      <ListRow
        key={`${worker.sessionId}:${worker.scopeKey}`}
        leading={<Dot tone={statusMeta.tone} pulse={worker.status === "running"} />}
        title={title}
        description={descParts.join(" · ")}
        meta={statusMeta.label}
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
              <TextAction onClick={() => onOpenSession(worker.sessionId)}>
                打开对话
              </TextAction>
            )}
          </div>
        }
      />
    );
  };

  if (activeWorkers.length === 0 && queuedDispatchCount <= 0) {
    return (
      <details className="text-xs text-fg-muted">
        <summary className="cursor-pointer select-none py-1 text-fg-subtle hover:text-fg">
          历史后台 Worker（{recentFinished.length} · 并发 {resolvedActive}/{maxConcurrentWorkers}）
        </summary>
        <div className="divide-y divide-line-muted border-t border-line-muted">
          {recentFinished.map(renderWorkerRow)}
        </div>
      </details>
    );
  }

  return (
    <RuledSection
      title="后台 Worker"
      count={activeWorkers.length}
      level={3}
      info="由 Router 派生出的独立后台任务会话，并发数受全局上限控制。"
      actions={
        <span className="text-xs tabular-nums text-fg-muted">
          并发 {resolvedActive}/{maxConcurrentWorkers}
          {queuedDispatchCount > 0 ? ` · 排队 ${queuedDispatchCount}` : ""}
        </span>
      }
    >
      {activeWorkers.length > 0 && (
        <div className="divide-y divide-line-muted">{activeWorkers.map(renderWorkerRow)}</div>
      )}
      {recentFinished.length > 0 && (
        <details className="mt-1 border-t border-line-muted pt-1.5 text-xs text-fg-muted">
          <summary className="cursor-pointer select-none text-fg-subtle hover:text-fg">
            已完成（{recentFinished.length}）
          </summary>
          <div className="divide-y divide-line-muted">{recentFinished.map(renderWorkerRow)}</div>
        </details>
      )}
    </RuledSection>
  );
}
