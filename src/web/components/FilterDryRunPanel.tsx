/**
 * De-cluttered real-message dry-run panel for World hook filters:
 * - Default view shows `最近真实消息` dropdown (`[平台] 群名 · 消息摘要`), `样例消息`,
 *   `被 @ 提及` switch (inbound), `运行试跑` button, and clean `试跑结果` KeyValue.
 * - Raw `事件 ID` input is tucked inside a default-closed `CollapsibleSection`.
 * - Supports `autoRunSignal` so `保存并试跑` immediately executes a live dry-run.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  CollapsibleSection,
  Dot,
  Input,
  KeyValue,
  KeyValueRow,
  Notice,
  PrefRow,
  RuledSection,
  Select,
  Switch,
  Textarea,
  toastError,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldActivityEntry,
  type WorldFilterTestResult,
  type WorldHookFilterRule,
} from "../../shared/vocabulary.js";
import { testWorldFilter } from "../api-filters";
import {
  defaultSampleText,
  extractExactFilterError,
  formatActivityOptionLabel,
} from "./filter-preset-meta";

/** Props for `FilterDryRunPanel`. */
export interface FilterDryRunPanelProps {
  rule: WorldHookFilterRule;
  defaultScopeKey?: string;
  recentActivity?: readonly WorldActivityEntry[];
  initialResult?: WorldFilterTestResult | null;
  autoRunSignal?: number;
  onClose?: () => void;
}

function resolveDryRunDecisionSummary(
  action: string,
  hasTextOverride: boolean,
): { label: string; tone: "success" | "attention" | "danger" } {
  if (action === "drop") return { label: "拦截", tone: "danger" };
  if (action === "defer") return { label: "暂缓合批", tone: "attention" };
  if ((action === "send" || action === "dispatch") && hasTextOverride) {
    return { label: "改写后发送", tone: "success" };
  }
  return { label: "放行", tone: "success" };
}

function DryRunResultView({ result }: { result: WorldFilterTestResult }) {
  const dec = result.decision;
  const textOverride =
    "textOverride" in dec && typeof dec.textOverride === "string" ? dec.textOverride : null;
  const summary = resolveDryRunDecisionSummary(dec.action, textOverride !== null);
  const hasDetails = !result.ok || Boolean(dec.reason) || Boolean(result.detail);

  return (
    <RuledSection title="试跑结果" level={3}>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-muted bg-surface-muted/40 px-3 py-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-medium text-fg">
            <Dot tone={summary.tone} />
            <span>{summary.label}</span>
            {!result.ok && <span className="text-xs font-normal text-tone-danger-fg">· 执行异常</span>}
          </span>
          <span className="font-mono text-xs tabular-nums text-fg-muted">
            耗时 {result.durationMs}ms
          </span>
        </div>

        {hasDetails && (
          <KeyValue size="xs">
            {!result.ok && (
              <KeyValueRow label="状态">
                <span className="text-tone-danger-fg">执行异常</span>
              </KeyValueRow>
            )}
            {dec.reason && <KeyValueRow label="原因">{dec.reason}</KeyValueRow>}
            {result.detail && <KeyValueRow label="详情">{result.detail}</KeyValueRow>}
          </KeyValue>
        )}

        {textOverride !== null && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-fg-muted">改写后正文</div>
            <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-muted bg-surface px-3 py-2 font-mono text-xs text-fg">
              {textOverride}
            </pre>
          </div>
        )}

        {result.stderr && (
          <Notice tone="danger">
            <div className="space-y-1">
              <div className="text-xs font-medium">脚本错误输出 (stderr)</div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">
                {result.stderr}
              </pre>
            </div>
          </Notice>
        )}
      </div>
    </RuledSection>
  );
}

