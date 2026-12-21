/**
 * Inline dry-run tester (`FilterDryRunPanel`) and revision history / rollback drawer
 * (`FilterRevisionsDrawer`) for persisted `command` hook filter rules.
 */
import { useEffect, useState } from "react";
import { Badge, Button, Input, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldFilterRevisionRecord,
  type WorldFilterRevisionStatus,
  type WorldFilterTestResult,
  type WorldHookFilterRule,
} from "../../shared/vocabulary.js";
import {
  listWorldFilterRevisions,
  rollbackWorldFilterRevision,
  testWorldFilter,
} from "../api-filters";
import { friendlyWorldError } from "../api-meta";

const REVISION_STATUS_META: Readonly<
  Record<WorldFilterRevisionStatus, { label: string; tone: "success" | "neutral" | "danger" }>
> = {
  active: { label: "当前", tone: "success" },
  history: { label: "历史", tone: "neutral" },
  tripped: { label: "已熔断", tone: "danger" },
};

function defaultSampleText(direction: "inbound" | "outbound"): string {
  return direction === "outbound"
    ? "测试自动回复：内网节点 10.0.0.8 构建已完成，请查收。"
    : "@机器人 帮我看一下今天群里的发布进度";
}

function decisionMeta(action: string): { label: string; tone: "success" | "attention" | "danger" } {
  if (action === "dispatch") return { label: "放行进 AI (dispatch)", tone: "success" };
  if (action === "send") return { label: "允许发出 (send)", tone: "success" };
  if (action === "defer") return { label: "延迟合批 (defer)", tone: "attention" };
  return { label: "拦截丢弃 (drop)", tone: "danger" };
}

/** Props for `FilterDryRunPanel`. */
export interface FilterDryRunPanelProps {
  rule: WorldHookFilterRule;
  defaultScopeKey?: string;
  initialResult?: WorldFilterTestResult | null;
  onClose: () => void;
}

