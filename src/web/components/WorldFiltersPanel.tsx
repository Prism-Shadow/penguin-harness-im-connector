/**
 * Dual-Direction Hook Filters Panel ("双向过滤脚本（被动收 / 发）"):
 * Renders "被动接收脚本（进 AI 前）" & "被动发送脚本（发出前）" subsections,
 * one-click "开启防连发合批 (4秒)", and the collapsible `FilterRuleForm`.
 */
import { useMemo, useState } from "react";
import { Badge, Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldBindingRecord,
  type WorldHookFilterRule,
} from "../../shared/vocabulary.js";
import {
  deleteWorldFilter,
  upsertWorldFilter,
  type UpsertWorldFilterInput,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import { FilterRuleForm } from "./FilterRuleForm";

/** Formats a debounce rule's `windowMs` config into a compact Chinese badge label. */
function formatDebounceWindowLabel(config?: Record<string, unknown>): string | null {
  const ms = typeof config?.windowMs === "number" ? config.windowMs : undefined;
  if (!ms || ms <= 0) return null;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}秒合批`;
  return `${ms}ms`;
}

/** Renders a single passive inbound or outbound filter rule row with metadata badges and remove button. */
function FilterRuleRow({
  rule,
  disabled,
  onDelete,
}: {
  rule: WorldHookFilterRule;
  disabled: boolean;
  onDelete: (name: string) => void;
}) {
  const direction = normalizeWorldHookFilterDirection(rule.direction);
  const windowLabel = rule.kind === "debounce" ? formatDebounceWindowLabel(rule.config) : null;
  const isFailClosed = rule.onError !== "dispatch" && rule.onError !== "send";
  const commandPreview =
    rule.kind === "command" && typeof rule.config?.command === "string"
      ? [
          rule.config.command,
          ...(Array.isArray(rule.config.args) ? rule.config.args.map(String) : []),
        ]
          .join(" ")
          .trim()
      : null;
  const timeoutMs =
    rule.kind === "command" && typeof rule.config?.timeoutMs === "number"
      ? rule.config.timeoutMs
      : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={direction === "outbound" ? "attention" : "info"} size="sm">
            {direction === "outbound" ? "被动发送" : "被动接收"}
          </Badge>
          <span className="font-medium text-fg">{rule.name}</span>
          <Badge tone={rule.kind === "debounce" ? "info" : "neutral"} size="sm">
            {rule.kind === "debounce" ? "连发防抖" : "自定义脚本"}
          </Badge>
          {windowLabel && (
            <Badge tone="neutral" size="sm">
              {windowLabel}
            </Badge>
          )}
          <Badge tone={rule.bindingName ? "info" : "neutral"} size="sm">
            {rule.bindingName ? `绑定专属：${rule.bindingName}` : `空间/通配：${rule.scopeKey}`}
          </Badge>
          {isFailClosed ? (
            <Badge tone="success" size="sm">
              异常默认拦截
            </Badge>
          ) : (
            <Badge tone="attention" size="sm">
              {rule.onError === "send" ? "异常仍发出" : "异常仍放行"}
            </Badge>
          )}
          <Badge tone={rule.enabled ? "success" : "neutral"} size="sm">
            {rule.enabled ? "已启用" : "已暂停"}
          </Badge>
        </div>
        {(commandPreview || rule.bindingName) && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
            {commandPreview && (
              <span className="truncate font-mono">
                脚本：{commandPreview}
                {timeoutMs ? ` (${timeoutMs}ms)` : ""}
              </span>
            )}
            {rule.bindingName && (
              <span className="truncate font-mono">作用范围：{rule.scopeKey}</span>
            )}
          </div>
        )}
      </div>
      <Button variant="secondary" size="sm" disabled={disabled} onClick={() => onDelete(rule.name)}>
        移除
      </Button>
    </div>
  );
}

/** Renders one directional subsection (inbound or outbound) with empty-state guidance. */
function FilterDirectionSubsection({
  title,
  description,
  emptyHint,
  badgeTone,
  rules,
  disabled,
  onDelete,
}: {
  title: string;
  description: string;
  emptyHint: string;
  badgeTone: "info" | "attention";
  rules: readonly WorldHookFilterRule[];
  disabled: boolean;
  onDelete: (name: string) => void;
}) {
  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/60 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-fg">{title}</span>
        {rules.length > 0 && (
          <Badge tone={badgeTone} size="sm">
            {rules.length} 条
          </Badge>
        )}
      </div>
      <div className="text-[11px] leading-relaxed text-fg-muted">{description}</div>
      {rules.length > 0 ? (
        <div className="space-y-1.5">
          {rules.map((rule) => (
            <FilterRuleRow key={rule.name} rule={rule} disabled={disabled} onDelete={onDelete} />
          ))}
        </div>
      ) : (
        <div className="rounded-md border border-dashed border-line/70 px-2 py-1.5 text-[11px] text-fg-muted">
          {emptyHint}
        </div>
      )}
    </div>
  );
}

/** Props for `WorldFiltersPanel`. */
export interface WorldFiltersPanelProps {
  filters: readonly WorldHookFilterRule[];
  bindings: readonly WorldBindingRecord[];
  selectedScopeKey: string | null;
  busy: boolean;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

/** Panel listing passive inbound/outbound filter scripts with quick debounce enable and creation form. */
export function WorldFiltersPanel({
  filters,
  bindings,
  selectedScopeKey,
  busy,
  onUpsertFilter,
  onDeleteFilter,
  onRefresh,
}: WorldFiltersPanelProps) {
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterFormOpen, setFilterFormOpen] = useState(false);

  const inboundHookFilters = useMemo(
    () => filters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "inbound"),
    [filters],
  );
  const outboundHookFilters = useMemo(
    () => filters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "outbound"),
    [filters],
  );

  const handleSaveRule = async (input: UpsertWorldFilterInput) => {
    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess(
          input.kind === "debounce"
            ? "已开启防连发合批 (4秒)"
            : input.direction === "outbound"
              ? `已保存被动发送脚本「${input.name}」`
              : `已保存被动接收脚本「${input.name}」`,
        );
        await onRefresh();
      }
      setFilterFormOpen(false);
    } catch (err) {
      if (!onUpsertFilter) {
        toastError(friendlyWorldError(err, "保存过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setFilterBusy(true);
    try {
      if (onDeleteFilter) {
        await onDeleteFilter(name);
      } else {
        await deleteWorldFilter(name);
        toastSuccess(`已移除过滤规则「${name}」`);
        await onRefresh();
      }
    } catch (err) {
      if (!onDeleteFilter) {
        toastError(friendlyWorldError(err, "移除过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const controlsDisabled = busy || filterBusy;

  return (
    <div className="space-y-2.5 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">双向过滤脚本（被动收 / 发）</span>
          {filters.length > 0 && (
            <Badge tone="info" size="sm">
              {filters.length} 条规则
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={controlsDisabled}
            onClick={() =>
              void handleSaveRule({
                name: "default-debounce",
                scopeKey: selectedScopeKey || "*",
                kind: "debounce",
                config: { windowMs: 4000 },
              })
            }
          >
            开启防连发合批 (4秒)
          </Button>
          <Button
            variant={filterFormOpen ? "primary" : "secondary"}
            size="sm"
            aria-expanded={filterFormOpen}
            disabled={controlsDisabled}
            onClick={() => setFilterFormOpen((v) => !v)}
          >
            {filterFormOpen ? "收起表单" : "+ 新增过滤规则"}
          </Button>
        </div>
      </div>

      {filterFormOpen && (
        <FilterRuleForm
          bindings={bindings}
          defaultScopeKey={selectedScopeKey || "*"}
          busy={controlsDisabled}
          onSubmit={handleSaveRule}
          onCancel={() => setFilterFormOpen(false)}
          onRefresh={onRefresh}
        />
      )}

      <FilterDirectionSubsection
        title="被动接收脚本（进 AI 前）"
        description="决定群消息是否唤醒 AI，可配防抖合批或自定义脚本（如 30% 概率触发）"
        emptyHint="暂未配置被动接收脚本；需要把连发消息自动合并后再唤醒 AI，点上方「开启防连发合批 (4秒)」或「+ 新增过滤规则」。"
        badgeTone="info"
        rules={inboundHookFilters}
        disabled={controlsDisabled}
        onDelete={(name) => void handleDeleteFilter(name)}
      />

      <FilterDirectionSubsection
        title="被动发送脚本（发出前）"
        description="在自动回复发出前拦截或改写内容（如内网 IP 打码、屏蔽内部草稿；脚本异常默认安全拦截不发）"
        emptyHint="暂未配置被动发送脚本；如需发出前脱敏或拦截草稿，点上方「+ 新增过滤规则」并选择「被动发送（发出前）」。"
        badgeTone="attention"
        rules={outboundHookFilters}
        disabled={controlsDisabled}
        onDelete={(name) => void handleDeleteFilter(name)}
      />

      <div className="text-[11px] leading-relaxed text-fg-muted">
        提示：也可在终端执行{" "}
        <code className="rounded bg-surface px-1 font-mono text-fg">penguin world filter set</code>
        （支持 <code className="font-mono text-fg">--direction inbound|outbound</code> 与{" "}
        <code className="font-mono text-fg">--binding</code>）挂载自定义过滤脚本。
      </div>
    </div>
  );
}
