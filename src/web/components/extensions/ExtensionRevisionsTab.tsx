/**
 * Tab 2 of `ExtensionWorkbenchDrawer`:
 * Native `DiffViewer` comparing any two SQLite snapshots + revision list with
 * `已熔断` marker and one-click rollback.
 */
import { useEffect, useState } from "react";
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
  EXT_REVISION_STATUS_META,
  extractExactExtensionError,
  formatExtensionRevisionDescription,
  formatExtensionRevisionOption,
} from "./extension-helpers";

export interface ExtensionRevisionsTabProps {
  extensionName: string;
  revisions: readonly WorldExtensionRevisionRecord[];
  loading: boolean;
  errorText: string | null;
  onReload: () => Promise<void>;
  onRestored: () => Promise<void>;
}

function ExtensionDiffSection({
  revisions,
  revANum,
  revBNum,
  onChangeA,
  onChangeB,
  onSwap,
}: {
  revisions: readonly WorldExtensionRevisionRecord[];
  revANum: string;
  revBNum: string;
  onChangeA: (next: string) => void;
  onChangeB: (next: string) => void;
  onSwap: () => void;
}) {
  const revA = revisions.find((r) => String(r.revision) === revANum) ?? revisions[1] ?? revisions[0];
  const revB = revisions.find((r) => String(r.revision) === revBNum) ?? revisions[0];
  if (!revB) return null;

  const isIdenticalSource =
    revisions.length > 1 && revA !== undefined && revA.sourceCode === revB.sourceCode;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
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
        <Button
          variant="ghost"
          size="sm"
          disabled={revisions.length < 2 || revANum === revBNum}
          onClick={onSwap}
        >
          ⇄ 交换
        </Button>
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
      {isIdenticalSource ? (
        <Notice tone="info">所选两个版本源码完全一致，请切换其他版本对比。</Notice>
      ) : (
        <div
          style={{ maxHeight: "360px" }}
          className="overflow-auto rounded-md border border-line-muted"
        >
          <DiffViewer
            before={revisions.length === 1 ? "" : (revA?.sourceCode ?? "")}
            after={revB.sourceCode}
            language="javascript"
            mode="unified"
            label="扩展版本差异"
          />
        </div>
      )}
    </div>
  );
}

export function ExtensionRevisionsTab({
  extensionName,
  revisions,
  loading,
  errorText,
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
      toastSuccess(`已回滚到 v${res.revision?.revision ?? revision}`);
      await onRestored();
      await onReload();
    } catch (err) {
      toastError(extractExactExtensionError(err, `回滚到 v${revision} 失败。`));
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
          onChangeA={setRevANum}
          onChangeB={setRevBNum}
          onSwap={handleSwap}
        />
      )}

      <RuledSection
        title="快照历史"
        count={revisions.length}
        level={3}
        info="纯本地 SQLite 快照，无需 Git；扩展连续报错 3 次将自动熔断并支持一键回滚。"
        actions={
          <TextAction busy={loading} onClick={() => void onReload()}>
            刷新
          </TextAction>
        }
      >
        {!loading && revisions.length === 0 ? (
          <Notice tone="info">暂无历史快照，保存源码后将自动记录。</Notice>
        ) : (
          <div className="divide-y divide-line-muted">
            {revisions.map((rev) => {
              const st = EXT_REVISION_STATUS_META[rev.status] ?? EXT_REVISION_STATUS_META.history;
              const revStr = String(rev.revision);
              const isLatestAndCurrentB =
                revStr === revBNum && revStr === String(revisions[0]?.revision ?? "");
              return (
                <ListRow
                  key={`${rev.extName}-v${rev.revision}`}
                  leading={<Dot tone={st.tone} />}
                  title={`v${rev.revision} · ${st.label}`}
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
