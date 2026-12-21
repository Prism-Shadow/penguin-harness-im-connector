/**
 * Right-side `Drawer` workbench for a persisted World hook filter rule with 3 `Tabs`:
 * 1. `源码编辑`: local `.mjs` code editor with line numbers, Tab=2 spaces, and `保存并试跑`.
 * 2. `版本对比`: compares any two local snapshots via `DiffViewer` + one-click rollback.
 * 3. `真实消息试跑`: de-cluttered dry-run panel with human recent-message labels and auto-run support.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  DiffViewer,
  Dot,
  Drawer,
  ListRow,
  Notice,
  RuledSection,
  Select,
  Tabs,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldFilterRevisionRecord,
  WorldHookFilterRule,
  WorldOverviewResponse,
} from "../../shared/vocabulary.js";
import { listWorldFilterRevisions, rollbackWorldFilterRevision } from "../api-filters";
import { friendlyWorldError } from "../api-meta";
import { formatRevisionOption, REVISION_STATUS_META } from "./filter-preset-meta";
import { FilterDryRunPanel, type FilterDryRunPanelProps } from "./FilterDryRunPanel";
import { FilterSourceTab } from "./FilterSourceEditor";

export { FilterDryRunPanel, type FilterDryRunPanelProps };
export type FilterDrawerTab = "source" | "revisions" | "dryrun";

function formatRevisionTimestamp(raw?: string): string {
  if (!raw) return "";
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function formatRevisionDescription(rev: WorldFilterRevisionRecord): string {
  const rawSource = (rev as WorldFilterRevisionRecord & { source?: string }).source?.trim();
  const rawNote = rev.note?.trim();
  const isBareLocalNote = rawNote?.toLowerCase() === "local";
  const notePart = rawNote && !isBareLocalNote ? rawNote : "";
  const sourceLabel =
    rawSource === "local" || isBareLocalNote
      ? "本地保存"
      : rawSource || (notePart ? "" : "系统快照");
  const timeLabel = formatRevisionTimestamp(rev.createdAt);
  return [notePart, sourceLabel, timeLabel].filter(Boolean).join(" · ");
}

/** Comparison selectors, swap button, identical-source notice, and scrollable DiffViewer. */
function RevisionDiffSection({
  revisions,
  revANum,
  revBNum,
  onChangeA,
  onChangeB,
  onSwap,
}: {
  revisions: readonly WorldFilterRevisionRecord[];
  revANum: string;
  revBNum: string;
  onChangeA: (next: string) => void;
  onChangeB: (next: string) => void;
  onSwap: () => void;
}) {
  const revA = revisions.find((r) => String(r.revision) === revANum) ?? revisions[1] ?? revisions[0];
  const revB = revisions.find((r) => String(r.revision) === revBNum) ?? revisions[0];
  if (!revB) return null;

  const isIdenticalSource =
    revisions.length > 1 && revA !== undefined && revA.sourceCode === revB.sourceCode;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
        <Select
          label="对比版本 A"
          size="sm"
          value={revANum}
          onChange={(e) => onChangeA(e.target.value)}
        >
          {revisions.map((r) => (
            <option key={`a-${r.revision}`} value={String(r.revision)}>
              {formatRevisionOption(r)}
            </option>
          ))}
        </Select>
        <Button
          variant="ghost"
          size="sm"
          disabled={revisions.length < 2 || revANum === revBNum}
          onClick={onSwap}
        >
          ⇄ 交换
        </Button>
        <Select
          label="对比版本 B"
          size="sm"
          value={revBNum}
          onChange={(e) => onChangeB(e.target.value)}
        >
          {revisions.map((r) => (
            <option key={`b-${r.revision}`} value={String(r.revision)}>
              {formatRevisionOption(r)}
            </option>
          ))}
        </Select>
      </div>
      {isIdenticalSource ? (
        <Notice tone="info">所选两个版本源码完全一致，请切换其他版本对比。</Notice>
      ) : (
        <div
          style={{ maxHeight: "360px" }}
          className="overflow-auto rounded-md border border-line-muted"
        >
          <DiffViewer
            before={revisions.length === 1 ? "" : (revA?.sourceCode ?? "")}
            after={revB.sourceCode}
            language="javascript"
            mode="unified"
            label="脚本版本差异"
          />
        </div>
      )}
    </div>
  );
}

