/**
 * Form field sub-components for `FilterRuleForm`:
 * - `FilterPresetPicker`: single-line quick template rows with copyable script path notice.
 * - `FilterCustomFields`: Penguin native `SettingsGroup` + `PrefRow` + `ChoiceGroup` + `Input` / `Select`.
 */
import {
  ChoiceGroup,
  CopyButton,
  Input,
  ListRow,
  Notice,
  PrefRow,
  RuledSection,
  Select,
  SettingsGroup,
  TextAction,
} from "@prismshadow/penguin-ui";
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

/** Single-line preset template rows rendered inside the create drawer. */
export function FilterPresetPicker({
  presets,
  effectiveScope,
  busy,
  creatingPresetId,
  presetFeedback,
  onCreatePreset,
}: {
  presets: readonly WorldFilterPresetItem[];
  effectiveScope: string;
  busy: boolean;
  creatingPresetId: string | null;
  presetFeedback: PresetFeedbackState | null;
  onCreatePreset: (preset: WorldFilterPresetItem) => void;
}) {
  return (
    <RuledSection
      title="快速模板"
      level={3}
      info={`按当前作用范围（${effectiveScope}）一键创建规则；脚本类模板创建后可在抽屉中直接编辑源码。`}
    >
      <div className="divide-y divide-line-muted">
        {presets.map((preset) => {
          const isCreating = creatingPresetId === preset.id;
          return (
            <ListRow
              key={preset.id}
              title={preset.title}
              meta={preset.direction === "outbound" ? "出站" : "入站"}
              trailing={
                <TextAction
                  busy={isCreating}
                  disabled={busy || creatingPresetId !== null}
                  onClick={() => onCreatePreset(preset)}
                >
                  创建
                </TextAction>
              }
            />
          );
        })}
      </div>

      {presetFeedback && (
        <div className="mt-3">
          <Notice tone="info">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-all font-mono">
                已创建 {presetFeedback.filterName}
                {presetFeedback.scriptPath ? ` · ${presetFeedback.scriptPath}` : ""}
              </span>
              {presetFeedback.scriptPath && (
                <CopyButton text={presetFeedback.scriptPath} label="复制脚本路径" size="sm" />
              )}
            </div>
          </Notice>
        </div>
      )}
    </RuledSection>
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

/** Execution-parameter rows for either debounce window or command script execution. */
function FilterExecutionRows({
  direction,
  isDebounce,
  debounceMs,
  command,
  argsText,
  timeoutMs,
  onDebounceMsChange,
  onCommandChange,
  onArgsTextChange,
  onTimeoutMsChange,
}: {
  direction: WorldHookFilterDirection;
  isDebounce: boolean;
  debounceMs: string;
  command: string;
  argsText: string;
  timeoutMs: string;
  onDebounceMsChange: (next: string) => void;
  onCommandChange: (next: string) => void;
  onArgsTextChange: (next: string) => void;
  onTimeoutMsChange: (next: string) => void;
}) {
  if (isDebounce) {
    return (
      <PrefRow label="合批窗口 (ms)">
        <Input
          type="number"
          aria-label="合批等待窗口（毫秒）"
          size="sm"
          min={200}
          step={500}
          value={debounceMs}
          onChange={(e) => onDebounceMsChange(e.target.value)}
          className="w-36"
        />
      </PrefRow>
    );
  }
  return (
    <>
      <PrefRow label="脚本命令" info="子进程沙盒执行，不传入平台密钥或 Token。">
        <Input
          aria-label="脚本命令"
          size="sm"
          value={command}
          onChange={(e) => onCommandChange(e.target.value)}
          placeholder={
            direction === "outbound"
              ? "node ./scripts/mask-ip.mjs"
              : "node ./scripts/sample-30pct.mjs"
          }
          className="w-56 font-mono"
        />
      </PrefRow>

      <PrefRow label="命令参数" info="多个参数用空格分隔。">
        <Input
          aria-label="命令参数"
          size="sm"
          value={argsText}
          onChange={(e) => onArgsTextChange(e.target.value)}
          placeholder="--strict"
          className="w-56 font-mono"
        />
      </PrefRow>

      <PrefRow label="超时 (ms)">
        <Input
          type="number"
          aria-label="超时时间（毫秒）"
          size="sm"
          min={200}
          step={500}
          value={timeoutMs}
          onChange={(e) => onTimeoutMsChange(e.target.value)}
          className="w-36"
        />
      </PrefRow>
    </>
  );
}

/** Custom filter rule fields using Penguin native `SettingsGroup`, `PrefRow`, and `ChoiceGroup`. */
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
  const isDebounce = direction === "inbound" && kind === "debounce";
  const errorOptions =
    direction === "inbound"
      ? [
          { value: "drop", label: "拦截" },
          { value: "dispatch", label: "放行" },
        ]
      : [
          { value: "drop", label: "拦截" },
          { value: "send", label: "照常发出" },
        ];

  return (
    <SettingsGroup title="自定义规则">
      <PrefRow
        label="方向"
        info="入站脚本在唤醒 AI 前决定放行、暂缓或丢弃；出站脚本在回复发回前脱敏或拦截。"
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="过滤方向"
          value={direction}
          onChange={(val) => onDirectionChange(val as WorldHookFilterDirection)}
          options={[
            { value: "inbound", label: "入站" },
            { value: "outbound", label: "出站" },
          ]}
        />
      </PrefRow>

      <PrefRow label="名称">
        <Input
          aria-label="规则名称"
          size="sm"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={direction === "outbound" ? "mask-internal-ip" : "sample-30pct"}
          className="w-56"
        />
      </PrefRow>

      <PrefRow label="专属绑定" info="留空则按下方作用范围匹配。">
        <Select
          aria-label="挂载到绑定"
          size="sm"
          value={bindingName}
          onChange={(e) => onBindingChange(e.target.value)}
          className="w-56"
        >
          <option value="">按作用范围匹配</option>
          {bindings.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}（{b.chatLabel}
              {b.topicLabel ? ` / ${b.topicLabel}` : ""}）
            </option>
          ))}
        </Select>
      </PrefRow>

      <PrefRow label="作用范围" info="填写具体 scopeKey，或用 * / telegram/* 通配。">
        <Input
          aria-label="作用范围"
          size="sm"
          value={scopeKey}
          onChange={(e) => onScopeKeyChange(e.target.value)}
          placeholder="*"
          className="w-56 font-mono"
        />
      </PrefRow>

      {direction === "inbound" && (
        <PrefRow label="类型">
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="规则类型"
            value={kind}
            onChange={(val) => onKindChange(val as WorldInboundFilterKind)}
            options={[
              { value: "command", label: "脚本" },
              { value: "debounce", label: "防抖合批" },
            ]}
          />
        </PrefRow>
      )}

      <PrefRow
        label="异常兜底"
        info="脚本报错或超时时的默认动作。连续报错 3 次会自动熔断并回滚上一个正常版本。"
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="异常兜底策略"
          value={onError}
          onChange={(val) => onErrorChange(val as WorldHookFilterOnError)}
          options={errorOptions}
        />
      </PrefRow>

      <FilterExecutionRows
        direction={direction}
        isDebounce={isDebounce}
        debounceMs={debounceMs}
        command={command}
        argsText={argsText}
        timeoutMs={timeoutMs}
        onDebounceMsChange={onDebounceMsChange}
        onCommandChange={onCommandChange}
        onArgsTextChange={onArgsTextChange}
        onTimeoutMsChange={onTimeoutMsChange}
      />
    </SettingsGroup>
  );
}
