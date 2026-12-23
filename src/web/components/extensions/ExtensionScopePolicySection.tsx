/**
 * Per-scope enable/disable policy editor mounted at the top of `ExtensionConfigTab`.
 * Allows every extension (with or without `configSchema`) to run in all groups,
 * only selected groups, or all groups except excluded ones via `PATCH /api/world/extensions/:name`.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  ChoiceGroup,
  ListRow,
  Notice,
  RuledSection,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionRecord,
  WorldExtensionScopePolicy,
  WorldExtensionScopePolicyMode,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { patchWorldExtension } from "../../api-extensions";
import { WorldPlatformIcon } from "../WorldPlatformIcon";
import { extractExactExtensionError } from "./extension-helpers";

export interface ExtensionScopePolicySectionProps {
  extension: WorldExtensionRecord;
  scopes?: readonly WorldScopeNode[];
  onRefresh?: () => Promise<void>;
}

const SCOPE_POLICY_OPTIONS = [
  { value: "all", label: "全部群聊" },
  { value: "only", label: "仅指定群" },
  { value: "except", label: "排除指定群" },
] as const;

function sortScopesBoundFirst(scopes: readonly WorldScopeNode[]): WorldScopeNode[] {
  const seen = new Set<string>();
  const deduped: WorldScopeNode[] = [];
  for (const s of scopes) {
    if (!s.scopeKey || seen.has(s.scopeKey)) continue;
    seen.add(s.scopeKey);
    deduped.push(s);
  }
  return deduped.sort((a, b) => Number(Boolean(a.discovered)) - Number(Boolean(b.discovered)));
}

function resolveInitialPolicy(ext: WorldExtensionRecord): WorldExtensionScopePolicy {
  const raw = ext.scopePolicy;
  if (raw && (raw.mode === "all" || raw.mode === "only" || raw.mode === "except")) {
    return {
      mode: raw.mode,
      scopes: Array.isArray(raw.scopes) ? [...raw.scopes] : [],
    };
  }
  return { mode: "all", scopes: [] };
}

export function ExtensionScopePolicySection({
  extension,
  scopes = [],
  onRefresh,
}: ExtensionScopePolicySectionProps) {
  const initial = resolveInitialPolicy(extension);
  const [mode, setMode] = useState<WorldExtensionScopePolicyMode>(initial.mode);
  const [selectedScopes, setSelectedScopes] = useState<string[]>(initial.scopes);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    const next = resolveInitialPolicy(extension);
    setMode(next.mode);
    setSelectedScopes(next.scopes);
    setErrorText(null);
  }, [extension.name, extension.scopePolicy]);

  const sortedScopes = useMemo(() => sortScopesBoundFirst(scopes), [scopes]);
  const selectedSet = useMemo(() => new Set(selectedScopes), [selectedScopes]);

  const toggleScope = (scopeKey: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scopeKey) ? prev.filter((k) => k !== scopeKey) : [...prev, scopeKey],
    );
  };

  const handleSave = async () => {
    setSaving(true);
    setErrorText(null);
    const scopePolicy: WorldExtensionScopePolicy =
      mode === "all" ? { mode: "all", scopes: [] } : { mode, scopes: selectedScopes };
    try {
      await patchWorldExtension(extension.name, { scopePolicy });
      toastSuccess(`已保存「${extension.title || extension.name}」生效范围`);
      await onRefresh?.();
    } catch (err) {
      const msg = extractExactExtensionError(err, "保存生效群聊范围失败。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setSaving(false);
    }
  };

  const showPicker = mode === "only" || mode === "except";

  return (
    <div data-testid={`extension-scope-policy-${extension.name}`}>
      <RuledSection
        title="生效群聊范围"
        level={3}
        actions={
          <Button
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存范围"}
          </Button>
        }
      >
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="生效群聊范围模式"
              value={mode}
              onChange={(v) => setMode(v as WorldExtensionScopePolicyMode)}
              options={SCOPE_POLICY_OPTIONS}
            />
            {showPicker && (
              <span className="text-xs tabular-nums text-fg-muted">
                已选 {selectedSet.size} 个
              </span>
            )}
          </div>

          {errorText && <Notice tone="danger">{errorText}</Notice>}

          {showPicker && (
            sortedScopes.length === 0 ? (
              <p className="text-xs text-fg-muted">
                暂无可选群聊，请先接入机器人并发现或绑定群聊。
              </p>
            ) : (
              <div
                className="divide-y divide-line-muted overflow-y-auto rounded-md border border-line-muted"
                style={{ maxHeight: 200 }}
              >
                {sortedScopes.map((scope) => {
                  const checked = selectedSet.has(scope.scopeKey);
                  const title = scope.topicLabel
                    ? `${scope.chatLabel} / ${scope.topicLabel}`
                    : scope.chatLabel;
                  const meta = scope.discovered
                    ? `${scope.platformLabel} · 未绑定`
                    : scope.platformLabel;
                  return (
                    <ListRow
                      key={scope.scopeKey}
                      leading={
                        <span className="inline-flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={saving}
                            aria-label={`选择群聊 ${title}`}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => toggleScope(scope.scopeKey)}
                          />
                          <WorldPlatformIcon platform={scope.platform} size={15} />
                        </span>
                      }
                      title={title}
                      meta={meta}
                      onClick={() => {
                        if (!saving) toggleScope(scope.scopeKey);
                      }}
                    />
                  );
                })}
              </div>
            )
          )}
        </div>
      </RuledSection>
    </div>
  );
}
