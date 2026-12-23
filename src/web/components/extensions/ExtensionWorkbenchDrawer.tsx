/**
 * Right-side `Drawer` (`max-w-2xl`) workbench for a persisted World extension with 5 `Tabs`:
 * 1. `源码编辑` (`ExtensionSourceTab`, single-file or multi-file package switcher)
 * 2. `配置` (`ExtensionConfigTab`, declarative `manifest.configSchema` per-scope settings)
 * 3. `版本对比` (`ExtensionRevisionsTab`)
 * 4. `模拟试跑` (`ExtensionDryRunTab`)
 * 5. `数据与文件` (`ExtensionKvTab`, `ctx.kv` table + `ctx.files` artifact preview)
 */
import { useCallback, useEffect, useState } from "react";
import { Drawer, Tabs, TextAction } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldExtensionDataFileInfo,
  WorldExtensionDryRunResult,
  WorldExtensionKvEntry,
  WorldExtensionPackageFileInfo,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
  WorldExtensionRevisionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  listWorldExtensionRevisions,
  type WorldExtensionConfigResponse,
  type WorldExtensionPackageFileSource,
  type WorldExtensionSourceRecord,
} from "../../api-extensions";
import { extractExactExtensionError } from "./extension-helpers";
import { ExtensionConfigTab } from "./ExtensionConfigTab";
import type { ExtensionDataFilePreview } from "./ExtensionDataFilesSection";
import { ExtensionDryRunTab } from "./ExtensionDryRunTab";
import { ExtensionKvTab } from "./ExtensionKvTab";
import { ExtensionRevisionsTab } from "./ExtensionRevisionsTab";
import { ExtensionSourceTab } from "./ExtensionSourceTab";

export type ExtensionWorkbenchTab = "source" | "config" | "revisions" | "dryrun" | "kv";

export interface ExtensionWorkbenchDrawerProps {
  open: boolean;
  extension: WorldExtensionRecord | null;
  initialTab?: ExtensionWorkbenchTab;
  scopes?: readonly WorldScopeNode[];
  bindings?: readonly WorldBindingRecord[];
  defaultScopeKey?: string;
  overview?: WorldOverviewResponse | null;
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo | null;
  initialSource?: WorldExtensionSourceRecord | null;
  initialPackageFiles?: readonly WorldExtensionPackageFileInfo[];
  initialPackageFile?: WorldExtensionPackageFileSource | null;
  initialConfig?: WorldExtensionConfigResponse | null;
  initialRevisions?: readonly WorldExtensionRevisionRecord[];
  initialDryRunResult?: WorldExtensionDryRunResult | null;
  initialKvEntries?: readonly WorldExtensionKvEntry[];
  initialDataFiles?: readonly WorldExtensionDataFileInfo[];
  initialFilePreview?: ExtensionDataFilePreview | null;
  initialLogs?: readonly WorldExtensionRuntimeLogEntry[];
  initialLogStats?: WorldExtensionRuntimeLogStats | null;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

const WORKBENCH_TABS: ReadonlyArray<{ key: ExtensionWorkbenchTab; label: string }> = [
  { key: "source", label: "源码编辑" },
  { key: "config", label: "配置" },
  { key: "revisions", label: "版本对比" },
  { key: "dryrun", label: "模拟试跑" },
  { key: "kv", label: "数据与文件" },
];

export function ExtensionWorkbenchDrawer({
  open,
  extension,
  initialTab = "source",
  scopes,
  bindings,
  defaultScopeKey,
  overview,
  restrictedIsolation,
  initialSource,
  initialPackageFiles,
  initialPackageFile,
  initialConfig,
  initialRevisions,
  initialDryRunResult,
  initialKvEntries,
  initialDataFiles,
  initialFilePreview,
  initialLogs,
  initialLogStats,
  onRefresh,
  onClose,
}: ExtensionWorkbenchDrawerProps) {
  const [tab, setTab] = useState<ExtensionWorkbenchTab>(initialTab);
  const [wide, setWide] = useState(false);
  const [dryRunSignal, setDryRunSignal] = useState(0);
  const [revisions, setRevisions] = useState<WorldExtensionRevisionRecord[]>(() =>
    initialRevisions ? [...initialRevisions] : [],
  );
  const [loadingRevs, setLoadingRevs] = useState(!initialRevisions);
  const [revsError, setRevsError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
    setDryRunSignal(0);
  }, [open, extension?.name, initialTab]);

