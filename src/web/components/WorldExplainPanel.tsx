/**
 * Pipeline View ("链路"):
 * Full-height Penguin native `SplitPane` (narrow-responsive):
 * - Left pane: compact single-row filter bar + real message activity stream (transport heartbeats
 *   separated into their own "连接日志" filter so they never drown out real routing events).
 * - Right pane: honest contextual inspector — 8-step `StepLine` + collapsible "模拟干跑" for
 *   message events, or honest "连接事件详情" (`KeyValue`) for transport logs (zero fake steps).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CollapsibleSection,
  GlyphIcon,
  ICONS,
  Notice,
  RuledSection,
  SplitPane,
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
import { friendlyWorldError } from "../api-meta";
import {
  ActivityStreamPane,
  PipelineControlsBar,
  TransportDetailPane,
  type ExplainScenarioChoice,
} from "./ExplainActivityPane";
import {
  collapseActivityStream,
  countActivityBuckets,
  IDLE_PIPELINE_STEPS,
  isTransportActivity,
  matchesSessionScopes,
  matchesViewFilter,
  pickDefaultMessageActivity,
  STEP_STATE_TAG,
  synthesizeStepsFromActivity,
  synthesizeStepsFromResponse,
  type ActivityViewFilter,
  type CollapsedActivityItem,
} from "./explain-pipeline-helpers";

type PipelineSourceChoice = { kind: "activity"; id: string } | { kind: "dryrun" } | null;

const DEFAULT_PANE_WIDTH_PX = 310;
const NARROW_BREAKPOINT_PX = 680;

export interface WorldExplainPanelProps {
  overview: WorldOverviewResponse;
  currentSessionId?: string;
  selectedScopeKey?: string | null;
  onOpenFilterDrawer?: (filterName: string) => void;
  onOpenExtensionDrawer?: (extensionName: string) => void;
}

function useContainerNarrow(ref: React.RefObject<HTMLDivElement | null>): boolean {
  const [isNarrow, setIsNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = (w: number) => setIsNarrow(w > 0 && w < NARROW_BREAKPOINT_PX);
    sync(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number") sync(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return isNarrow;
}

export function toStepLineItems(
  steps: readonly WorldExplainPipelineStep[],
  onOpenFilterDrawer?: (filterName: string) => void,
  onOpenExtensionDrawer?: (extensionName: string) => void,
): StepLineStep[] {
  return steps.map((step) => {
    const hasFact = Boolean(step.fact && step.fact.trim());
    const hasDetail = Boolean(step.detail && step.detail.trim() && step.detail !== step.fact);
    return {
      key: step.key,
      name: step.title,
      state: step.state,
      aside: STEP_STATE_TAG[step.state] ?? "",
      ...(hasFact || hasDetail || step.filterName || step.extensionName
        ? {
            detail: (
              <div className="space-y-1 text-xs text-fg-muted">
                {hasFact && <div>{step.fact}</div>}
                {hasDetail && <div className="text-fg-subtle">{step.detail}</div>}
                {step.filterName && (
                  <div>
                    <TextAction onClick={() => onOpenFilterDrawer?.(step.filterName!)}>
                      打开脚本 {step.filterName}
                    </TextAction>
                  </div>
                )}
                {step.extensionName && (
                  <div>
                    <TextAction onClick={() => onOpenExtensionDrawer?.(step.extensionName!)}>
                      查看扩展 →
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

/** Pipeline view with full-height Penguin `SplitPane`, separated transport logs, and honest 8-step tracer. */
export function WorldExplainPanel({
  overview,
  currentSessionId,
  selectedScopeKey: initialScopeKey,
  onOpenFilterDrawer,
  onOpenExtensionDrawer,
}: WorldExplainPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isNarrow = useContainerNarrow(containerRef);
  const [paneWidth, setPaneWidth] = useState(DEFAULT_PANE_WIDTH_PX);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);

  const [viewFilter, setViewFilter] = useState<ActivityViewFilter>("messages");
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [onlyCurrentSession, setOnlyCurrentSession] = useState(false);
  const [sourceChoice, setSourceChoice] = useState<PipelineSourceChoice>(null);

  const currentSessionScopeKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!currentSessionId) return keys;
    for (const b of overview.bindings ?? []) {
      if (b.sessionId === currentSessionId) keys.add(b.scopeKey);
    }
    for (const s of overview.scopes ?? []) {
      if (s.boundSessionIds.includes(currentSessionId)) keys.add(s.scopeKey);
    }
    return keys;
  }, [overview.bindings, overview.scopes, currentSessionId]);

  const defaultDryRunScope =
    initialScopeKey ??
    overview.scopes.find((s) => currentSessionScopeKeys.has(s.scopeKey))?.scopeKey ??
    overview.scopes[0]?.scopeKey ??
    "";
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(defaultDryRunScope);
  const [scenario, setScenario] = useState<ExplainScenarioChoice>("mention_group");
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

  const baseScopedActivities = useMemo(
    () =>
      activities.filter(
        (entry) =>
          (platformFilter === "all" || entry.platform === platformFilter) &&
          (!onlyCurrentSession ||
            matchesSessionScopes(entry, currentSessionId, currentSessionScopeKeys)),
      ),
    [activities, platformFilter, onlyCurrentSession, currentSessionId, currentSessionScopeKeys],
  );

  const bucketCounts = useMemo(
    () => countActivityBuckets(baseScopedActivities),
    [baseScopedActivities],
  );

  const collapsedActivity = useMemo(
    () =>
      collapseActivityStream(
        baseScopedActivities.filter((entry) => matchesViewFilter(entry, viewFilter)),
      ),
    [baseScopedActivities, viewFilter],
  );

  const activeItem = useMemo<CollapsedActivityItem | null>(() => {
    if (sourceChoice?.kind === "dryrun") return null;
    if (sourceChoice?.kind === "activity") {
      const explicit = collapsedActivity.find((item) => item.entry.id === sourceChoice.id);
      if (explicit) return explicit;
    }
    if (viewFilter === "transport") return collapsedActivity[0] ?? null;
    const msg = pickDefaultMessageActivity(collapsedActivity);
    return msg ? (collapsedActivity.find((i) => i.entry.id === msg.id) ?? null) : null;
  }, [sourceChoice, collapsedActivity, viewFilter]);

  const activeActivity = activeItem?.entry ?? null;
  const selectedScope = overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? null;

  const runExplain = async (override?: { scopeKey?: string; platform?: WorldPlatform }) => {
    setRunning(true);
    setError(null);
    setSourceChoice({ kind: "dryrun" });
    setMobileShowDetail(true);
    try {
      const preset: WorldExplainPreset = scenario;
      const targetScopeKey = override?.scopeKey ?? selectedScope?.scopeKey;
      const effectivePlatform =
        override?.platform ?? selectedScope?.platform ?? overview.bots[0]?.platform ?? "discord";
      setResult(
        await explainWorldRouting({
          preset,
          ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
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
    if (sourceChoice?.kind === "dryrun" && result) {
      return result.pipelineSteps?.length ? result.pipelineSteps : synthesizeStepsFromResponse(result);
    }
    if (activeActivity && !isTransportActivity(activeActivity)) {
      return synthesizeStepsFromActivity(activeActivity, overview);
    }
    if (result) {
      return result.pipelineSteps?.length ? result.pipelineSteps : synthesizeStepsFromResponse(result);
    }
    return IDLE_PIPELINE_STEPS;
  }, [sourceChoice, activeActivity, result, overview]);

  const stepLineItems = useMemo(
    () => toStepLineItems(activePipelineSteps, onOpenFilterDrawer, onOpenExtensionDrawer),
    [activePipelineSteps, onOpenFilterDrawer, onOpenExtensionDrawer],
  );

  const showingTransport = Boolean(
    sourceChoice?.kind !== "dryrun" && activeActivity && isTransportActivity(activeActivity),
  );
  const dryRunOpenByDefault = !activeActivity || result !== null;

  const leftPane = (
    <ActivityStreamPane
      collapsedActivity={collapsedActivity}
      bucketCounts={bucketCounts}
      activePlatforms={activePlatforms}
      viewFilter={viewFilter}
      platformFilter={platformFilter}
      onlyCurrentSession={onlyCurrentSession}
      hasCurrentSessionScopes={currentSessionScopeKeys.size > 0}
      selectedActivityId={activeActivity?.id ?? null}
      onChangeView={(next) => {
        setViewFilter(next);
        setSourceChoice(null);
      }}
      onChangePlatform={setPlatformFilter}
      onToggleCurrentSession={() => setOnlyCurrentSession((v) => !v)}
      onSelectActivity={(id) => {
        setSourceChoice({ kind: "activity", id });
        setError(null);
        setMobileShowDetail(true);
      }}
    />
  );

  const rightPane = (
    <div className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
      {isNarrow && (
        <div className="mb-3 border-b border-line pb-2 text-xs">
          <TextAction onClick={() => setMobileShowDetail(false)}>← 返回动态列表</TextAction>
        </div>
      )}

      {showingTransport && activeActivity ? (
        <TransportDetailPane
          entry={activeActivity}
          count={activeItem?.count ?? 1}
          overview={overview}
          onSwitchToDryRun={() => {
            setViewFilter("messages");
            setSourceChoice({ kind: "dryrun" });
          }}
        />
      ) : (
        <RuledSection
          title="8 步消息链路"
          info="选中左侧真实消息动态或展开「模拟干跑」，逐步查看每一关的放行与拦截结果。"
          actions={
            <div className="flex items-center gap-2">
              {activeActivity?.scopeKey && sourceChoice?.kind !== "dryrun" && (
                <TextAction
                  onClick={() => {
                    setSelectedScopeKey(activeActivity.scopeKey!);
                    void runExplain({
                      scopeKey: activeActivity.scopeKey,
                      platform: activeActivity.platform,
                    });
                  }}
                >
                  复跑规则诊断
                </TextAction>
              )}
              {sourceChoice?.kind === "dryrun" && bucketCounts.messages > 0 && (
                <TextAction onClick={() => setSourceChoice(null)}>回到真实动态</TextAction>
              )}
            </div>
          }
        >
          <CollapsibleSection
            leading={<GlyphIcon d={ICONS.sliders} size={13} className="text-fg-muted" />}
            title="模拟干跑"
            meta={result ? "已返回真实引擎判定" : "不发群消息，空跑规则测试"}
            defaultOpen={dryRunOpenByDefault}
            className="mb-4"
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
          {error && (
            <div className="mb-3">
              <Notice tone="danger">{error}</Notice>
            </div>
          )}
          <StepLine label="8 步消息链路" steps={stepLineItems} />
        </RuledSection>
      )}
    </div>
  );

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {isNarrow ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-line">
          {mobileShowDetail ? rightPane : leftPane}
        </div>
      ) : (
        <div className="flex min-h-0 w-full flex-1 overflow-hidden border-t border-line">
          <SplitPane
            size={paneWidth}
            min={250}
            max={420}
            onResize={setPaneWidth}
            label="调整动态列表宽度"
            first={leftPane}
            second={rightPane}
            className="h-full min-h-0 w-full"
          />
        </div>
      )}
    </div>
  );
}
