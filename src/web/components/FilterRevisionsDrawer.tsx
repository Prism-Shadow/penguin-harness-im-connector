/**
 * Right-side `Drawer` workbench for a persisted World hook filter rule with 3 `Tabs`:
 * 1. `源码编辑`: reads & saves `.mjs` script source with `node --check` syntax validation.
 * 2. `版本对比`: compares any two local snapshots via `DiffViewer` + one-click rollback.
 * 3. `真实消息试跑`: dry-runs against a recent real event or custom sample message.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button, CopyButton, DiffViewer, Dot, Drawer, Input, KeyValue, KeyValueRow,
  ListRow, Notice, PrefRow, RuledSection, Select, Switch, Tabs, TextAction,
  Textarea, toastError, toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldActivityEntry, type WorldFilterRevisionRecord, type WorldFilterSourceRecord,
  type WorldFilterTestResult, type WorldHookFilterRule, type WorldOverviewResponse,
} from "../../shared/vocabulary.js";
import {
  fetchWorldFilterSource, listWorldFilterRevisions, rollbackWorldFilterRevision,
  saveWorldFilterSource, testWorldFilter,
} from "../api-filters";
import { friendlyWorldError } from "../api-meta";
import {
  decisionMeta, defaultSampleText, extractExactFilterError,
  formatRevisionOption, REVISION_STATUS_META,
} from "./filter-preset-meta";

export type FilterDrawerTab = "source" | "revisions" | "dryrun";

/** Props for `FilterDryRunPanel`. */
export interface FilterDryRunPanelProps {
  rule: WorldHookFilterRule;
  defaultScopeKey?: string;
  recentActivity?: readonly WorldActivityEntry[];
  initialResult?: WorldFilterTestResult | null;
  onClose?: () => void;
}

function DryRunResultView({ result }: { result: WorldFilterTestResult }) {
  const dec = result.decision;
  const meta = decisionMeta(dec.action);
  const textOverride = "textOverride" in dec && typeof dec.textOverride === "string" ? dec.textOverride : null;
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
        {textOverride !== null && <KeyValueRow label="改写正文" mono>{textOverride}</KeyValueRow>}
        {dec.reason && <KeyValueRow label="原因">{dec.reason}</KeyValueRow>}
        {result.detail && <KeyValueRow label="详情">{result.detail}</KeyValueRow>}
        {result.stderr && (
          <KeyValueRow label="stderr" mono>
            <pre className="overflow-x-auto whitespace-pre-wrap text-tone-danger-fg">{result.stderr}</pre>
          </KeyValueRow>
        )}
      </KeyValue>
    </RuledSection>
  );
}

