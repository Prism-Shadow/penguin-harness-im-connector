/**
 * Right-side `Drawer` (`max-w-2xl`) workbench for a persisted World extension with 4 `Tabs`:
 * 1. `源码编辑` (`ExtensionSourceTab`)
 * 2. `版本对比` (`ExtensionRevisionsTab`)
 * 3. `模拟试跑` (`ExtensionDryRunTab`)
 * 4. `状态数据` (`ExtensionKvTab`)
 */
import { useCallback, useEffect, useState } from "react";
import { Drawer, Tabs } from "@prismshadow/penguin-ui";
import type {
  WorldExtensionDryRunResult,
  WorldExtensionKvEntry,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldOverviewResponse,
} from "../../../shared/vocabulary.js";
import { listWorldExtensionRevisions, type WorldExtensionSourceRecord } from "../../api-extensions";
import { extractExactExtensionError } from "./extension-helpers";
import { ExtensionDryRunTab } from "./ExtensionDryRunTab";
import { ExtensionKvTab } from "./ExtensionKvTab";
import { ExtensionRevisionsTab } from "./ExtensionRevisionsTab";
import { ExtensionSourceTab } from "./ExtensionSourceTab";

export type ExtensionWorkbenchTab = "source" | "revisions" | "dryrun" | "kv";

export interface ExtensionWorkbenchDrawerProps {
  open: boolean;
  extension: WorldExtensionRecord | null;
  initialTab?: ExtensionWorkbenchTab;
  defaultScopeKey?: string;
  overview?: WorldOverviewResponse | null;
  initialSource?: WorldExtensionSourceRecord | null;
  initialRevisions?: readonly WorldExtensionRevisionRecord[];
  initialDryRunResult?: WorldExtensionDryRunResult | null;
  initialKvEntries?: readonly WorldExtensionKvEntry[];
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

const WORKBENCH_TABS: ReadonlyArray<{ key: ExtensionWorkbenchTab; label: string }> = [
  { key: "source", label: "源码编辑" },
  { key: "revisions", label: "版本对比" },
  { key: "dryrun", label: "模拟试跑" },
  { key: "kv", label: "状态数据" },
];

export function ExtensionWorkbenchDrawer({
  open,
  extension,
  initialTab = "source",
  defaultScopeKey,
  overview,
  initialSource,
  initialRevisions,
  initialDryRunResult,
  initialKvEntries,
  onRefresh,
  onClose,
}: ExtensionWorkbenchDrawerProps) {
  const [tab, setTab] = useState<ExtensionWorkbenchTab>(initialTab);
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

  return (
    <Drawer
      open={open}
      side="right"
      title={extension.title ? `${extension.title} (${extension.name})` : extension.name}
      widthClass="max-w-2xl"
      onClose={onClose}
    >
      <div className="px-4 pt-2">
        <Tabs<ExtensionWorkbenchTab>
          items={WORKBENCH_TABS}
          active={tab}
          onChange={(next) => {
            setDryRunSignal(0);
            setTab(next);
          }}
        />
      </div>

      <div className="p-4">
        {tab === "source" && (
          <ExtensionSourceTab
            extension={extension}
            initialSource={initialSource}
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
        {tab === "revisions" && (
          <ExtensionRevisionsTab
            extensionName={extension.name}
            revisions={revisions}
            loading={loadingRevs}
            errorText={revsError}
            onReload={loadRevisions}
            onRestored={onRefresh}
          />
        )}
        {tab === "dryrun" && (
          <ExtensionDryRunTab
            extension={extension}
            defaultScopeKey={defaultScopeKey}
            recentActivity={overview?.recentActivity ?? []}
            initialResult={initialDryRunResult}
            autoRunSignal={dryRunSignal}
          />
        )}
        {tab === "kv" && (
          <ExtensionKvTab extensionName={extension.name} initialEntries={initialKvEntries} />
        )}
      </div>
    </Drawer>
  );
}
