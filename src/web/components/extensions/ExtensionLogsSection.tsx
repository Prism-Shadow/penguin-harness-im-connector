/**
 * Quiet persistent runtime invocation logs & AI stats section mounted inside `ExtensionKvTab`:
 * Calls `GET /api/world/extensions/:name/logs?limit=50` and renders aggregate stats + per-row logs.
 */
import { useCallback, useEffect, useState } from "react";
import { CollapsibleSection, Dot, EmptyState, ListRow, Notice, TextAction } from "@prismshadow/penguin-ui";
import type { WorldExtensionRuntimeLogEntry, WorldExtensionRuntimeLogStats } from "../../../shared/vocabulary.js";
import { fetchWorldExtensionLogs } from "../../api-extensions";
import { EXTENSION_HOOK_LABELS, extractExactExtensionError, formatExtensionTimestamp } from "./extension-helpers";

export interface ExtensionLogsSectionProps {
  extensionName: string;
  initialLogs?: readonly WorldExtensionRuntimeLogEntry[];
  initialStats?: WorldExtensionRuntimeLogStats | null;
  limit?: number;
}

const LOG_ACTION_META: Readonly<
  Record<string, { label: string; tone: "success" | "attention" | "danger" | "neutral" }>
> = {
  reply: { label: "秒回", tone: "success" },
  handoff: { label: "转交 AI", tone: "success" },
  modify: { label: "改写", tone: "success" },
  drop: { label: "拦截", tone: "danger" },
  defer: { label: "暂缓", tone: "attention" },
  next: { label: "放行", tone: "neutral" },
  error: { label: "执行异常", tone: "danger" },
};

function resolveLogTone(entry: WorldExtensionRuntimeLogEntry): "success" | "attention" | "danger" | "neutral" {
  if (!entry.ok || entry.action === "error") return "danger";
  return LOG_ACTION_META[entry.action]?.tone ?? "neutral";
}

function LogEntryRow({
  entry,
  expanded,
  onToggle,
}: {
  entry: WorldExtensionRuntimeLogEntry;
  expanded: boolean;
  onToggle: () => void;
}) {
  const hookLabel = EXTENSION_HOOK_LABELS[entry.hook] ?? entry.hook;
  const actionLabel = LOG_ACTION_META[entry.action]?.label ?? entry.action;
  const logLines = Array.isArray(entry.logs) ? entry.logs : [];
  const hasCollapsibleLogs = logLines.length > 2;
  const shownLogs = expanded || !hasCollapsibleLogs ? logLines : logLines.slice(0, 2);
  const metaParts = [
    formatExtensionTimestamp(entry.timestamp),
    entry.scopeKey,
    entry.sessionRuns && entry.sessionRuns > 0 ? `AI ×${entry.sessionRuns}` : "",
  ].filter(Boolean);

  return (
    <div className="py-1">
      <ListRow
        leading={<Dot tone={resolveLogTone(entry)} />}
        title={`${hookLabel} · ${actionLabel}`}
        meta={metaParts.join(" · ")}
        description={entry.detail}
        trailing={
          <span className="inline-flex items-center gap-2">
            <span className="font-mono text-xs tabular-nums text-fg-muted">{entry.durationMs}ms</span>
            {hasCollapsibleLogs && (
              <TextAction onClick={onToggle}>{expanded ? "收起" : `展开 (${logLines.length})`}</TextAction>
            )}
          </span>
        }
      />
      {entry.error && (
        <pre className="mx-3 mb-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded border border-line-muted bg-surface-muted/40 px-2.5 py-1.5 font-mono text-xs text-tone-danger-fg">
          {entry.error}
        </pre>
      )}
      {shownLogs.length > 0 && (
        <pre className="mx-3 mb-1.5 max-h-32 overflow-auto whitespace-pre-wrap rounded border border-line-muted bg-surface-muted/40 px-2.5 py-1.5 font-mono text-xs text-fg-muted">
          {shownLogs.join("\n")}
        </pre>
      )}
    </div>
  );
}

export function ExtensionLogsSection({
  extensionName,
  initialLogs,
  initialStats = null,
  limit = 50,
}: ExtensionLogsSectionProps) {
  const [logs, setLogs] = useState<WorldExtensionRuntimeLogEntry[]>(() => (initialLogs ? [...initialLogs] : []));
  const [stats, setStats] = useState<WorldExtensionRuntimeLogStats | null>(initialStats);
  const [loading, setLoading] = useState(!initialLogs);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await fetchWorldExtensionLogs(extensionName, limit);
      setLogs(Array.isArray(res?.logs) ? res.logs : []);
      setStats(res?.stats ?? null);
    } catch (err) {
      setErrorText(extractExactExtensionError(err, "加载扩展运行日志失败。"));
    } finally {
      setLoading(false);
    }
  }, [extensionName, limit]);

  useEffect(() => {
    if (initialLogs) return;
    void loadLogs();
  }, [initialLogs, loadLogs]);

  const toggleExpand = (id: string) => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div data-testid={`extension-logs-${extensionName}`}>
      <CollapsibleSection
        title="运行日志"
        meta={logs.length > 0 ? `最近 ${logs.length} 条` : "暂无记录"}
        defaultOpen={Boolean((initialLogs && initialLogs.length > 0) || (stats && stats.totalRuns > 0))}
        actions={<TextAction busy={loading} onClick={() => void loadLogs()}>刷新</TextAction>}
      >
        <div className="p-2">
          {stats && stats.totalRuns > 0 && (
            <div
              data-testid="extension-logs-stats"
              className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-muted px-2 pb-2 text-xs tabular-nums text-fg-muted"
            >
              <span>
                总触发 {stats.totalRuns} · 隔离 AI {stats.totalSessionRuns} 次 · 平均 {stats.avgDurationMs}ms
              </span>
              {stats.errorRuns > 0 && (
                <span className="inline-flex items-center gap-1 text-tone-danger-fg">
                  <Dot tone="danger" />
                  <span>失败 {stats.errorRuns}</span>
                </span>
              )}
            </div>
          )}
          {errorText && <div className="mb-2"><Notice tone="danger">{errorText}</Notice></div>}
          {!loading && logs.length === 0 ? (
            <EmptyState
              title="暂无运行日志"
              description="扩展真实触发后的耗时、判定动作、ctx.log 输出与异常信息会在此展示。"
            />
          ) : (
            <div className="divide-y divide-line-muted">
              {logs.map((entry) => (
                <LogEntryRow
                  key={entry.id}
                  entry={entry}
                  expanded={Boolean(expandedIds[entry.id])}
                  onToggle={() => toggleExpand(entry.id)}
                />
              ))}
            </div>
          )}
        </div>
      </CollapsibleSection>
    </div>
  );
}
