/**
 * Pipeline View ("链路"):
 * - Top `RuledSection("最近动态")`: filterable live activity feed (`ChoiceGroup` + `ListRow`).
 * - Bottom `RuledSection("8 步消息链路")`: compact dry-run simulator + Penguin native `StepLine`.
 */
import { useMemo, useState } from "react";
import {
  Button,
  ChoiceGroup,
  Dot,
  EmptyState,
  Input,
  ListRow,
  Notice,
  RuledSection,
  Select,
  StepLine,
  TextAction,
  type StepLineStep,
} from "@prismshadow/penguin-ui";
import type {
  WorldActivityEntry,
  WorldExplainPipelineStep,
  WorldExplainPreset,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { explainWorldRouting } from "../api";
import { friendlyWorldError, WORLD_PLATFORM_META } from "../api-meta";
import {
  activityDotTone,
  formatShortTime,
  IDLE_PIPELINE_STEPS,
  matchesStatusFilter,
  STEP_STATE_TAG,
  synthesizeStepsFromActivity,
  synthesizeStepsFromResponse,
  type ActivityStatusFilter,
} from "./explain-pipeline-helpers";

type ScenarioChoice = "plain_group" | "mention_group" | "channel_button";

const STATUS_FILTER_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "blocked", label: "已拦截" },
  { value: "error", label: "出错" },
  { value: "offline", label: "离线恢复" },
] as const;

const SCENARIO_OPTIONS = [
  { value: "plain_group", label: "群消息" },
  { value: "mention_group", label: "群内 @" },
  { value: "channel_button", label: "点击按钮" },
] as const;

export interface WorldExplainPanelProps {
  overview: WorldOverviewResponse;
  onOpenFilterDrawer?: (filterName: string) => void;
}

function toStepLineItems(
  steps: readonly WorldExplainPipelineStep[],
  onOpenFilterDrawer?: (filterName: string) => void,
): StepLineStep[] {
  return steps.map((step) => {
    const hasFact = Boolean(step.fact && step.fact.trim());
    const hasDetail = Boolean(step.detail && step.detail.trim() && step.detail !== step.fact);
    return {
      key: step.key,
      name: step.title,
      state: step.state,
      aside: STEP_STATE_TAG[step.state] ?? "",
      ...(hasFact || hasDetail || step.filterName
        ? {
            detail: (
              <div className="space-y-0.5 text-xs text-fg-muted [overflow-wrap:anywhere]">
                {hasFact && <div>{step.fact}</div>}
                {hasDetail && <div className="text-fg-subtle">{step.detail}</div>}
                {step.filterName && (
                  <div>
                    <TextAction onClick={() => onOpenFilterDrawer?.(step.filterName!)}>
                      打开脚本 {step.filterName}
                    </TextAction>
                  </div>
                )}
              </div>
            ),
          }
        : {}),
    };
  });
}

function RecentActivitySection({
  filteredActivity,
  activePlatforms,
  statusFilter,
  platformFilter,
  selectedActivityId,
  onChangeStatus,
  onChangePlatform,
  onSelectActivity,
}: {
  filteredActivity: readonly WorldActivityEntry[];
  activePlatforms: readonly WorldPlatform[];
  statusFilter: ActivityStatusFilter;
  platformFilter: string;
  selectedActivityId: string | null;
  onChangeStatus: (next: ActivityStatusFilter) => void;
  onChangePlatform: (next: string) => void;
  onSelectActivity: (id: string) => void;
}) {
  const platformOptions = useMemo(
    () => [
      { value: "all", label: "全部平台" },
      ...activePlatforms.map((p) => ({
        value: p,
        label: WORLD_PLATFORM_META[p]?.label ?? p,
      })),
    ],
    [activePlatforms],
  );

  return (
    <RuledSection title="最近动态" count={filteredActivity.length}>
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="按状态筛选动态"
          value={statusFilter}
          onChange={(v) => onChangeStatus(v as ActivityStatusFilter)}
          options={STATUS_FILTER_OPTIONS}
        />
        {activePlatforms.length > 1 && (
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="按平台筛选动态"
            value={platformFilter}
            onChange={onChangePlatform}
            options={platformOptions}
          />
        )}
      </div>

      {filteredActivity.length === 0 ? (
        <EmptyState title="暂无匹配动态" description="机器人收发消息或触发拦截后将在此显示。" />
      ) : (
        <div className="max-h-56 divide-y divide-line-muted overflow-y-auto">
          {filteredActivity.map((entry) => {
            const pLabel = entry.platform ? WORLD_PLATFORM_META[entry.platform]?.label : undefined;
            const desc = [pLabel, entry.chatLabel, entry.detail].filter(Boolean).join(" · ");
            return (
              <ListRow
                key={entry.id}
                leading={<Dot tone={activityDotTone(entry)} />}
                title={entry.summary}
                description={desc || undefined}
                meta={formatShortTime(entry.at)}
                marked={selectedActivityId === entry.id}
                onClick={() => onSelectActivity(entry.id)}
              />
            );
          })}
        </div>
      )}
    </RuledSection>
  );
}

