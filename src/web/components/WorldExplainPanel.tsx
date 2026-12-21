/**
 * Pipeline View ("链路"):
 * - Wide-screen 2-column split:
 *   - Left `RuledSection("最近动态")`: noise-collapsed live activity feed driving the tracer.
 *   - Right `RuledSection("8 步消息链路")`: collapsible dry-run bar + Penguin native `StepLine`.
 */
import { useMemo, useState } from "react";
import {
  Button,
  ChoiceGroup,
  CollapsibleSection,
  Dot,
  EmptyState,
  GlyphIcon,
  ICONS,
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
  WorldExplainPipelineStep,
  WorldExplainPreset,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { explainWorldRouting } from "../api";
import { friendlyWorldError, WORLD_PLATFORM_META } from "../api-meta";
import { WorldPlatformIcon } from "./WorldPlatformIcon";
import {
  activityDotTone,
  collapseActivityStream,
  formatShortTime,
  IDLE_PIPELINE_STEPS,
  matchesStatusFilter,
  pickDefaultActivity,
  STEP_STATE_TAG,
  synthesizeStepsFromActivity,
  synthesizeStepsFromResponse,
  type ActivityStatusFilter,
  type CollapsedActivityItem,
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
  collapsedActivity,
  activePlatforms,
  statusFilter,
  platformFilter,
  selectedActivityId,
  onChangeStatus,
  onChangePlatform,
  onSelectActivity,
}: {
  collapsedActivity: readonly CollapsedActivityItem[];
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
    <RuledSection title="最近动态" count={collapsedActivity.length}>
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

      {collapsedActivity.length === 0 ? (
        <EmptyState title="暂无匹配动态" description="机器人收发消息或触发拦截后将在此显示。" />
      ) : (
        <div className="max-h-[460px] divide-y divide-line-muted overflow-y-auto">
          {collapsedActivity.map(({ entry, count }) => {
            const hasPlatform = Boolean(entry.platform && entry.platform in WORLD_PLATFORM_META);
            const desc = [entry.chatLabel, entry.detail].filter(Boolean).join(" · ");
            const timeLabel = formatShortTime(entry.at);
            const meta = count > 1 ? `${timeLabel} · ×${count}` : timeLabel;
            const leading =
              hasPlatform && entry.platform ? (
                <span className="relative inline-flex shrink-0 items-center">
                  <WorldPlatformIcon platform={entry.platform} size={15} />
                  <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-surface p-[1px]">
                    <Dot tone={activityDotTone(entry)} size="xs" />
                  </span>
                </span>
              ) : (
                <Dot tone={activityDotTone(entry)} />
              );
            return (
              <ListRow
                key={entry.id}
                leading={leading}
                title={entry.summary}
                description={desc || undefined}
                meta={meta}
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
    <div className="flex flex-wrap items-center gap-2 p-3">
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

type PipelineSourceChoice = { kind: "activity"; id: string } | { kind: "dryrun" } | null;

/** Pipeline view combining noise-collapsed live activity with the 8-step `StepLine` tracer. */
export function WorldExplainPanel({ overview, onOpenFilterDrawer }: WorldExplainPanelProps) {
  const [statusFilter, setStatusFilter] = useState<ActivityStatusFilter>("all");
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [sourceChoice, setSourceChoice] = useState<PipelineSourceChoice>(null);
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

  const collapsedActivity = useMemo(
    () =>
      collapseActivityStream(
        activities.filter(
          (entry) =>
            matchesStatusFilter(entry, statusFilter) &&
            (platformFilter === "all" || entry.platform === platformFilter),
        ),
      ),
    [activities, statusFilter, platformFilter],
  );

  const activeActivity = useMemo(() => {
    if (sourceChoice?.kind === "dryrun" && result) return null;
    if (sourceChoice?.kind === "activity") {
      const explicit = activities.find((a) => a.id === sourceChoice.id);
      if (explicit) return explicit;
    }
    return pickDefaultActivity(collapsedActivity) ?? activities[0] ?? null;
  }, [sourceChoice, result, activities, collapsedActivity]);

  const selectedScope = overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? null;

  const runExplain = async () => {
    setRunning(true);
    setError(null);
    setSourceChoice({ kind: "dryrun" });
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
    if (activeActivity) return synthesizeStepsFromActivity(activeActivity, overview);
    if (result) {
      return result.pipelineSteps?.length ? result.pipelineSteps : synthesizeStepsFromResponse(result);
    }
    return IDLE_PIPELINE_STEPS;
  }, [activeActivity, result, overview]);

  const stepLineItems = useMemo(
    () => toStepLineItems(activePipelineSteps, onOpenFilterDrawer),
    [activePipelineSteps, onOpenFilterDrawer],
  );

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(280px,38%)_minmax(0,1fr)]">
      <div className="min-w-0">
        <RecentActivitySection
          collapsedActivity={collapsedActivity}
          activePlatforms={activePlatforms}
          statusFilter={statusFilter}
          platformFilter={platformFilter}
          selectedActivityId={activeActivity?.id ?? null}
          onChangeStatus={setStatusFilter}
          onChangePlatform={setPlatformFilter}
          onSelectActivity={(id) => {
            setSourceChoice({ kind: "activity", id });
            setError(null);
          }}
        />
      </div>

      <div className="min-w-0 lg:border-l lg:border-line-muted lg:pl-5">
        <RuledSection
          title="8 步消息链路"
          info="点选左侧真实动态或展开模拟干跑，逐步查看每一关的处理结果"
          actions={
            sourceChoice?.kind === "dryrun" && collapsedActivity.length > 0 ? (
              <TextAction onClick={() => setSourceChoice(null)}>回到最新动态</TextAction>
            ) : undefined
          }
        >
          <CollapsibleSection
            leading={<GlyphIcon d={ICONS.sliders} size={13} className="text-fg-muted" />}
            title="模拟干跑"
            meta={sourceChoice?.kind === "dryrun" && result ? "当前展示模拟结果" : "模拟测试"}
            defaultOpen={false}
            className="mb-3"
          >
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
          </CollapsibleSection>
          {error && <div className="mb-3"><Notice tone="danger">{error}</Notice></div>}
          <StepLine label="8 步消息链路" steps={stepLineItems} />
        </RuledSection>
      </div>
    </div>
  );
}
