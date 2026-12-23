/**
 * Tab 2 of `ExtensionWorkbenchDrawer` (`配置`):
 * Declarative per-scope configuration form rendered from `manifest.configSchema`
 * using Penguin native `SettingsGroup`, `PrefRow`, `Switch`, `Select`, `Input`, and `Textarea`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  EmptyState,
  Input,
  Notice,
  PrefRow,
  Select,
  SettingsGroup,
  Switch,
  Textarea,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldExtensionConfigField,
  WorldExtensionRecord,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  fetchWorldExtensionConfig,
  patchWorldExtensionConfig,
  type WorldExtensionConfigResponse,
  type WorldExtensionConfigScopeItem,
} from "../../api-extensions";
import { buildScopeSelectOptions } from "../filter-preset-meta";
import {
  buildExtensionConfigDraft,
  buildExtensionConfigPayload,
  extractConfigScopeKey,
  formatConfigFieldHint,
  type ExtensionConfigDraft,
} from "./extension-config-helpers";
import { extractExactExtensionError } from "./extension-helpers";
import { ExtensionScopePolicySection } from "./ExtensionScopePolicySection";

export interface ExtensionConfigTabProps {
  extension: WorldExtensionRecord;
  scopes?: readonly WorldScopeNode[];
  bindings?: readonly WorldBindingRecord[];
  defaultScopeKey?: string;
  initialConfig?: WorldExtensionConfigResponse | null;
  onRefresh?: () => Promise<void>;
  onSaved?: () => Promise<void>;
}

function ConfigFieldControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: WorldExtensionConfigField;
  value: string | boolean | undefined;
  disabled: boolean;
  onChange: (next: string | boolean) => void;
}) {
  const label = field.label || field.key;
  if (field.type === "boolean") {
    return (
      <Switch
        aria-label={label}
        checked={Boolean(value)}
        disabled={disabled}
        onChange={(checked) => onChange(checked)}
      />
    );
  }
  if (field.type === "select") {
    const options = field.options ?? [];
    return (
      <div style={{ minWidth: 160 }}>
        <Select
          aria-label={label}
          size="sm"
          value={String(value ?? options[0] ?? "")}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          {options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </Select>
      </div>
    );
  }
  if (field.type === "number") {
    return (
      <Input
        type="number"
        size="sm"
        aria-label={label}
        min={field.min}
        max={field.max}
        value={String(value ?? "")}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="w-28"
      />
    );
  }
  if (field.type === "string_list") {
    return (
      <div className="w-full" style={{ minWidth: 160 }}>
        <Textarea
          aria-label={label}
          rows={2}
          value={String(value ?? "")}
          disabled={disabled}
          placeholder="每行一项或用逗号分隔"
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }
  return (
    <Input
      size="sm"
      aria-label={label}
      value={String(value ?? "")}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="w-56"
    />
  );
}

function useExtensionConfigState({
  extension,
  initialConfig = null,
  onSaved,
}: Pick<ExtensionConfigTabProps, "extension" | "initialConfig" | "onSaved">) {
  const [selectedScope, setSelectedScope] = useState<string>(() => initialConfig?.scopeKey || "*");
  const [schema, setSchema] = useState<WorldExtensionConfigField[]>(
    () => initialConfig?.schema ?? extension.manifest?.configSchema ?? [],
  );
  const [draft, setDraft] = useState<ExtensionConfigDraft>(() =>
    buildExtensionConfigDraft(
      initialConfig?.schema ?? extension.manifest?.configSchema ?? [],
      initialConfig?.effective ?? {},
    ),
  );
  const [persistedScopes, setPersistedScopes] = useState<WorldExtensionConfigScopeItem[]>(
    () => initialConfig?.scopes ?? [],
  );
  const [loading, setLoading] = useState(!initialConfig);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadConfig = useCallback(
    async (scopeKey: string) => {
      setLoading(true);
      setErrorText(null);
      try {
        const res = await fetchWorldExtensionConfig(extension.name, scopeKey);
        const nextSchema = Array.isArray(res.schema) ? res.schema : [];
        setSchema(nextSchema);
        setDraft(buildExtensionConfigDraft(nextSchema, res.effective ?? {}));
        setPersistedScopes(Array.isArray(res.scopes) ? res.scopes : []);
      } catch (err) {
        setErrorText(extractExactExtensionError(err, "加载扩展配置失败。"));
      } finally {
        setLoading(false);
      }
    },
    [extension.name],
  );

  useEffect(() => {
    if (initialConfig && selectedScope === (initialConfig.scopeKey || "*")) return;
    void loadConfig(selectedScope);
  }, [initialConfig, selectedScope, loadConfig]);

  const handleSave = async () => {
    const { payload, error } = buildExtensionConfigPayload(schema, draft);
    if (error) {
      toastError(error);
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      const res = await patchWorldExtensionConfig(extension.name, {
        scopeKey: selectedScope,
        config: payload,
      });
      setDraft(buildExtensionConfigDraft(schema, res.effective ?? payload));
      toastSuccess(
        selectedScope === "*" ? "已保存全局默认配置" : `已保存「${selectedScope}」配置`,
      );
      await onSaved?.();
    } catch (err) {
      const msg = extractExactExtensionError(err, "保存扩展配置失败。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setSaving(false);
    }
  };

  return {
    selectedScope,
    setSelectedScope,
    schema,
    draft,
    setDraft,
    persistedScopes,
    loading,
    saving,
    errorText,
    handleSave,
  };
}

export function ExtensionConfigTab({
  extension,
  scopes = [],
  bindings = [],
  defaultScopeKey,
  initialConfig = null,
  onRefresh,
  onSaved,
}: ExtensionConfigTabProps) {
  const handleRefreshed = onRefresh ?? onSaved;
  const st = useExtensionConfigState({ extension, initialConfig, onSaved: handleRefreshed });
  const scopeOptions = useMemo(() => {
    const base = buildScopeSelectOptions(bindings, scopes);
    const seen = new Set(base.map((opt) => opt.value));
    const extras: Array<{ value: string; label: string }> = [...base];
    const addExtra = (scopeKey?: string) => {
      if (!scopeKey || scopeKey === "*" || seen.has(scopeKey)) return;
      seen.add(scopeKey);
      extras.push({ value: scopeKey, label: scopeKey });
    };
    addExtra(defaultScopeKey);
    for (const item of st.persistedScopes) addExtra(extractConfigScopeKey(item));
    return extras;
  }, [bindings, scopes, defaultScopeKey, st.persistedScopes]);

  const disabled = st.loading || st.saving;

  return (
    <div data-testid={`extension-config-${extension.name}`} className="space-y-4">
      <ExtensionScopePolicySection
        extension={extension}
        scopes={scopes}
        onRefresh={handleRefreshed}
      />

      {st.errorText && <Notice tone="danger">{st.errorText}</Notice>}

      {!st.loading && st.schema.length === 0 ? (
        <EmptyState
          title="此扩展暂无可配置项"
          description="上方已支持按群启用/排除；在 manifest.configSchema 中声明参数后，可在此按群编辑扩展配置。"
        />
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div className="flex-1" style={{ minWidth: 160 }}>
              <Select
                label="配置作用范围"
                aria-label="配置作用范围"
                size="sm"
                value={st.selectedScope}
                disabled={disabled}
                onChange={(e) => st.setSelectedScope(e.target.value)}
              >
                <option value="*">全局默认 (*)</option>
                {scopeOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
            {st.persistedScopes.length > 0 && (
              <span className="pb-1 text-xs text-fg-muted">
                已配置 {st.persistedScopes.length} 个范围
              </span>
            )}
          </div>

          <SettingsGroup title="扩展参数">
            {st.schema.map((field) => (
              <PrefRow
                key={field.key}
                label={field.label || field.key}
                hint={formatConfigFieldHint(field)}
                wrapControl={field.type === "string_list"}
              >
                <ConfigFieldControl
                  field={field}
                  value={st.draft[field.key]}
                  disabled={disabled}
                  onChange={(next) => st.setDraft((prev) => ({ ...prev, [field.key]: next }))}
                />
              </PrefRow>
            ))}
          </SettingsGroup>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-muted pt-3">
            <span className="text-xs text-fg-muted">
              {st.selectedScope === "*"
                ? "将作为所有未单独覆盖群聊的默认参数"
                : "仅覆盖当前选中群聊的参数"}
            </span>
            <Button
              variant="primary"
              size="sm"
              disabled={disabled || st.schema.length === 0}
              onClick={() => void st.handleSave()}
            >
              {st.saving ? "保存中…" : "保存配置"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