/** Dry-runs a command filter rule with an editable sample message and renders inline diagnostics. */
export function FilterDryRunPanel({
  rule,
  defaultScopeKey,
  initialResult = null,
  onClose,
}: FilterDryRunPanelProps) {
  const direction = normalizeWorldHookFilterDirection(rule.direction);
  const [sampleText, setSampleText] = useState(() => defaultSampleText(direction));
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<WorldFilterTestResult | null>(initialResult);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleRunTest = async () => {
    setRunning(true);
    setErrorText(null);
    try {
      const scopeKey =
        rule.scopeKey && rule.scopeKey !== "*" ? rule.scopeKey : defaultScopeKey || undefined;
      const res = await testWorldFilter(rule.name, {
        ...(scopeKey ? { scopeKey } : {}),
        sample: { text: sampleText.trim() || defaultSampleText(direction), mentioned: true },
      });
      setResult(res.result);
    } catch (err) {
      const msg = friendlyWorldError(err, "脚本试跑失败，请检查脚本配置后重试。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setRunning(false);
    }
  };

  const dec = result?.decision;
  const meta = dec ? decisionMeta(dec.action) : null;
  const textOverride =
    dec && "textOverride" in dec && typeof dec.textOverride === "string" ? dec.textOverride : null;

  return (
    <div
      data-testid={`filter-dry-run-${rule.name}`}
      className="mt-1.5 space-y-2 rounded-lg border border-line/80 bg-surface-subtle/50 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">试跑脚本：{rule.name}</span>
          <Badge tone="neutral" size="sm">
            仅本机模拟 · 不发真实群消息
          </Badge>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          关闭
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[200px] flex-1">
          <Input
            aria-label={`${rule.name} 试跑样例消息`}
            value={sampleText}
            disabled={running}
            placeholder="输入一条模拟消息文本…"
            onChange={(e) => setSampleText(e.target.value)}
          />
        </div>
        <Button variant="primary" size="sm" disabled={running} onClick={() => void handleRunTest()}>
          {running ? "试跑中…" : "立即试跑"}
        </Button>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}

      {result && dec && meta && (
        <div className="space-y-1.5 rounded-md border border-line/70 bg-surface p-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={meta.tone} size="sm">
              {meta.label}
            </Badge>
            <Badge tone="neutral" size="sm">
              耗时 {result.durationMs}ms
            </Badge>
            {!result.ok && (
              <Badge tone="danger" size="sm">
                执行异常
              </Badge>
            )}
          </div>
          {textOverride !== null && (
            <div className="text-fg">
              <span className="font-medium text-fg-subtle">改写后内容：</span>
              <span className="font-mono">{textOverride}</span>
            </div>
          )}
          {dec.reason && (
            <div className="text-fg-subtle">
              <span className="font-medium">原因：</span>
              {dec.reason}
            </div>
          )}
          {result.detail && <div className="text-fg-muted">详情：{result.detail}</div>}
          {result.stderr && (
            <pre className="overflow-x-auto rounded bg-surface-subtle p-1.5 font-mono text-[10px] text-danger">
              {result.stderr}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Props for `FilterRevisionsDrawer`. */
export interface FilterRevisionsDrawerProps {
  ruleName: string;
  initialRevisions?: readonly WorldFilterRevisionRecord[];
  onRestored: () => Promise<void>;
  onClose: () => void;
}

/** Inline revision history viewer with one-click rollback for a persisted command filter rule. */
export function FilterRevisionsDrawer({
  ruleName,
  initialRevisions,
  onRestored,
  onClose,
}: FilterRevisionsDrawerProps) {
  const [revisions, setRevisions] = useState<WorldFilterRevisionRecord[]>(
    initialRevisions ? [...initialRevisions] : [],
  );
  const [loading, setLoading] = useState(!initialRevisions);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadRevisions = async () => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await listWorldFilterRevisions(ruleName, 20);
      setRevisions(Array.isArray(res.revisions) ? res.revisions : []);
    } catch (err) {
      setErrorText(friendlyWorldError(err, "加载脚本历史版本失败，请稍后重试。"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialRevisions) return;
    void loadRevisions();
  }, [ruleName]);

  const handleRollback = async (revision: number) => {
    setRollingBackRev(revision);
    try {
      const res = await rollbackWorldFilterRevision(ruleName, revision);
      if (!res.ok) {
        toastError(res.detail || `回滚「${ruleName}」到 v${revision} 失败。`);
        return;
      }
      toastSuccess(`已将「${ruleName}」回滚到 v${res.restoredRevision ?? revision}`);
      await onRestored();
      await loadRevisions();
    } catch (err) {
      toastError(friendlyWorldError(err, `回滚「${ruleName}」到 v${revision} 失败。`));
    } finally {
      setRollingBackRev(null);
    }
  };

  return (
    <div
      data-testid={`filter-revisions-${ruleName}`}
      className="mt-1.5 space-y-2 rounded-lg border border-line/80 bg-surface-subtle/50 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">版本历史与回滚：{ruleName}</span>
          <Badge tone="neutral" size="sm">
            {revisions.length} 个版本
          </Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <Button variant="ghost" size="sm" disabled={loading} onClick={() => void loadRevisions()}>
            {loading ? "加载中…" : "刷新"}
          </Button>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}

      {!loading && revisions.length === 0 ? (
        <div className="rounded-md border border-dashed border-line/70 px-2.5 py-2 text-[11px] text-fg-muted">
          暂无可回滚的历史快照。后续更新或保存脚本时会自动记录历史版本。
        </div>
      ) : (
        <div className="space-y-1.5">
          {revisions.map((rev) => {
            const st = REVISION_STATUS_META[rev.status] ?? REVISION_STATUS_META.history;
            const isCurrent = rev.status === "active";
            const busyThis = rollingBackRev === rev.revision;
            return (
              <div
                key={`${rev.ruleName}-v${rev.revision}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line/70 bg-surface px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-semibold text-fg">v{rev.revision}</span>
                    <Badge tone={st.tone} size="sm">
                      {st.label}
                    </Badge>
                    <span className="font-mono text-[10px] text-fg-muted">
                      sha256:{rev.contentSha256.slice(0, 10)}
                    </span>
                    <span className="text-[10px] text-fg-muted">{rev.createdAt}</span>
                  </div>
                  {rev.note && <div className="text-[11px] text-fg-subtle">{rev.note}</div>}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isCurrent || rollingBackRev !== null}
                  onClick={() => void handleRollback(rev.revision)}
                >
                  {busyThis ? "回滚中…" : "回滚到此版"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
