/**
 * Sub-components for `FilterRuleForm`:
 * - `FilterPresetPicker`: zero-code one-click preset templates with script path copy notice.
 * - `FilterCustomFields`: direction, name, binding/scope selector, kind, onError, and command/debounce inputs.
 */
import { Badge, Button, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldInboundFilterKind,
} from "../../shared/vocabulary.js";
import type { WorldFilterPresetItem } from "../api";

/** Feedback state displayed after one-click preset filter creation. */
export interface PresetFeedbackState {
  title: string;
  filterName: string;
  scriptPath: string;
}

/** Zero-code preset template grid rendered at the top of `FilterRuleForm`. */
export function FilterPresetPicker({
  presets,
  effectiveScope,
  busy,
  creatingPresetId,
  presetFeedback,
  onCreatePreset,
  onCopyScriptPath,
}: {
  presets: readonly WorldFilterPresetItem[];
  effectiveScope: string;
  busy: boolean;
  creatingPresetId: string | null;
  presetFeedback: PresetFeedbackState | null;
  onCreatePreset: (preset: WorldFilterPresetItem) => void;
  onCopyScriptPath: (scriptPath: string) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-fg">一键使用预设模板</span>
          <Badge tone="info" size="sm">
            零代码
          </Badge>
        </div>
        <span className="text-[11px] text-fg-muted">
          作用范围：<code className="font-mono text-fg">{effectiveScope}</code>
        </span>
      </div>

      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {presets.map((preset) => {
          const isCreating = creatingPresetId === preset.id;
          return (
            <div
              key={preset.id}
              className="flex flex-col justify-between gap-1.5 rounded-md border border-line/70 bg-surface p-2"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="text-xs font-medium text-fg">{preset.title}</span>
                  <Badge tone={preset.direction === "outbound" ? "attention" : "info"} size="sm">
                    {preset.direction === "outbound" ? "被动发送" : "被动接收"}
                  </Badge>
                </div>
                <p className="text-[11px] leading-snug text-fg-muted">{preset.description}</p>
                <p className="text-[10px] text-fg-subtle">{preset.sampleBehavior}</p>
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="truncate font-mono text-[10px] text-fg-muted">
                  {preset.defaultName}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy || creatingPresetId !== null}
                  onClick={() => onCreatePreset(preset)}
                >
                  {isCreating ? "创建中…" : "一键创建"}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {presetFeedback && (
        <Notice tone="info">
          <div className="space-y-1 text-[11px]">
            <div className="font-medium text-fg">
              已创建预设「{presetFeedback.title}」（规则名：{presetFeedback.filterName}）
            </div>
            {presetFeedback.scriptPath ? (
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="min-w-0 break-all font-mono text-[11px] text-fg-subtle">
                  可编辑脚本：{presetFeedback.scriptPath}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onCopyScriptPath(presetFeedback.scriptPath)}
                >
                  复制路径
                </Button>
              </div>
            ) : (
              <div className="text-fg-muted">内置防抖合批规则已生效，无需本地脚本文件。</div>
            )}
          </div>
        </Notice>
      )}
    </div>
  );
}

/** Execution parameter inputs for either debounce window or command/args/timeout. */
function FilterExecutionFields({
  direction,
  kind,
  debounceMs,
  command,
  timeoutMs,
  argsText,
  inputCls,
  onDebounceMsChange,
  onCommandChange,
  onTimeoutMsChange,
  onArgsTextChange,
}: {
  direction: WorldHookFilterDirection;
  kind: WorldInboundFilterKind;
  debounceMs: string;
  command: string;
  timeoutMs: string;
  argsText: string;
  inputCls: string;
  onDebounceMsChange: (next: string) => void;
  onCommandChange: (next: string) => void;
  onTimeoutMsChange: (next: string) => void;
  onArgsTextChange: (next: string) => void;
}) {
  if (direction === "inbound" && kind === "debounce") {
    return (
      <label className="block space-y-1">
        <span className="block text-[11px] font-medium text-fg-subtle">合批等待窗口（毫秒）</span>
        <input
          type="number"
          aria-label="合批等待窗口（毫秒）"
          min={200}
          step={500}
          value={debounceMs}
          onChange={(e) => onDebounceMsChange(e.target.value)}
          className={inputCls}
        />
      </label>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      <label className="space-y-1 sm:col-span-2">
        <span className="block text-[11px] font-medium text-fg-subtle">脚本命令</span>
        <input
          type="text"
          aria-label="脚本命令"
          value={command}
          onChange={(e) => onCommandChange(e.target.value)}
          placeholder={
            direction === "outbound"
              ? "例如：node ./scripts/mask-ip.mjs"
              : "例如：node ./scripts/sample-30pct.mjs"
          }
          className={`${inputCls} font-mono placeholder:text-fg-muted`}
        />
      </label>
      <label className="space-y-1">
        <span className="block text-[11px] font-medium text-fg-subtle">超时（毫秒）</span>
        <input
          type="number"
          aria-label="超时时间（毫秒）"
          min={200}
          step={500}
          value={timeoutMs}
          onChange={(e) => onTimeoutMsChange(e.target.value)}
          className={inputCls}
        />
      </label>
      <label className="space-y-1 sm:col-span-3">
        <span className="block text-[11px] font-medium text-fg-subtle">
          命令参数（空格分隔，可选）
        </span>
        <input
          type="text"
          aria-label="命令参数"
          value={argsText}
          onChange={(e) => onArgsTextChange(e.target.value)}
          placeholder="例如：--strict --redact-ip"
          className={`${inputCls} font-mono placeholder:text-fg-muted`}
        />
      </label>
    </div>
  );
}

/** Props for `FilterCustomFields`. */
export interface FilterCustomFieldsProps {
  bindings: readonly WorldBindingRecord[];
  direction: WorldHookFilterDirection;
  name: string;
  bindingName: string;
  scopeKey: string;
  kind: WorldInboundFilterKind;
  onError: WorldHookFilterOnError;
  debounceMs: string;
  command: string;
  timeoutMs: string;
  argsText: string;
  onDirectionChange: (next: WorldHookFilterDirection) => void;
  onNameChange: (next: string) => void;
  onBindingChange: (next: string) => void;
  onScopeKeyChange: (next: string) => void;
  onKindChange: (next: WorldInboundFilterKind) => void;
  onErrorChange: (next: WorldHookFilterOnError) => void;
  onDebounceMsChange: (next: string) => void;
  onCommandChange: (next: string) => void;
  onTimeoutMsChange: (next: string) => void;
  onArgsTextChange: (next: string) => void;
}

/** Custom filter rule configuration fields (direction, scope, kind, onError, and command/debounce inputs). */
export function FilterCustomFields({
  bindings,
  direction,
  name,
  bindingName,
  scopeKey,
  kind,
  onError,
  debounceMs,
  command,
  timeoutMs,
  argsText,
  onDirectionChange,
  onNameChange,
  onBindingChange,
  onScopeKeyChange,
  onKindChange,
  onErrorChange,
  onDebounceMsChange,
  onCommandChange,
  onTimeoutMsChange,
  onArgsTextChange,
}: FilterCustomFieldsProps) {
  const inputCls =
    "h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

  return (
    <>
      <div className="border-t border-line/60 pt-2 text-xs font-medium text-fg">
        或自定义新增过滤规则
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">过滤方向</span>
          <select
            aria-label="过滤方向"
            value={direction}
            onChange={(e) => onDirectionChange(e.target.value as WorldHookFilterDirection)}
            className={inputCls}
          >
            <option value="inbound">被动接收（进 AI 前）</option>
            <option value="outbound">被动发送（发出前）</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">规则名称</span>
          <input
            type="text"
            aria-label="规则名称"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={direction === "outbound" ? "例如：mask-internal-ip" : "例如：sample-30pct"}
            className={`${inputCls} placeholder:text-fg-muted`}
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">绑定专属（可选）</span>
          <select
            aria-label="挂载到绑定"
            value={bindingName}
            onChange={(e) => onBindingChange(e.target.value)}
            className={inputCls}
          >
            <option value="">按空间/通配生效（不限单条绑定）</option>
            {bindings.map((b) => (
              <option key={b.name} value={b.name}>
                绑定专属：{b.name}（{b.chatLabel}
                {b.topicLabel ? ` / ${b.topicLabel}` : ""}）
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">
            作用范围（scopeKey 或通配 *）
          </span>
          <input
            type="text"
            aria-label="作用范围"
            value={scopeKey}
            onChange={(e) => onScopeKeyChange(e.target.value)}
            placeholder="* 或 telegram/* 或具体 scopeKey"
            className={`${inputCls} font-mono placeholder:text-fg-muted`}
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">规则类型</span>
          <select
            aria-label="规则类型"
            value={direction === "outbound" ? "command" : kind}
            onChange={(e) => onKindChange(e.target.value as WorldInboundFilterKind)}
            className={inputCls}
          >
            <option value="command">自定义脚本</option>
            {direction === "inbound" && <option value="debounce">连发防抖</option>}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">脚本异常兜底策略</span>
          <select
            aria-label="异常兜底策略"
            value={onError}
            onChange={(e) => onErrorChange(e.target.value as WorldHookFilterOnError)}
            className={inputCls}
          >
            <option value="drop">异常安全拦截（推荐）</option>
            {direction === "inbound" ? (
              <option value="dispatch">异常时仍放行进 AI</option>
            ) : (
              <option value="send">异常时照常发出（不推荐）</option>
            )}
          </select>
        </label>
      </div>

      <FilterExecutionFields
        direction={direction}
        kind={kind}
        debounceMs={debounceMs}
        command={command}
        timeoutMs={timeoutMs}
        argsText={argsText}
        inputCls={inputCls}
        onDebounceMsChange={onDebounceMsChange}
        onCommandChange={onCommandChange}
        onTimeoutMsChange={onTimeoutMsChange}
        onArgsTextChange={onArgsTextChange}
      />
    </>
  );
}