/** Tab 2: snapshot diff comparison via `DiffViewer` and one-click revision rollback. */
function FilterRevisionsTab({
  rule,
  revisions,
  loading,
  errorText,
  onReload,
  onRestored,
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

  const handleSwapVersions = () => {
    setRevANum(revBNum);
    setRevBNum(revANum);
  };

  const handleCompareRevision = (revision: number) => {
    const target = String(revision);
    const latest = revisions[0] ? String(revisions[0].revision) : "";
    setRevANum(target);
    if (revBNum === target && latest && latest !== target) {
      setRevBNum(latest);
    }
  };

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
      {revisions.length > 0 && (
        <RevisionDiffSection
          revisions={revisions}
          revANum={revANum}
          revBNum={revBNum}
          onChangeA={setRevANum}
          onChangeB={setRevBNum}
          onSwap={handleSwapVersions}
        />
      )}
      <RuledSection
        title="快照历史"
        count={revisions.length}
        level={3}
        info="纯本地 SQLite 快照，无需 Git；脚本连续报错 3 次将自动熔断并回滚。"
        actions={
          <TextAction busy={loading} onClick={() => void onReload()}>
            刷新
          </TextAction>
        }
      >
        {!loading && revisions.length === 0 ? (
          <Notice tone="info">暂无历史快照，保存源码后将自动记录。</Notice>
        ) : (
          <div className="divide-y divide-line-muted">
            {revisions.map((rev) => {
              const st = REVISION_STATUS_META[rev.status] ?? REVISION_STATUS_META.history;
              const revStr = String(rev.revision);
              const isLatestAndCurrentB =
                revStr === revBNum && revStr === String(revisions[0]?.revision ?? "");
              return (
                <ListRow
                  key={`${rev.ruleName}-v${rev.revision}`}
                  leading={<Dot tone={st.tone} />}
                  title={`v${rev.revision} · ${st.label}`}
                  description={formatRevisionDescription(rev) || undefined}
                  meta={<span className="font-mono">{rev.contentSha256.slice(0, 8)}</span>}
                  trailing={
                    <span className="inline-flex items-center gap-3">
                      <TextAction
                        disabled={revisions.length < 2 || isLatestAndCurrentB}
                        onClick={() => handleCompareRevision(rev.revision)}
                      >
                        对比
                      </TextAction>
                      <TextAction
                        busy={rollingBackRev === rev.revision}
                        disabled={rev.status === "active" || rollingBackRev !== null}
                        onClick={() => void handleRollback(rev.revision)}
                      >
                        回滚到此版本
                      </TextAction>
                    </span>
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
  open = true,
  rule,
  ruleName,
  initialTab,
  initialRevisions,
  defaultScopeKey,
  overview,
  onRestored,
  onClose,
  onTrippedChange,
}: FilterRevisionsDrawerProps) {
  const effectiveRule = useMemo<WorldHookFilterRule | null>(() => {
    if (rule) return rule;
    if (!ruleName) return null;
    return {
      name: ruleName,
      scopeKey: defaultScopeKey || "*",
      direction: "inbound",
      kind: "command",
      config: {},
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };
  }, [rule, ruleName, defaultScopeKey]);

  const defaultTab: FilterDrawerTab =
    initialTab ??
    (effectiveRule?.kind === "debounce" ? "dryrun" : initialRevisions ? "revisions" : "source");
  const [tab, setTab] = useState<FilterDrawerTab>(defaultTab);
  const [dryRunSignal, setDryRunSignal] = useState(0);
  const [revisions, setRevisions] = useState<WorldFilterRevisionRecord[]>(
    initialRevisions ? [...initialRevisions] : [],
  );
  const [loadingRevs, setLoadingRevs] = useState(!initialRevisions);
  const [revsError, setRevsError] = useState<string | null>(null);

  useEffect(() => {
    setTab(defaultTab);
    setDryRunSignal(0);
  }, [open, effectiveRule?.name, defaultTab]);

  const loadRevisions = useCallback(async () => {
    if (!effectiveRule || effectiveRule.kind !== "command") {
      setRevisions([]);
      setLoadingRevs(false);
      return;
    }
    setLoadingRevs(true);
    setRevsError(null);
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
    <Drawer
      open={open}
      side="right"
      title={effectiveRule.name}
      onClose={onClose}
      widthClass="max-w-2xl"
    >
      <div className="px-4 pt-2">
        <Tabs
          items={[
            { key: "source", label: "源码编辑" },
            { key: "revisions", label: "版本对比" },
            { key: "dryrun", label: "真实消息试跑" },
          ]}
          active={tab}
          onChange={(next) => {
            setDryRunSignal(0);
            setTab(next);
          }}
        />
      </div>
      <div className="p-4">
        {tab === "source" && (
          <FilterSourceTab
            rule={effectiveRule}
            onSaved={async () => {
              await loadRevisions();
              await onRestored();
            }}
            onSavedAndDryRun={() => {
              setTab("dryrun");
              setDryRunSignal((n) => n + 1);
            }}
          />
        )}
        {tab === "revisions" && (
          <FilterRevisionsTab
            rule={effectiveRule}
            revisions={revisions}
            loading={loadingRevs}
            errorText={revsError}
            onReload={loadRevisions}
            onRestored={onRestored}
          />
        )}
        {tab === "dryrun" && (
          <FilterDryRunPanel
            rule={effectiveRule}
            defaultScopeKey={defaultScopeKey}
            recentActivity={overview?.recentActivity ?? []}
            autoRunSignal={dryRunSignal}
          />
        )}
      </div>
    </Drawer>
  );
}
