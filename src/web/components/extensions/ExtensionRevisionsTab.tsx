/**
 * Tab 3 of `ExtensionWorkbenchDrawer`:
 * Multi-file package `DiffViewer` comparing any two SQLite snapshots (including
 * `templates/*`, `lib/*`, `manifest.json`, `SKILL.md`, and `index.mjs`),
 * semantic version + changelog summary bar, expandable wide viewport, and
 * one-click full-package rollback.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  DiffViewer,
  Dot,
  ListRow,
  Notice,
  RuledSection,
  Select,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldExtensionRevisionRecord } from "../../../shared/vocabulary.js";
import { rollbackWorldExtensionRevision } from "../../api-extensions";
import {
  computeExtensionRevisionFileDiffs,
  detectExtensionDiffLanguage,
  EXT_REVISION_STATUS_META,
  extractExactExtensionError,
  formatExtensionRevisionDescription,
  formatExtensionRevisionOption,
  formatExtensionTimestamp,
  type ExtensionRevisionFileDiffItem,
} from "./extension-helpers";

export interface ExtensionRevisionsTabProps {
  extensionName: string;
  revisions: readonly WorldExtensionRevisionRecord[];
  loading: boolean;
  errorText: string | null;
  isWide?: boolean;
  onToggleWide?: () => void;
  onReload: () => Promise<void>;
  onRestored: () => Promise<void>;
}

const FILE_STATUS_LABEL: Readonly<Record<ExtensionRevisionFileDiffItem["status"], string>> = {
  added: "新增",
  modified: "修改",
  removed: "删除",
  unchanged: "未变",
};

function RevisionChangelogSummary({
  revB,
  changedFiles,
  totalAdded,
  totalRemoved,
  isWide,
  onToggleWide,
}: {
  revB: WorldExtensionRevisionRecord;
  changedFiles: readonly ExtensionRevisionFileDiffItem[];
  totalAdded: number;
  totalRemoved: number;
  isWide?: boolean;
  onToggleWide?: () => void;
}) {
  const noteText =
    revB.note?.trim() && revB.note.trim() !== "reload"
      ? revB.note.trim()
      : "未填写变更说明（建议更新扩展时传入 note 变更日志）";
  const verSuffix = revB.version ? ` · v${revB.version}` : "";

  return (
    <div
      data-testid="extension-revision-changelog"
      className="rounded-md border border-line-muted bg-surface-muted/40 px-3 py-2.5 text-xs space-y-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-fg">
          变更日志 · rev #{revB.revision}
          {verSuffix}
        </span>
        <span className="inline-flex items-center gap-3 text-fg-muted">
          <span>
            {changedFiles.length} 个文件变动（+{totalAdded} / -{totalRemoved} 行）
          </span>
          {onToggleWide && (
            <TextAction onClick={onToggleWide}>
              {isWide ? "收窄对比" : "宽屏对比"}
            </TextAction>
          )}
        </span>
      </div>
      <p className="text-fg-muted leading-relaxed">{noteText}</p>
      {revB.createdAt && (
        <div className="text-[11px] text-fg-muted/80">
          记录时间：{formatExtensionTimestamp(revB.createdAt)} · SHA {revB.contentSha256.slice(0, 8)}
        </div>
      )}
    </div>
  );
}

function ExtensionDiffFileSwitcher({
  allFileDiffs,
  changedFileDiffs,
  visibleFileDiffs,
  activeRelPath,
  showUnchanged,
  onSelect,
  onToggleShowUnchanged,
}: {
  allFileDiffs: readonly ReturnType<typeof computeExtensionRevisionFileDiffs>[number][];
  changedFileDiffs: readonly ReturnType<typeof computeExtensionRevisionFileDiffs>[number][];
  visibleFileDiffs: readonly ReturnType<typeof computeExtensionRevisionFileDiffs>[number][];
  activeRelPath: string;
  showUnchanged: boolean;
  onSelect: (relPath: string) => void;
  onToggleShowUnchanged: () => void;
}) {
  return (
    <div
      data-testid="extension-revision-file-switcher"
      className="flex flex-wrap items-center gap-1.5"
    >
      {visibleFileDiffs.map((f) => {
        const isSelected = activeRelPath === f.relPath;
        return (
          <Button
            key={f.relPath}
            size="sm"
            variant={isSelected ? "secondary" : "ghost"}
            onClick={() => onSelect(f.relPath)}
          >
            <span className="font-mono text-xs">{f.relPath}</span>
            <span className="ml-1.5 text-[11px] text-fg-muted">
              {f.status === "unchanged"
                ? FILE_STATUS_LABEL.unchanged
                : `+${f.addedLines}/-${f.removedLines}`}
            </span>
          </Button>
        );
      })}
      {allFileDiffs.length > changedFileDiffs.length && (
        <TextAction onClick={onToggleShowUnchanged}>
          {showUnchanged
            ? "仅看改动文件"
            : `显示全部 ${allFileDiffs.length} 个文件`}
        </TextAction>
      )}
    </div>
  );
}

function ExtensionDiffSection({
  revisions,
  revANum,
  revBNum,
  isWide,
  onToggleWide,
  onChangeA,
  onChangeB,
  onSwap,
}: {
  revisions: readonly WorldExtensionRevisionRecord[];
  revANum: string;
  revBNum: string;
  isWide?: boolean;
  onToggleWide?: () => void;
  onChangeA: (next: string) => void;
  onChangeB: (next: string) => void;
  onSwap: () => void;
}) {
  const revA = revisions.find((r) => String(r.revision) === revANum) ?? revisions[1] ?? revisions[0];
  const revB = revisions.find((r) => String(r.revision) === revBNum) ?? revisions[0];
  const [selectedFile, setSelectedFile] = useState("");
  const [showUnchanged, setShowUnchanged] = useState(false);

  const allFileDiffs = useMemo(
    () => (revB ? computeExtensionRevisionFileDiffs(revA, revB, revisions.length === 1) : []),
    [revA, revB, revisions.length],
  );
  const changedFileDiffs = useMemo(
    () => allFileDiffs.filter((f) => f.status !== "unchanged"),
    [allFileDiffs],
  );
  const visibleFileDiffs = showUnchanged ? allFileDiffs : changedFileDiffs;

  useEffect(() => {
    const preferred = changedFileDiffs[0] ?? allFileDiffs[0];
    setSelectedFile((prev) =>
      visibleFileDiffs.some((f) => f.relPath === prev) ? prev : (preferred?.relPath ?? ""),
    );
  }, [allFileDiffs, changedFileDiffs, visibleFileDiffs]);

  if (!revB) return null;

  const activeFile =
    allFileDiffs.find((f) => f.relPath === selectedFile) ??
    changedFileDiffs[0] ??
    allFileDiffs[0];
  const isIdentical = revisions.length > 1 && changedFileDiffs.length === 0;
  const totalAdded = changedFileDiffs.reduce((sum, f) => sum + f.addedLines, 0);
  const totalRemoved = changedFileDiffs.reduce((sum, f) => sum + f.removedLines, 0);
  const hasMultiFile = allFileDiffs.length > 1;
  const legacySingleOnly =
    revisions.length > 1 &&
    !revB.files &&
    (!revA || !revA.files);

  return (
    <div className="space-y-3">
      <div className="flex items-end gap-2">
        <div className="flex-1 min-w-0">
          <Select
            label="对比版本 A"
            size="sm"
            value={revANum}
            onChange={(e) => onChangeA(e.target.value)}
          >
            {revisions.map((r) => (
              <option key={`a-${r.revision}`} value={String(r.revision)}>
                {formatExtensionRevisionOption(r)}
              </option>
            ))}
          </Select>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={revisions.length < 2 || revANum === revBNum}
          onClick={onSwap}
        >
          ⇄ 交换
        </Button>
        <div className="flex-1 min-w-0">
          <Select
            label="对比版本 B"
            size="sm"
            value={revBNum}
            onChange={(e) => onChangeB(e.target.value)}
          >
            {revisions.map((r) => (
              <option key={`b-${r.revision}`} value={String(r.revision)}>
                {formatExtensionRevisionOption(r)}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <RevisionChangelogSummary
        revB={revB}
        changedFiles={changedFileDiffs}
        totalAdded={totalAdded}
        totalRemoved={totalRemoved}
        {...(isWide !== undefined ? { isWide } : {})}
        {...(onToggleWide ? { onToggleWide } : {})}
      />

      {legacySingleOnly && (
        <Notice tone="info">
          历史旧快照仅记录了入口文件源码；后续通过保存/重载产生的新快照将自动收录整包全部文件（含模板、库与 manifest.json）。
        </Notice>
      )}

      {hasMultiFile && (
        <ExtensionDiffFileSwitcher
          allFileDiffs={allFileDiffs}
          changedFileDiffs={changedFileDiffs}
          visibleFileDiffs={visibleFileDiffs}
          activeRelPath={activeFile?.relPath ?? ""}
          showUnchanged={showUnchanged}
          onSelect={setSelectedFile}
          onToggleShowUnchanged={() => setShowUnchanged((v) => !v)}
        />
      )}

      {isIdentical ? (
        <Notice tone="info">所选两个版本全部文件内容完全一致，请切换其他版本对比。</Notice>
      ) : activeFile ? (
        <div
          style={{
            minHeight: "320px",
            maxHeight: isWide ? "66vh" : "520px",
          }}
          className="overflow-auto rounded-md border border-line-muted"
        >
          <DiffViewer
            before={activeFile.before}
            after={activeFile.after}
            language={detectExtensionDiffLanguage(activeFile.relPath)}
            mode="unified"
            label={`${activeFile.relPath} · ${FILE_STATUS_LABEL[activeFile.status]} (+${activeFile.addedLines} / -${activeFile.removedLines})`}
          />
        </div>
      ) : null}
    </div>
  );
}

export function ExtensionRevisionsTab({
  extensionName,
  revisions,
  loading,
  errorText,
  isWide,
  onToggleWide,
  onReload,
  onRestored,
}: ExtensionRevisionsTabProps) {
  const [revANum, setRevANum] = useState("");
  const [revBNum, setRevBNum] = useState("");
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  useEffect(() => {
    const latest = revisions[0];
    const prev = revisions[1] ?? latest;
    setRevANum(prev ? String(prev.revision) : "");
    setRevBNum(latest ? String(latest.revision) : "");
  }, [revisions]);

  const handleSwap = () => {
    setRevANum(revBNum);
    setRevBNum(revANum);
  };

  const handleCompareRevision = (revision: number) => {
    const target = String(revision);
    const latest = revisions[0] ? String(revisions[0].revision) : "";
    setRevANum(target);
    if (revBNum === target && latest && latest !== target) {
      setRevBNum(latest);
    }
  };

  const handleRollback = async (revision: number) => {
    setRollingBackRev(revision);
    try {
      const res = await rollbackWorldExtensionRevision(extensionName, revision);
      const verTag = res.revision?.version ? ` (v${res.revision.version})` : "";
      toastSuccess(`已整包回滚到 rev #${res.revision?.revision ?? revision}${verTag}`);
      await onRestored();
      await onReload();
    } catch (err) {
      toastError(extractExactExtensionError(err, `回滚到 rev #${revision} 失败。`));
    } finally {
      setRollingBackRev(null);
    }
  };

  return (
    <div data-testid={`extension-revisions-${extensionName}`} className="space-y-4">
      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {revisions.length > 0 && (
        <ExtensionDiffSection
          revisions={revisions}
          revANum={revANum}
          revBNum={revBNum}
          {...(isWide !== undefined ? { isWide } : {})}
          {...(onToggleWide ? { onToggleWide } : {})}
          onChangeA={setRevANum}
          onChangeB={setRevBNum}
          onSwap={handleSwap}
        />
      )}

      <RuledSection
        title="快照历史与变更日志"
        count={revisions.length}
        level={3}
        info="纯本地 SQLite 整包快照，无需 Git；目录型扩展记录包内全部可编辑文件与语义版本号，连续报错 3 次自动熔断并支持一键整包回滚。"
        actions={
          <TextAction busy={loading} onClick={() => void onReload()}>
            刷新
          </TextAction>
        }
      >
        {!loading && revisions.length === 0 ? (
          <Notice tone="info">暂无历史快照，保存源码或包内文件后将自动记录。</Notice>
        ) : (
          <div className="divide-y divide-line-muted">
            {revisions.map((rev) => {
              const st = EXT_REVISION_STATUS_META[rev.status] ?? EXT_REVISION_STATUS_META.history;
              const revStr = String(rev.revision);
              const isLatestAndCurrentB =
                revStr === revBNum && revStr === String(revisions[0]?.revision ?? "");
              const verTag = rev.version ? ` · v${rev.version}` : "";
              return (
                <ListRow
                  key={`${rev.extName}-v${rev.revision}`}
                  leading={<Dot tone={st.tone} />}
                  title={`rev #${rev.revision}${verTag} · ${st.label}`}
                  description={formatExtensionRevisionDescription(rev) || undefined}
                  meta={<span className="font-mono">{rev.contentSha256.slice(0, 8)}</span>}
                  trailing={
                    <span className="inline-flex items-center gap-3">
                      <TextAction
                        disabled={revisions.length < 2 || isLatestAndCurrentB}
                        onClick={() => handleCompareRevision(rev.revision)}
                      >
                        对比
                      </TextAction>
                      <TextAction
                        busy={rollingBackRev === rev.revision}
                        disabled={rev.status === "active" || rollingBackRev !== null}
                        onClick={() => void handleRollback(rev.revision)}
                      >
                        回滚
                      </TextAction>
                    </span>
                  }
                />
              );
            })}
          </div>
        )}
      </RuledSection>
    </div>
  );
}
