/**
 * Tab 5 of `ExtensionWorkbenchDrawer` (`数据与文件`):
 * - Upper `RuledSection`: Read-only `ctx.kv` table (`作用范围 | 键 | 值 | 更新时间`)
 * - Lower `RuledSection`: Extension-generated `ctx.files` table (`产物文件`) with inline text
 *   preview and new-window open.
 */
import { useCallback, useEffect, useState } from "react";
import {
  EmptyState,
  Input,
  Notice,
  RuledSection,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionDataFileInfo,
  WorldExtensionKvEntry,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
} from "../../../shared/vocabulary.js";
import { listWorldExtensionKv } from "../../api-extensions";
import {
  extractExactExtensionError,
  formatExtensionTimestamp,
  formatKvValuePreview,
} from "./extension-helpers";
import {
  ExtensionDataFilesSection,
  type ExtensionDataFilePreview,
} from "./ExtensionDataFilesSection";
import { ExtensionLogsSection } from "./ExtensionLogsSection";

export interface ExtensionKvTabProps {
  extensionName: string;
  initialEntries?: readonly WorldExtensionKvEntry[];
  initialDataFiles?: readonly WorldExtensionDataFileInfo[];
  initialFilePreview?: ExtensionDataFilePreview | null;
  initialLogs?: readonly WorldExtensionRuntimeLogEntry[];
  initialLogStats?: WorldExtensionRuntimeLogStats | null;
}

export function ExtensionKvTab({
  extensionName,
  initialEntries,
  initialDataFiles,
  initialFilePreview,
  initialLogs,
  initialLogStats,
}: ExtensionKvTabProps) {
  const [entries, setEntries] = useState<WorldExtensionKvEntry[]>(() =>
    initialEntries ? [...initialEntries] : [],
  );
  const [prefix, setPrefix] = useState("");
  const [loading, setLoading] = useState(!initialEntries);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadEntries = useCallback(
    async (prefixFilter?: string) => {
      setLoading(true);
      setErrorText(null);
      try {
        const res = await listWorldExtensionKv(extensionName, {
          ...(prefixFilter?.trim() ? { prefix: prefixFilter.trim() } : {}),
        });
        setEntries(Array.isArray(res.entries) ? res.entries : []);
      } catch (err) {
        setErrorText(extractExactExtensionError(err, "加载扩展状态数据失败。"));
      } finally {
        setLoading(false);
      }
    },
    [extensionName],
  );

  useEffect(() => {
    if (initialEntries) return;
    void loadEntries();
  }, [initialEntries, loadEntries]);

  return (
    <div data-testid={`extension-kv-${extensionName}`} className="space-y-4">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            aria-label="按前缀筛选状态键"
            size="sm"
            value={prefix}
            placeholder="按键名前缀筛选（可选）"
            onChange={(e) => setPrefix(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void loadEntries(prefix);
            }}
          />
        </div>
        <TextAction busy={loading} onClick={() => void loadEntries(prefix)}>
          查询
        </TextAction>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}

      <RuledSection
        title="隔离 KV 存储"
        count={entries.length}
        level={3}
        info="每个扩展拥有独立命名空间的本地 SQLite 键值存储，可安全保存签到积分、计数和游标。"
        actions={
          <TextAction busy={loading} onClick={() => void loadEntries(prefix)}>
            刷新
          </TextAction>
        }
      >
        {!loading && entries.length === 0 ? (
          <EmptyState
            title="暂无状态数据"
            description="插件通过 ctx.kv.set() 写入的数据会在此只读展示。"
          />
        ) : (
          <Table size="sm" caption="扩展状态数据">
            <TableHead>
              <TableHeaderCell>作用范围</TableHeaderCell>
              <TableHeaderCell>键</TableHeaderCell>
              <TableHeaderCell>值</TableHeaderCell>
              <TableHeaderCell>更新时间</TableHeaderCell>
            </TableHead>
            <TableBody>
              {entries.map((entry) => (
                <TableRow key={`${entry.scopeKey}:${entry.key}`}>
                  <TableCell>
                    <span className="font-mono text-xs text-fg-subtle">{entry.scopeKey}</span>
                  </TableCell>
                  <TableCell nowrap>
                    <span className="font-mono text-xs font-medium text-fg">{entry.key}</span>
                  </TableCell>
                  <TableCell>
                    <span className="font-mono text-xs text-fg-muted break-all">
                      {formatKvValuePreview(entry.value)}
                    </span>
                  </TableCell>
                  <TableCell nowrap>
                    <span className="text-xs tabular-nums text-fg-muted">
                      {formatExtensionTimestamp(entry.updatedAt)}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </RuledSection>

      <ExtensionDataFilesSection
        extensionName={extensionName}
        initialFiles={initialDataFiles}
        initialPreview={initialFilePreview}
      />

      <ExtensionLogsSection
        extensionName={extensionName}
        initialLogs={initialLogs}
        initialStats={initialLogStats}
      />
    </div>
  );
}
