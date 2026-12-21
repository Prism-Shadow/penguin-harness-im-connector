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
  decisionMeta,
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

function DryRunResultView({ result }: { result: WorldFilterTestResult }) {
  const dec = result.decision;
  const meta = decisionMeta(dec.action);
  const textOverride =
    "textOverride" in dec && typeof dec.textOverride === "string" ? dec.textOverride : null;
  return (
    <RuledSection title="试跑结果" level={3}>
      <KeyValue size="xs">
        <KeyValueRow label="结果">
          <span className="inline-flex items-center gap-1.5">
            <Dot tone={meta.tone} />
            <span>{meta.label}</span>
          </span>
        </KeyValueRow>
        <KeyValueRow label="耗时">{result.durationMs}ms</KeyValueRow>
        {!result.ok && (
          <KeyValueRow label="状态">
            <span className="text-tone-danger-fg">执行异常</span>
          </KeyValueRow>
        )}
        {textOverride !== null && (
          <KeyValueRow label="改写正文" mono>
            {textOverride}
          </KeyValueRow>
        )}
        {dec.reason && <KeyValueRow label="原因">{dec.reason}</KeyValueRow>}
        {result.detail && <KeyValueRow label="详情">{result.detail}</KeyValueRow>}
        {result.stderr && (
          <KeyValueRow label="stderr" mono>
            <pre className="overflow-x-auto whitespace-pre-wrap text-tone-danger-fg">
              {result.stderr}
            </pre>
          </KeyValueRow>
        )}
      </KeyValue>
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
        rows={3}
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

      <div className="flex justify-end">
        <Button variant="primary" size="sm" disabled={running} onClick={() => void handleRunTest()}>
          {running ? "试跑中…" : "运行试跑"}
        </Button>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {result && <DryRunResultView result={result} />}
    </div>
  );
}
