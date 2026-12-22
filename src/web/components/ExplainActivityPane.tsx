/**
 * Presentational panes for `WorldExplainPanel` ("链路"):
 * - `ActivityStreamPane`: left-column compact filter bar + noise-separated event stream
 * - `PipelineControlsBar`: collapsible dry-run form targeting `/api/world/explain`
 * - `TransportDetailPane`: honest connection-event inspector (never fakes 8 message steps)
 */
import {
  Button,
  ChoiceGroup,
  Count,
  Dot,
  EmptyState,
  EntityHeader,
  Input,
  KeyValue,
  KeyValueRow,
  ListRow,
  RuledSection,
  Select,
} from "@prismshadow/penguin-ui";
import type {
  WorldActivityEntry,
  WorldOverviewResponse,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { WORLD_PLATFORM_META } from "../api-meta";
import { WorldPlatformIcon } from "./WorldPlatformIcon";
import {
  activityDotTone,
  buildTransportEventDetail,
  formatShortTime,
  type ActivityViewFilter,
  type CollapsedActivityItem,
} from "./explain-pipeline-helpers";

export type ExplainScenarioChoice = "plain_group" | "mention_group" | "channel_button";

const SCENARIO_OPTIONS = [
  { value: "plain_group", label: "群消息" },
  { value: "mention_group", label: "群内 @" },
  { value: "channel_button", label: "点击按钮" },
] as const;

export function ActivityStreamPane({
  collapsedActivity,
  bucketCounts,
  activePlatforms,
  viewFilter,
  platformFilter,
  onlyCurrentSession,
  hasCurrentSessionScopes,
  selectedActivityId,
  onChangeView,
  onChangePlatform,
  onToggleCurrentSession,
  onSelectActivity,
}: {
  collapsedActivity: readonly CollapsedActivityItem[];
  bucketCounts: Record<ActivityViewFilter, number>;
  activePlatforms: readonly WorldPlatform[];
  viewFilter: ActivityViewFilter;
  platformFilter: string;
  onlyCurrentSession: boolean;
  hasCurrentSessionScopes: boolean;
  selectedActivityId: string | null;
  onChangeView: (next: ActivityViewFilter) => void;
  onChangePlatform: (next: string) => void;
  onToggleCurrentSession: () => void;
  onSelectActivity: (id: string) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 space-y-2 border-b border-line-muted px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
            <span>最近动态</span>
            <Count n={collapsedActivity.length} />
          </div>
          {hasCurrentSessionScopes && (
            <button
              type="button"
              aria-pressed={onlyCurrentSession}
              onClick={onToggleCurrentSession}
              className={`rounded-md border px-2 py-0.5 text-xs transition-colors duration-150 ${
                onlyCurrentSession
                  ? "border-line-emphasis bg-surface-muted font-medium text-fg"
                  : "border-line-muted text-fg-muted hover:text-fg"
              }`}
            >
              仅看当前对话
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Select
              size="sm"
              aria-label="筛选动态类型"
              value={viewFilter}
              onChange={(e) => onChangeView(e.target.value as ActivityViewFilter)}
            >
              <option value="messages">消息动态 ({bucketCounts.messages})</option>
              <option value="extension">扩展/指令 ({bucketCounts.extension})</option>
              <option value="blocked">已拦截 ({bucketCounts.blocked})</option>
              <option value="error">出错 ({bucketCounts.error})</option>
              <option value="transport">连接日志 ({bucketCounts.transport})</option>
            </Select>
          </div>
          {activePlatforms.length > 1 && (
            <div className="min-w-0 flex-1">
              <Select
                size="sm"
                aria-label="按平台筛选动态"
                value={platformFilter}
                onChange={(e) => onChangePlatform(e.target.value)}
              >
                <option value="all">全部平台</option>
                {activePlatforms.map((p) => (
                  <option key={p} value={p}>
                    {WORLD_PLATFORM_META[p]?.label ?? p}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {collapsedActivity.length === 0 ? (
          <div className="p-4">
            <EmptyState
              title={viewFilter === "transport" ? "暂无连接日志" : "暂无消息流转记录"}
              description={
                viewFilter === "messages"
                  ? "收到群消息、命中过滤或发回回复后将在此显示；可在右侧展开「模拟干跑」直接测试规则。"
                  : "当前筛选条件下暂无匹配记录。"
              }
              action={
                viewFilter === "messages" && bucketCounts.transport > 0 ? (
                  <Button variant="secondary" size="sm" onClick={() => onChangeView("transport")}>
                    查看连接日志 ({bucketCounts.transport})
                  </Button>
                ) : onlyCurrentSession ? (
                  <Button variant="secondary" size="sm" onClick={onToggleCurrentSession}>
                    查看全部对话动态
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="divide-y divide-line-muted">
            {collapsedActivity.map(({ entry, count }) => {
              const hasPlatform = Boolean(entry.platform && entry.platform in WORLD_PLATFORM_META);
              const desc = [entry.chatLabel, entry.detail].filter(Boolean).join(" · ");
              const timeLabel = formatShortTime(entry.at);
              const meta = count > 1 ? `${timeLabel} · ×${count}` : timeLabel;
              const leading =
                hasPlatform && entry.platform ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    <Dot tone={activityDotTone(entry)} size="xs" />
                    <WorldPlatformIcon platform={entry.platform} size={15} />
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
      </div>
    </div>
  );
}

export function PipelineControlsBar({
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
  scenario: ExplainScenarioChoice;
  customText: string;
  running: boolean;
  onSelectScope: (next: string) => void;
  onChangeScenario: (next: ExplainScenarioChoice) => void;
  onChangeText: (next: string) => void;
  onRun: () => void;
}) {
  return (
    <div className="space-y-2 p-3">
      <Select
        size="sm"
        aria-label="选择空间"
        value={selectedScopeKey}
        onChange={(e) => onSelectScope(e.target.value)}
      >
        <option value="">全部空间</option>
        {scopes.map((s) => (
          <option key={s.scopeKey} value={s.scopeKey}>
            [{s.platformLabel}] {s.chatLabel}
            {s.topicLabel ? ` / ${s.topicLabel}` : ""}
          </option>
        ))}
      </Select>
      <div className="flex flex-wrap items-center gap-2">
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="模拟场景"
          value={scenario}
          onChange={(v) => onChangeScenario(v as ExplainScenarioChoice)}
          options={SCENARIO_OPTIONS}
        />
      </div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            size="sm"
            aria-label="消息正文"
            value={customText}
            onChange={(e) => onChangeText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !running) onRun();
            }}
            placeholder="输入模拟消息正文（可选，按 Enter 执行）"
          />
        </div>
        <Button variant="primary" size="sm" disabled={running} onClick={onRun}>
          {running ? "模拟中…" : "模拟"}
        </Button>
      </div>
    </div>
  );
}

export function TransportDetailPane({
  entry,
  count,
  overview,
  onSwitchToDryRun,
}: {
  entry: WorldActivityEntry;
  count: number;
  overview: WorldOverviewResponse;
  onSwitchToDryRun: () => void;
}) {
  const info = buildTransportEventDetail(entry, overview);
  return (
    <div className="space-y-4">
      <EntityHeader
        media={entry.platform ? <WorldPlatformIcon platform={entry.platform} size={24} /> : undefined}
        name={info.botLabel}
        level={2}
        meta={
          <>
            <Dot tone={info.liveTone} />
            <span>
              {info.platformLabel} · 当前状态：{info.liveStatusLabel}
            </span>
          </>
        }
        actions={
          <Button variant="secondary" size="sm" onClick={onSwitchToDryRun}>
            模拟消息链路
          </Button>
        }
      />

      <RuledSection
        title="连接事件详情"
        level={3}
        info="连接状态变化由长连接层维护，不经过 8 步消息路由链路。"
      >
        <KeyValue>
          <KeyValueRow label="事件摘要">{info.summary}</KeyValueRow>
          <KeyValueRow label="发生时间">
            {count > 1 ? `${info.timeLabel}（连续合并 ${count} 次）` : info.timeLabel}
          </KeyValueRow>
          {info.detail && <KeyValueRow label="原始详情">{info.detail}</KeyValueRow>}
          <KeyValueRow label="排查建议">{info.advice}</KeyValueRow>
        </KeyValue>
      </RuledSection>
    </div>
  );
}