/** Dry-runs a filter rule against a recent real event or custom sample message. */
export function FilterDryRunPanel({
  rule, defaultScopeKey, recentActivity = [], initialResult = null,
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

  const handleRunTest = async () => {
    setRunning(true);
    setErrorText(null);
    try {
      const scopeKey = rule.scopeKey && rule.scopeKey !== "*" ? rule.scopeKey : defaultScopeKey || undefined;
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
  };

  return (
    <div data-testid={`filter-dry-run-${rule.name}`} className="space-y-4">
      {recentCandidates.length > 0 && (
        <Select
          label="最近事件" size="sm" value={selectedActivityId} disabled={running}
          onChange={(e) => handleSelectActivity(e.target.value)}
        >
          <option value="">手动输入模拟消息</option>
          {recentCandidates.map((entry) => (
            <option key={entry.id} value={entry.id}>[{entry.kind}] {entry.summary}</option>
          ))}
        </Select>
      )}
      <Input
        label="事件 ID" size="sm" value={eventId} disabled={running} className="font-mono"
        placeholder="可选，留空则按样例消息试跑"
        onChange={(e) => { setEventId(e.target.value); setSelectedActivityId(""); }}
      />
      <Textarea
        label="样例消息" rows={3} value={sampleText} disabled={running}
        placeholder="输入模拟消息正文" onChange={(e) => setSampleText(e.target.value)}
      />
      {direction === "inbound" && (
        <PrefRow label="被 @ 提及">
          <Switch aria-label="被 @ 提及" checked={mentioned} disabled={running} onChange={setMentioned} />
        </PrefRow>
      )}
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

/** Tab 1: local `.mjs` script source editor with `node --check` validation and snapshot save. */
function FilterSourceTab({ rule, onSaved }: { rule: WorldHookFilterRule; onSaved: () => Promise<void> }) {
  const [source, setSource] = useState<WorldFilterSourceRecord | null>(null);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (rule.kind !== "command") return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    void fetchWorldFilterSource(rule.name)
      .then((res) => {
        if (!alive) return;
        setSource(res.source);
        setCode(res.source.content);
      })
      .catch((err) => {
        if (alive) setLoadError(extractExactFilterError(err, "读取脚本源码失败。"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [rule.name, rule.kind]);

  if (rule.kind !== "command") {
    return <Notice tone="info">防抖合批为内置规则，无本地脚本文件。</Notice>;
  }

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await saveWorldFilterSource(rule.name, code, note.trim() || undefined);
      setSource(res.source);
      setNote("");
      toastSuccess(`已保存并生成快照 v${res.source.revision.revision}`);
      await onSaved();
    } catch (err) {
      setSaveError(extractExactFilterError(err, "保存脚本失败。"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {loadError && <Notice tone="danger">{loadError}</Notice>}
      {source && (
        <KeyValue size="xs">
          <KeyValueRow label="路径" mono>
            <span className="inline-flex items-center gap-1.5">
              <span className="break-all">{source.scriptPath}</span>
              <CopyButton text={source.scriptPath} label="复制路径" size="sm" />
            </span>
          </KeyValueRow>
          <KeyValueRow label="版本" mono>
            v{source.currentRevision} · sha256:{source.sha256.slice(0, 10)}
          </KeyValueRow>
        </KeyValue>
      )}
      <Textarea
        label="脚本源码" mono rows={14} spellCheck={false} value={code} disabled={loading || saving}
        info="保存前自动运行 node --check 语法校验，通过后原子写入并生成本地快照。"
        onChange={(e) => setCode(e.target.value)}
      />
      {saveError && (
        <Notice tone="danger">
          <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs">{saveError}</pre>
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-44 flex-1">
          <Input
            aria-label="变更说明" size="sm" value={note} disabled={loading || saving}
            placeholder="变更说明（可选）" onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <Button variant="primary" size="sm" disabled={loading || saving || !source} onClick={() => void handleSave()}>
          {saving ? "保存中…" : "保存并生成快照"}
        </Button>
      </div>
    </div>
  );
}

/** Tab 2: snapshot diff comparison via `DiffViewer` and one-click revision rollback. */
function FilterRevisionsTab({
  rule, revisions, loading, errorText, onReload, onRestored,
}: {
  rule: WorldHookFilterRule;
  revisions: readonly WorldFilterRevisionRecord[];
  loading: boolean;
  errorText: string | null;
  onReload: () => Promise<void>;
  onRestored: () => Promise<void>;
}) {
  const [revANum, setRevANum] = useState("");
  const [revBNum, setRevBNum] = useState("");
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  useEffect(() => {
    const latest = revisions[0];
    const prev = revisions[1] ?? latest;
    setRevANum(prev ? String(prev.revision) : "");
    setRevBNum(latest ? String(latest.revision) : "");
  }, [revisions]);

  if (rule.kind !== "command") {
    return <Notice tone="info">防抖合批为内置规则，无版本快照。</Notice>;
  }

  const revA = revisions.find((r) => String(r.revision) === revANum) ?? revisions[1] ?? revisions[0];
  const revB = revisions.find((r) => String(r.revision) === revBNum) ?? revisions[0];

  const handleRollback = async (revision: number) => {
    setRollingBackRev(revision);
    try {
      const res = await rollbackWorldFilterRevision(rule.name, revision);
      if (!res.ok) {
        toastError(res.detail || `回滚到 v${revision} 失败。`);
        return;
      }
      toastSuccess(`已回滚到 v${res.restoredRevision ?? revision}`);
      await onRestored();
      await onReload();
    } catch (err) {
      toastError(friendlyWorldError(err, `回滚到 v${revision} 失败。`));
    } finally {
      setRollingBackRev(null);
    }
  };

  return (
    <div data-testid={`filter-revisions-${rule.name}`} className="space-y-4">
      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {revisions.length > 0 && revB && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            {[
              { label: "对比版本 A", key: "a", value: revANum, onChange: setRevANum },
              { label: "对比版本 B", key: "b", value: revBNum, onChange: setRevBNum },
            ].map((picker) => (
              <Select
                key={picker.key} label={picker.label} size="sm" value={picker.value}
                onChange={(e) => picker.onChange(e.target.value)}
              >
                {revisions.map((r) => (
                  <option key={`${picker.key}-${r.revision}`} value={String(r.revision)}>
                    {formatRevisionOption(r)}
                  </option>
                ))}
              </Select>
            ))}
          </div>
          <DiffViewer
            before={revisions.length === 1 ? "" : (revA?.sourceCode ?? "")}
            after={revB.sourceCode} language="javascript" mode="unified" label="脚本版本差异"
          />
        </div>
      )}
      <RuledSection
        title="快照历史" count={revisions.length} level={3}
        info="纯本地 SQLite 快照，无需 Git；脚本连续报错 3 次将自动熔断并回滚。"
        actions={<TextAction busy={loading} onClick={() => void onReload()}>刷新</TextAction>}
      >
        {!loading && revisions.length === 0 ? (
          <Notice tone="info">暂无历史快照，保存源码后将自动记录。</Notice>
        ) : (
          <div className="divide-y divide-line-muted">
            {revisions.map((rev) => {
              const st = REVISION_STATUS_META[rev.status] ?? REVISION_STATUS_META.history;
              return (
                <ListRow
                  key={`${rev.ruleName}-v${rev.revision}`}
                  leading={<Dot tone={st.tone} />}
                  title={`v${rev.revision} · ${st.label}`}
                  description={rev.note || undefined}
                  meta={<span className="font-mono">sha256:{rev.contentSha256.slice(0, 10)}</span>}
                  trailing={
                    <TextAction
                      busy={rollingBackRev === rev.revision}
                      disabled={rev.status === "active" || rollingBackRev !== null}
                      onClick={() => void handleRollback(rev.revision)}
                    >
                      回滚到此版本
                    </TextAction>
                  }
                />
              );
            })}
          </div>
        )}
      </RuledSection>
    </div>
  );
}

/** Props for `FilterRevisionsDrawer`. */
export interface FilterRevisionsDrawerProps {
  open?: boolean;
  rule?: WorldHookFilterRule | null;
  ruleName?: string;
  initialTab?: FilterDrawerTab;
  initialRevisions?: readonly WorldFilterRevisionRecord[];
  defaultScopeKey?: string;
  overview?: WorldOverviewResponse | null;
  onRestored: () => Promise<void>;
  onClose: () => void;
  onTrippedChange?: (ruleName: string, tripped: boolean) => void;
}

/** Right-side Drawer combining Source Editor, DiffViewer Revisions, and Real-Message Dry-Run. */
export function FilterRevisionsDrawer({
  open = true, rule, ruleName, initialTab, initialRevisions,
  defaultScopeKey, overview, onRestored, onClose, onTrippedChange,
}: FilterRevisionsDrawerProps) {
  const effectiveRule = useMemo<WorldHookFilterRule | null>(() => {
    if (rule) return rule;
    if (!ruleName) return null;
    return {
      name: ruleName, scopeKey: defaultScopeKey || "*", direction: "inbound",
      kind: "command", config: {}, enabled: true, createdAt: "", updatedAt: "",
    };
  }, [rule, ruleName, defaultScopeKey]);

  const defaultTab: FilterDrawerTab =
    initialTab ?? (effectiveRule?.kind === "debounce" ? "dryrun" : initialRevisions ? "revisions" : "source");
  const [tab, setTab] = useState<FilterDrawerTab>(defaultTab);
  const [revisions, setRevisions] = useState<WorldFilterRevisionRecord[]>(initialRevisions ? [...initialRevisions] : []);
  const [loadingRevs, setLoadingRevs] = useState(!initialRevisions);
  const [revsError, setRevsError] = useState<string | null>(null);
  useEffect(() => { setTab(defaultTab); }, [open, effectiveRule?.name, defaultTab]);

  const loadRevisions = useCallback(async () => {
    if (!effectiveRule || effectiveRule.kind !== "command") {
      setRevisions([]); setLoadingRevs(false); return;
    }
    setLoadingRevs(true); setRevsError(null);
    try {
      const res = await listWorldFilterRevisions(effectiveRule.name, 20);
      const list = Array.isArray(res.revisions) ? res.revisions : [];
      setRevisions(list);
      onTrippedChange?.(effectiveRule.name, list[0]?.status === "tripped");
    } catch (err) {
      setRevsError(friendlyWorldError(err, "加载快照历史失败。"));
    } finally {
      setLoadingRevs(false);
    }
  }, [effectiveRule, onTrippedChange]);

  useEffect(() => {
    if (open && effectiveRule && !initialRevisions) void loadRevisions();
  }, [open, effectiveRule, initialRevisions, loadRevisions]);
  if (!effectiveRule) return null;

  return (
    <Drawer open={open} side="right" title={effectiveRule.name} onClose={onClose} widthClass="max-w-2xl">
      <div className="px-4 pt-2">
        <Tabs
          items={[
            { key: "source", label: "源码编辑" },
            { key: "revisions", label: "版本对比" },
            { key: "dryrun", label: "真实消息试跑" },
          ]}
          active={tab} onChange={setTab}
        />
      </div>
      <div className="p-4">
        {tab === "source" && (
          <FilterSourceTab rule={effectiveRule} onSaved={async () => { await loadRevisions(); await onRestored(); }} />
        )}
        {tab === "revisions" && (
          <FilterRevisionsTab
            rule={effectiveRule} revisions={revisions} loading={loadingRevs}
            errorText={revsError} onReload={loadRevisions} onRestored={onRestored}
          />
        )}
        {tab === "dryrun" && (
          <FilterDryRunPanel
            rule={effectiveRule} defaultScopeKey={defaultScopeKey} recentActivity={overview?.recentActivity ?? []}
          />
        )}
      </div>
    </Drawer>
  );
}