/** Dry-runs a filter rule against a recent real message or custom sample message. */
export function FilterDryRunPanel({
  rule,
  defaultScopeKey,
  recentActivity = [],
  initialResult = null,
  autoRunSignal,
}: FilterDryRunPanelProps) {
  const direction = normalizeWorldHookFilterDirection(rule.direction);
  const [selectedActivityId, setSelectedActivityId] = useState("");
  const [eventId, setEventId] = useState("");
  const [sampleText, setSampleText] = useState(() => defaultSampleText(direction));
  const [mentioned, setMentioned] = useState(true);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<WorldFilterTestResult | null>(initialResult);
  const [errorText, setErrorText] = useState<string | null>(null);
  const recentCandidates = useMemo(() => recentActivity.slice(0, 15), [recentActivity]);

  const handleSelectActivity = (id: string) => {
    setSelectedActivityId(id);
    const found = id ? recentCandidates.find((entry) => entry.id === id) : undefined;
    setEventId(found ? found.id : "");
    if (found) setSampleText(found.detail?.trim() || found.summary);
  };

  const handleRunTest = useCallback(async () => {
    setRunning(true);
    setErrorText(null);
    try {
      const scopeKey =
        rule.scopeKey && rule.scopeKey !== "*" ? rule.scopeKey : defaultScopeKey || undefined;
      const trimmedEventId = eventId.trim();
      const res = await testWorldFilter(rule.name, {
        ...(trimmedEventId ? { eventId: trimmedEventId } : {}),
        ...(scopeKey ? { scopeKey } : {}),
        sample: {
          text: sampleText.trim() || defaultSampleText(direction),
          ...(direction === "inbound" ? { mentioned } : {}),
        },
      });
      setResult(res.result);
    } catch (err) {
      const msg = extractExactFilterError(err, "试跑失败，请检查脚本后重试。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setRunning(false);
    }
  }, [rule.name, rule.scopeKey, defaultScopeKey, eventId, sampleText, direction, mentioned]);

  const runTestRef = useRef(handleRunTest);
  runTestRef.current = handleRunTest;
  const lastAutoRunRef = useRef(0);

  useEffect(() => {
    if (!autoRunSignal || autoRunSignal === lastAutoRunRef.current) return;
    lastAutoRunRef.current = autoRunSignal;
    void runTestRef.current();
  }, [autoRunSignal]);

  return (
    <div data-testid={`filter-dry-run-${rule.name}`} className="space-y-4">
      {recentCandidates.length > 0 && (
        <Select
          label="最近真实消息"
          size="sm"
          value={selectedActivityId}
          disabled={running}
          onChange={(e) => handleSelectActivity(e.target.value)}
        >
          <option value="">手动输入模拟消息</option>
          {recentCandidates.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {formatActivityOptionLabel(entry)}
            </option>
          ))}
        </Select>
      )}

      <Textarea
        label="样例消息"
        rows={4}
        value={sampleText}
        disabled={running}
        placeholder="输入模拟消息正文"
        onChange={(e) => setSampleText(e.target.value)}
      />

      {direction === "inbound" && (
        <PrefRow label="被 @ 提及">
          <Switch
            aria-label="被 @ 提及"
            checked={mentioned}
            disabled={running}
            onChange={setMentioned}
          />
        </PrefRow>
      )}

      <CollapsibleSection title="高级：指定事件 ID" defaultOpen={false}>
        <div className="p-3">
          <Input
            label="事件 ID"
            size="sm"
            value={eventId}
            disabled={running}
            className="font-mono"
            placeholder="可选，留空则按样例消息试跑"
            onChange={(e) => {
              setEventId(e.target.value);
              setSelectedActivityId("");
            }}
          />
        </div>
      </CollapsibleSection>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-fg-muted">
          {direction === "outbound" ? "出站规则 · 发回聊天前触发（无副作用试跑）" : "入站规则 · 进入对话前触发（无副作用试跑）"}
        </span>
        <Button variant="primary" size="sm" disabled={running} onClick={() => void handleRunTest()}>
          {running ? "试跑中…" : "运行试跑"}
        </Button>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {result && <DryRunResultView result={result} />}
    </div>
  );
}