  const loadRevisions = useCallback(async () => {
    if (!extension) return;
    setLoadingRevs(true);
    setRevsError(null);
    try {
      const res = await listWorldExtensionRevisions(extension.name, 20);
      setRevisions(Array.isArray(res.revisions) ? res.revisions : []);
    } catch (err) {
      setRevsError(extractExactExtensionError(err, "加载扩展快照历史失败。"));
    } finally {
      setLoadingRevs(false);
    }
  }, [extension]);

  useEffect(() => {
    if (open && extension && !initialRevisions) {
      void loadRevisions();
    }
  }, [open, extension, initialRevisions, loadRevisions]);

  if (!extension) return null;

  const effectiveScopes = scopes ?? overview?.scopes ?? [];
  const effectiveBindings = bindings ?? overview?.bindings ?? [];
  const effectiveIsolation = restrictedIsolation ?? overview?.restrictedIsolation ?? null;

  const versionTag = extension.manifest?.version ? ` · v${extension.manifest.version}` : "";
  const drawerTitle = extension.title
    ? `${extension.title} (${extension.name}${versionTag})`
    : `${extension.name}${versionTag}`;

  return (
    <Drawer
      open={open}
      side="right"
      title={drawerTitle}
      widthClass={wide ? "max-w-5xl" : "max-w-2xl"}
      onClose={onClose}
    >
      <div className="flex items-center justify-between gap-2 px-4 pt-2">
        <Tabs<ExtensionWorkbenchTab>
          items={WORKBENCH_TABS}
          active={tab}
          onChange={(next) => {
            setDryRunSignal(0);
            setTab(next);
          }}
        />
        {(tab === "revisions" || tab === "source") && (
          <TextAction onClick={() => setWide((v) => !v)}>
            {wide ? "收窄视图" : "展开宽屏"}
          </TextAction>
        )}
      </div>

      <div className="p-4">
        {tab === "source" && (
          <ExtensionSourceTab
            extension={extension}
            restrictedIsolation={effectiveIsolation}
            initialSource={initialSource}
            initialPackageFiles={initialPackageFiles}
            initialPackageFile={initialPackageFile}
            onSaved={async () => {
              await loadRevisions();
              await onRefresh();
            }}
            onSavedAndDryRun={() => {
              setTab("dryrun");
              setDryRunSignal((n) => n + 1);
            }}
          />
        )}
        {tab === "config" && (
          <ExtensionConfigTab
            extension={extension}
            scopes={effectiveScopes}
            bindings={effectiveBindings}
            defaultScopeKey={defaultScopeKey}
            initialConfig={initialConfig}
            onRefresh={onRefresh}
            onSaved={onRefresh}
          />
        )}
        {tab === "revisions" && (
          <ExtensionRevisionsTab
            extensionName={extension.name}
            revisions={revisions}
            loading={loadingRevs}
            errorText={revsError}
            isWide={wide}
            onToggleWide={() => setWide((v) => !v)}
            onReload={loadRevisions}
            onRestored={onRefresh}
          />
        )}
        {tab === "dryrun" && (
          <ExtensionDryRunTab
            extension={extension}
            scopes={effectiveScopes}
            defaultScopeKey={defaultScopeKey}
            recentActivity={overview?.recentActivity ?? []}
            initialResult={initialDryRunResult}
            autoRunSignal={dryRunSignal}
          />
        )}
        {tab === "kv" && (
          <ExtensionKvTab
            extensionName={extension.name}
            initialEntries={initialKvEntries}
            initialDataFiles={initialDataFiles}
            initialFilePreview={initialFilePreview}
            initialLogs={initialLogs}
            initialLogStats={initialLogStats}
          />
        )}
      </div>
    </Drawer>
  );
}