function PipelineControlsBar({
  scopes,
  selectedScopeKey,
  scenario,
  customText,
  running,
  onSelectScope,
  onChangeScenario,
  onChangeText,
  onRun,
}: {
  scopes: WorldOverviewResponse["scopes"];
  selectedScopeKey: string;
  scenario: ScenarioChoice;
  customText: string;
  running: boolean;
  onSelectScope: (next: string) => void;
  onChangeScenario: (next: ScenarioChoice) => void;
  onChangeText: (next: string) => void;
  onRun: () => void;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <div className="min-w-[140px] max-w-[220px] flex-1">
        <Select size="sm" aria-label="选择空间" value={selectedScopeKey} onChange={(e) => onSelectScope(e.target.value)}>
          <option value="">全部空间</option>
          {scopes.map((s) => (
            <option key={s.scopeKey} value={s.scopeKey}>
              [{s.platformLabel}] {s.chatLabel}
              {s.topicLabel ? ` / ${s.topicLabel}` : ""}
            </option>
          ))}
        </Select>
      </div>
      <ChoiceGroup
        shape="chip"
        size="sm"
        aria-label="模拟场景"
        value={scenario}
        onChange={(v) => onChangeScenario(v as ScenarioChoice)}
        options={SCENARIO_OPTIONS}
      />
      <div className="min-w-[160px] flex-1">
        <Input
          size="sm"
          aria-label="消息正文"
          value={customText}
          onChange={(e) => onChangeText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !running) onRun();
          }}
          placeholder="输入模拟消息正文（可选）"
        />
      </div>
      <Button variant="primary" size="sm" disabled={running} onClick={onRun}>
        {running ? "模拟中…" : "模拟"}
      </Button>
    </div>
  );
}

/** Pipeline view combining live activity filtering with the 8-step `StepLine` tracer. */
export function WorldExplainPanel({ overview, onOpenFilterDrawer }: WorldExplainPanelProps) {
  const [statusFilter, setStatusFilter] = useState<ActivityStatusFilter>("all");
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [selectedActivityId, setSelectedActivityId] = useState<string | null>(null);
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(overview.scopes[0]?.scopeKey ?? "");
  const [scenario, setScenario] = useState<ScenarioChoice>("mention_group");
  const [customText, setCustomText] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<WorldExplainResponse | null>(null);

  const activities = overview.recentActivity ?? [];
  const activePlatforms = useMemo(() => {
    const set = new Set<WorldPlatform>();
    for (const b of overview.bots) set.add(b.platform);
    for (const s of overview.scopes) set.add(s.platform);
    for (const a of activities) if (a.platform) set.add(a.platform);
    return [...set];
  }, [overview.bots, overview.scopes, activities]);

  const filteredActivity = useMemo(
    () =>
      activities.filter(
        (entry) =>
          matchesStatusFilter(entry, statusFilter) &&
          (platformFilter === "all" || entry.platform === platformFilter),
      ),
    [activities, statusFilter, platformFilter],
  );
  const selectedActivity = useMemo(
    () => activities.find((a) => a.id === selectedActivityId) ?? null,
    [activities, selectedActivityId],
  );
  const selectedScope = overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? null;

  const runExplain = async () => {
    setRunning(true);
    setError(null);
    setSelectedActivityId(null);
    try {
      const preset: WorldExplainPreset = scenario;
      const effectivePlatform = selectedScope?.platform ?? overview.bots[0]?.platform ?? "discord";
      setResult(
        await explainWorldRouting({
          preset,
          ...(selectedScope ? { scopeKey: selectedScope.scopeKey } : {}),
          platform: effectivePlatform,
          ...(customText.trim() !== "" ? { text: customText.trim() } : {}),
        }),
      );
    } catch (err) {
      setError(friendlyWorldError(err, "模拟链路执行失败，请稍后重试。"));
    } finally {
      setRunning(false);
    }
  };

  const activePipelineSteps = useMemo<readonly WorldExplainPipelineStep[]>(() => {
    if (selectedActivity) return synthesizeStepsFromActivity(selectedActivity, overview);
    if (result) {
      return result.pipelineSteps?.length ? result.pipelineSteps : synthesizeStepsFromResponse(result);
    }
    return IDLE_PIPELINE_STEPS;
  }, [selectedActivity, result, overview]);

  const stepLineItems = useMemo(
    () => toStepLineItems(activePipelineSteps, onOpenFilterDrawer),
    [activePipelineSteps, onOpenFilterDrawer],
  );

  return (
    <div className="space-y-5">
      <RecentActivitySection
        filteredActivity={filteredActivity}
        activePlatforms={activePlatforms}
        statusFilter={statusFilter}
        platformFilter={platformFilter}
        selectedActivityId={selectedActivityId}
        onChangeStatus={setStatusFilter}
        onChangePlatform={setPlatformFilter}
        onSelectActivity={(id) => {
          setSelectedActivityId(id);
          setError(null);
        }}
      />

      <RuledSection title="8 步消息链路" info="输入模拟消息或点选上方真实动态，逐步查看每一关的处理结果">
        <PipelineControlsBar
          scopes={overview.scopes}
          selectedScopeKey={selectedScopeKey}
          scenario={scenario}
          customText={customText}
          running={running}
          onSelectScope={setSelectedScopeKey}
          onChangeScenario={setScenario}
          onChangeText={setCustomText}
          onRun={() => void runExplain()}
        />
        {error && <div className="mb-3"><Notice tone="danger">{error}</Notice></div>}
        <StepLine label="8 步消息链路" steps={stepLineItems} />
      </RuledSection>
    </div>
  );
}
