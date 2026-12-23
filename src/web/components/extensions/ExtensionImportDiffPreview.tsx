/**
 * Collapsible source-file diff preview comparing an incoming extension bundle
 * against the currently installed version using Penguin UI's native `DiffViewer`.
 */
import { useState } from "react";
import {
  Badge,
  Chevron,
  ChoiceGroup,
  Count,
  DiffViewer,
  Dot,
  ListRow,
} from "@prismshadow/penguin-ui";
import type { WorldExtensionUpgradeDiffEntry } from "../../../shared/vocabulary.js";

export interface ExtensionImportDiffPreviewProps {
  upgradeDiff: readonly WorldExtensionUpgradeDiffEntry[];
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  selectedPath?: string;
  onSelectPath?: (path: string) => void;
}

const DIFF_STATUS_META: Readonly<
  Record<
    WorldExtensionUpgradeDiffEntry["status"],
    { label: string; tone: "success" | "attention" | "danger" }
  >
> = {
  added: { label: "新增", tone: "success" },
  modified: { label: "修改", tone: "attention" },
  removed: { label: "删除", tone: "danger" },
};

function inferDiffLanguage(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".mjs") || lower.endsWith(".js")) return "javascript";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".svg")) return "html";
  if (lower.endsWith(".css")) return "css";
  return "text";
}

export function ExtensionImportDiffPreview({
  upgradeDiff,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  selectedPath: selectedPathProp,
  onSelectPath,
}: ExtensionImportDiffPreviewProps) {
  const [openState, setOpenState] = useState(defaultOpen);
  const [selectedPathState, setSelectedPathState] = useState<string>(upgradeDiff[0]?.path ?? "");

  if (upgradeDiff.length === 0) {
    return (
      <div
        className="flex items-center gap-2 rounded-md border border-line-muted px-3 py-2 text-xs text-fg-muted"
        data-testid="extension-import-diff-identical"
      >
        <Dot tone="success" />
        <span>源码与本机已安装版本完全一致</span>
      </div>
    );
  }

  const open = openProp ?? openState;
  const activePath = selectedPathProp ?? selectedPathState;
  const activeEntry = upgradeDiff.find((entry) => entry.path === activePath) ?? upgradeDiff[0]!;
  const activeMeta = DIFF_STATUS_META[activeEntry.status];

  const handleToggle = () => {
    const next = !open;
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };

  const handleSelectPath = (nextPath: string) => {
    if (selectedPathProp === undefined) setSelectedPathState(nextPath);
    onSelectPath?.(nextPath);
  };

  const fileOptions = upgradeDiff.map((entry) => {
    const meta = DIFF_STATUS_META[entry.status];
    return {
      value: entry.path,
      label: (
        <span className="inline-flex items-center gap-1.5 font-mono text-xs">
          <Dot tone={meta.tone} />
          <span>{entry.path}</span>
          <span className="font-sans text-fg-muted">{meta.label}</span>
        </span>
      ),
    };
  });

  return (
    <div
      className="overflow-hidden rounded-md border border-line-muted"
      data-testid="extension-import-diff-preview"
    >
      <ListRow
        leading={<Dot tone="attention" />}
        title="查看与当前版本的改动"
        titleTrail={
          <span className="inline-flex items-center gap-1 text-xs text-fg-muted">
            <Count n={upgradeDiff.length} />
            <span>个文件</span>
          </span>
        }
        trailing={<Chevron open={open} className="text-fg-subtle" />}
        onClick={handleToggle}
      />

      {open && (
        <div
          className="space-y-2 border-t border-line-muted p-2.5"
          data-testid="extension-import-diff-body"
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="改动文件列表"
            value={activeEntry.path}
            onChange={handleSelectPath}
            options={fileOptions}
          />
          <div className="flex items-center justify-between gap-2 text-xs text-fg-muted">
            <span className="font-mono text-fg">{activeEntry.path}</span>
            <Badge tone={activeMeta.tone} size="sm">
              {activeMeta.label}
            </Badge>
          </div>
          <div
            className="overflow-auto rounded-md border border-line-muted"
            style={{ maxHeight: "320px" }}
          >
            <DiffViewer
              before={activeEntry.oldText}
              after={activeEntry.newText}
              language={inferDiffLanguage(activeEntry.path)}
              mode="unified"
              label={`${activeEntry.path} 版本改动对比`}
            />
          </div>
        </div>
      )}
    </div>
  );
}
