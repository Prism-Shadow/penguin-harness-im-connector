/**
 * Security inspection card (「安全体检单」) and safe soft-landing scope picker
 * rendered inside `ExtensionImportSection` after `POST /api/world/extensions/import/inspect`.
 */
import { useMemo } from "react";
import {
  Badge,
  Button,
  CollapsibleSection,
  Dot,
  ListRow,
  Notice,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionImportInspection,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { WorldPlatformIcon } from "../WorldPlatformIcon";
import { ExtensionImportDiffPreview } from "./ExtensionImportDiffPreview";
import {
  collectImportCapabilityLabels,
  formatExtensionFileSize,
  formatImportTriggers,
  resolveFindingDotTone,
  resolveImportStatusMeta,
  sortScopesBoundFirst,
} from "./extension-helpers";

export interface ImportInspectionCardProps {
  inspection: WorldExtensionImportInspection;
  scopes: readonly WorldScopeNode[];
  selectedScopes: readonly string[];
  overwrite: boolean;
  disabled: boolean;
  importing: boolean;
  onToggleScope: (scopeKey: string) => void;
  onToggleOverwrite: (checked: boolean) => void;
  onClear: () => void;
  onConfirm: () => void;
  defaultDiffOpen?: boolean;
}

function ImportScopePicker({
  scopes,
  selectedScopes,
  conflictingExtension,
  overwrite,
  disabled,
  onToggleScope,
  onToggleOverwrite,
}: Pick<
  ImportInspectionCardProps,
  "scopes" | "selectedScopes" | "overwrite" | "disabled" | "onToggleScope" | "onToggleOverwrite"
> & { conflictingExtension: boolean }) {
  const sorted = useMemo(() => sortScopesBoundFirst(scopes), [scopes]);
  const selectedSet = useMemo(() => new Set(selectedScopes), [selectedScopes]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs text-fg-muted">
        <span>默认不在任何群自动生效，可勾选 1 个测试群试跑</span>
        {selectedSet.size > 0 && <span className="tabular-nums">已选 {selectedSet.size} 个</span>}
      </div>
      {sorted.length > 0 && (
        <div
          className="divide-y divide-line-muted overflow-y-auto rounded-md border border-line-muted"
          style={{ maxHeight: 150 }}
        >
          {sorted.map((scope) => {
            const title = scope.topicLabel ? `${scope.chatLabel} / ${scope.topicLabel}` : scope.chatLabel;
            return (
              <ListRow
                key={scope.scopeKey}
                leading={
                  <span className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedSet.has(scope.scopeKey)}
                      disabled={disabled}
                      aria-label={`试跑群聊 ${title}`}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => onToggleScope(scope.scopeKey)}
                    />
                    <WorldPlatformIcon platform={scope.platform} size={14} />
                  </span>
                }
                title={title}
                meta={scope.discovered ? `${scope.platformLabel} · 未绑定` : scope.platformLabel}
                onClick={() => {
                  if (!disabled) onToggleScope(scope.scopeKey);
                }}
              />
            );
          })}
        </div>
      )}
      {conflictingExtension && (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-fg">
          <input
            type="checkbox"
            checked={overwrite}
            disabled={disabled}
            onChange={(e) => onToggleOverwrite(e.target.checked)}
          />
          <span>覆盖同名扩展</span>
        </label>
      )}
    </div>
  );
}

export function ImportInspectionCard({
  inspection,
  scopes,
  selectedScopes,
  overwrite,
  disabled,
  importing,
  onToggleScope,
  onToggleOverwrite,
  onClear,
  onConfirm,
  defaultDiffOpen = false,
}: ImportInspectionCardProps) {
  const status = resolveImportStatusMeta(inspection);
  const capabilities = collectImportCapabilityLabels(inspection.capabilities);
  const confirmDisabled =
    disabled || importing || inspection.blocked || (inspection.conflictingExtension && !overwrite);

  return (
    <div
      className="space-y-3 rounded-md border border-line-muted p-3"
      data-testid="extension-import-inspection"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-fg">
          <Dot tone={status.tone} />
          <span>安全体检单 · {status.label}</span>
        </span>
        <TextAction disabled={disabled || importing} onClick={onClear}>
          清除
        </TextAction>
      </div>

      <div className="space-y-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-fg">{inspection.title || inspection.name}</span>
          <Badge tone="neutral" size="sm">
            {inspection.packageKind === "directory" ? "扩展包" : "单文件"}
          </Badge>
          <span className="font-mono text-fg-muted">
            {inspection.name} v{inspection.version}
          </span>
        </div>
        {inspection.description && <p className="text-fg-muted">{inspection.description}</p>}
        <div className="text-fg-subtle">触发：{formatImportTriggers(inspection)}</div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-fg-muted">能力声明：</span>
          {capabilities.length === 0 ? (
            <Badge tone="neutral" size="sm">纯计算</Badge>
          ) : (
            capabilities.map((label) => (
              <Badge key={label} tone={inspection.blocked ? "danger" : "neutral"} size="sm">
                {label}
              </Badge>
            ))
          )}
        </div>
      </div>

      {inspection.conflictingCommands.length > 0 && (
        <Notice tone="attention">
          指令冲突：{inspection.conflictingCommands.map((c) => `/${c}`).join("、")}
        </Notice>
      )}

      {inspection.findings.length > 0 && (
        <div className="divide-y divide-line-muted rounded-md border border-line-muted">
          {inspection.findings.map((finding, idx) => (
            <ListRow
              key={`${finding.code}:${finding.file}:${idx}`}
              leading={<Dot tone={resolveFindingDotTone(finding.severity)} />}
              title={finding.message}
              meta={`${finding.file} · ${finding.code}`}
            />
          ))}
        </div>
      )}

      {inspection.conflictingExtension && inspection.upgradeDiff !== undefined && (
        <ExtensionImportDiffPreview
          upgradeDiff={inspection.upgradeDiff}
          defaultOpen={defaultDiffOpen}
        />
      )}

      <CollapsibleSection title={`查看源码（${inspection.files.length} 个文件）`} defaultOpen={false}>
        <div className="divide-y divide-line-muted p-2">
          {inspection.files.map((file) => (
            <div key={file.relPath} className="space-y-1 py-2 first:pt-0 last:pb-0">
              <div className="flex items-center justify-between text-xs text-fg-muted">
                <span className="font-mono text-fg">{file.relPath}</span>
                <span>{formatExtensionFileSize(file.size)}</span>
              </div>
              <pre
                className="overflow-x-auto rounded bg-surface-muted p-2 font-mono text-xs text-fg"
                style={{ maxHeight: 160 }}
              >
                {file.content}
              </pre>
            </div>
          ))}
        </div>
      </CollapsibleSection>

      {!inspection.blocked && (
        <ImportScopePicker
          scopes={scopes}
          selectedScopes={selectedScopes}
          conflictingExtension={inspection.conflictingExtension}
          overwrite={overwrite}
          disabled={disabled || importing}
          onToggleScope={onToggleScope}
          onToggleOverwrite={onToggleOverwrite}
        />
      )}

      <div className="flex justify-end">
        <Button variant="primary" size="sm" disabled={confirmDisabled} onClick={onConfirm}>
          {importing ? "导入中…" : "安全导入（受限模式）"}
        </Button>
      </div>
    </div>
  );
}
