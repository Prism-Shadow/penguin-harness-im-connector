/**
 * Drawer form for creating or updating a dual-direction hook filter rule.
 * Supports one-click presets as well as custom debounce and command scripts.
 */
import { useEffect, useState } from "react";
import { Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldInboundFilterKind,
} from "../../shared/vocabulary.js";
import {
  createWorldFilterFromPreset,
  listWorldFilterPresets,
  type CreateWorldFilterFromPresetResponse,
  type UpsertWorldFilterInput,
  type WorldFilterPresetItem,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import { DEFAULT_WORLD_FILTER_PRESETS, resolveEffectiveFilterPresets } from "./filter-preset-meta";
import {
  FilterCustomFields,
  FilterPresetPicker,
  type PresetFeedbackState,
} from "./FilterRuleFormFields";

/** Props for `FilterRuleForm`. */
export interface FilterRuleFormProps {
  bindings: readonly WorldBindingRecord[];
  defaultScopeKey: string;
  busy: boolean;
  onSubmit: (input: UpsertWorldFilterInput) => Promise<void>;
  onCancel: () => void;
  onRefresh?: () => Promise<void>;
  onPresetCreated?: (res: CreateWorldFilterFromPresetResponse) => Promise<void> | void;
}

/** Validates and constructs the `config` object for either a debounce or command filter rule. */
function buildFilterConfig(
  kind: WorldInboundFilterKind,
  debounceMs: string,
  command: string,
  argsText: string,
  timeoutMs: string,
): Record<string, unknown> | null {
  if (kind === "debounce") {
    const parsedWindow = Number(debounceMs);
    const windowMs =
      Number.isFinite(parsedWindow) && parsedWindow >= 200 ? Math.round(parsedWindow) : 4000;
    return { windowMs };
  }
  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    toastError("请先填写脚本命令。");
    return null;
  }
  const args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
  const parsedTimeout = Number(timeoutMs);
  return {
    command: trimmedCommand,
    ...(args.length > 0 ? { args } : {}),
    ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? { timeoutMs: Math.round(parsedTimeout) }
      : {}),
  };
}

/** Manages preset template loading and one-click preset instantiation. */
function useFilterPresets(
  effectiveScope: string,
  onPresetCreated?: (res: CreateWorldFilterFromPresetResponse) => Promise<void> | void,
  onRefresh?: () => Promise<void>,
) {
  const [presets, setPresets] = useState<readonly WorldFilterPresetItem[]>(
    DEFAULT_WORLD_FILTER_PRESETS,
  );
  const [creatingPresetId, setCreatingPresetId] = useState<string | null>(null);
  const [presetFeedback, setPresetFeedback] = useState<PresetFeedbackState | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listWorldFilterPresets()
      .then((res) => {
        if (!cancelled) setPresets(resolveEffectiveFilterPresets(res?.presets));
      })
      .catch(() => {
        // Keep instant static fallback metadata when offline or endpoint unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleCreatePreset = async (preset: WorldFilterPresetItem) => {
    setCreatingPresetId(preset.id);
    try {
      const res = await createWorldFilterFromPreset({
        presetId: preset.id,
        scopeKey: effectiveScope,
        enabled: true,
      });
      const filterName = res.filter?.name || preset.defaultName;
      const scriptPath = res.scriptPath || "";
      setPresetFeedback({ title: preset.title, filterName, scriptPath });
      toastSuccess(`已创建「${preset.title}」`);
      await onPresetCreated?.(res);
      await onRefresh?.();
    } catch (err) {
      toastError(friendlyWorldError(err, "创建模板规则失败，请稍后重试。"));
    } finally {
      setCreatingPresetId(null);
    }
  };

  return { presets, creatingPresetId, presetFeedback, handleCreatePreset };
}

/** Renders the preset template picker and custom filter rule editor inside a Drawer. */
export function FilterRuleForm({
  bindings,
  defaultScopeKey,
  busy,
  onSubmit,
  onCancel,
  onRefresh,
  onPresetCreated,
}: FilterRuleFormProps) {
  const [direction, setDirection] = useState<WorldHookFilterDirection>("inbound");
  const [name, setName] = useState("");
  const [bindingName, setBindingName] = useState("");
  const [scopeKey, setScopeKey] = useState(defaultScopeKey || "*");
  const [kind, setKind] = useState<WorldInboundFilterKind>("command");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [timeoutMs, setTimeoutMs] = useState("5000");
  const [debounceMs, setDebounceMs] = useState("4000");
  const [onError, setOnError] = useState<WorldHookFilterOnError>("drop");

  const effectiveScope = scopeKey.trim() || defaultScopeKey || "*";
  const presetState = useFilterPresets(effectiveScope, onPresetCreated, onRefresh);

  const handleDirectionChange = (nextDirection: WorldHookFilterDirection) => {
    setDirection(nextDirection);
    if (nextDirection === "outbound") {
      setKind("command");
      if (onError === "dispatch") setOnError("drop");
    } else if (onError === "send") {
      setOnError("drop");
    }
  };

  const handleBindingChange = (nextBindingName: string) => {
    setBindingName(nextBindingName);
    const matched = nextBindingName ? bindings.find((b) => b.name === nextBindingName) : undefined;
    if (matched) setScopeKey(matched.scopeKey);
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toastError("请先填写规则名称。");
      return;
    }
    const effectiveKind: WorldInboundFilterKind = direction === "outbound" ? "command" : kind;
    const config = buildFilterConfig(effectiveKind, debounceMs, command, argsText, timeoutMs);
    if (!config) return;

    await onSubmit({
      name: trimmedName,
      scopeKey: effectiveScope,
      direction,
      ...(bindingName.trim() ? { bindingName: bindingName.trim() } : {}),
      kind: effectiveKind,
      config,
      onError,
      enabled: true,
    });
  };

  const saveDisabled =
    busy || !name.trim() || ((direction === "outbound" || kind === "command") && !command.trim());

  return (
    <div className="space-y-6 p-4">
      <FilterPresetPicker
        presets={presetState.presets}
        effectiveScope={effectiveScope}
        busy={busy}
        creatingPresetId={presetState.creatingPresetId}
        presetFeedback={presetState.presetFeedback}
        onCreatePreset={(preset) => void presetState.handleCreatePreset(preset)}
      />

      <FilterCustomFields
        bindings={bindings}
        direction={direction}
        name={name}
        bindingName={bindingName}
        scopeKey={scopeKey}
        kind={kind}
        onError={onError}
        debounceMs={debounceMs}
        command={command}
        timeoutMs={timeoutMs}
        argsText={argsText}
        onDirectionChange={handleDirectionChange}
        onNameChange={setName}
        onBindingChange={handleBindingChange}
        onScopeKeyChange={setScopeKey}
        onKindChange={setKind}
        onErrorChange={setOnError}
        onDebounceMsChange={setDebounceMs}
        onCommandChange={setCommand}
        onTimeoutMsChange={setTimeoutMs}
        onArgsTextChange={setArgsText}
      />

      <div className="flex justify-end gap-2 border-t border-line-muted pt-4">
        <Button variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
          取消
        </Button>
        <Button variant="primary" size="sm" disabled={saveDisabled} onClick={() => void handleSave()}>
          {busy ? "保存中…" : "保存"}
        </Button>
      </div>
    </div>
  );
}
