/**
 * Lower section of the `数据与文件` tab (`ExtensionKvTab`):
 * Lists extension-generated data files (`ctx.files`) with inline text preview
 * (`.md` / `.json` / `.txt` / `.jsonl`) and new-tab open (`.html` / `.png` / `.svg`).
 */
import { useCallback, useEffect, useState } from "react";
import {
  CopyButton,
  EmptyState,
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
import type { WorldExtensionDataFileInfo } from "../../../shared/vocabulary.js";
import {
  buildWorldExtensionDataFileUrl,
  fetchWorldExtensionDataFileText,
  listWorldExtensionDataFiles,
} from "../../api-extensions";
import {
  extractExactExtensionError,
  formatExtensionFileSize,
  formatExtensionTimestamp,
  isExtensionTextPreviewable,
} from "./extension-helpers";

export interface ExtensionDataFilePreview {
  relPath: string;
  content: string;
}

export interface ExtensionDataFilesSectionProps {
  extensionName: string;
  initialFiles?: readonly WorldExtensionDataFileInfo[];
  initialPreview?: ExtensionDataFilePreview | null;
}

function formatPreviewContent(relPath: string, raw: string): string {
  if (/\.json$/i.test(relPath)) {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

function ExtensionDataFilesTable({
  extensionName,
  files,
  previewingPath,
  onPreview,
}: {
  extensionName: string;
  files: readonly WorldExtensionDataFileInfo[];
  previewingPath: string | null;
  onPreview: (file: WorldExtensionDataFileInfo) => void;
}) {
  return (
    <Table size="sm" caption="扩展产物文件">
      <TableHead>
        <TableHeaderCell>文件名</TableHeaderCell>
        <TableHeaderCell>大小</TableHeaderCell>
        <TableHeaderCell>更新时间</TableHeaderCell>
        <TableHeaderCell align="right">操作</TableHeaderCell>
      </TableHead>
      <TableBody>
        {files.map((file) => {
          const href = file.url || buildWorldExtensionDataFileUrl(extensionName, file.relPath);
          const canPreview = isExtensionTextPreviewable(file);
          return (
            <TableRow key={file.relPath}>
              <TableCell>
                <span className="font-mono text-xs font-medium text-fg break-all">
                  {file.relPath}
                </span>
              </TableCell>
              <TableCell nowrap>
                <span className="text-xs tabular-nums text-fg-muted">
                  {formatExtensionFileSize(file.size)}
                </span>
              </TableCell>
              <TableCell nowrap>
                <span className="text-xs tabular-nums text-fg-muted">
                  {formatExtensionTimestamp(file.updatedAt)}
                </span>
              </TableCell>
              <TableCell align="right" nowrap>
                <span className="inline-flex items-center gap-3">
                  {canPreview && (
                    <TextAction
                      busy={previewingPath === file.relPath}
                      onClick={() => onPreview(file)}
                    >
                      预览
                    </TextAction>
                  )}
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-fg-subtle underline-offset-2 hover:text-fg hover:underline"
                  >
                    新窗口打开
                  </a>
                </span>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function ExtensionDataFilePreviewBox({
  extensionName,
  preview,
  onClose,
}: {
  extensionName: string;
  preview: ExtensionDataFilePreview;
  onClose: () => void;
}) {
  return (
    <div
      data-testid={`extension-data-file-preview-${extensionName}`}
      className="space-y-2 rounded-md border border-line-muted bg-surface p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs font-medium text-fg break-all">
          预览：{preview.relPath}
        </span>
        <span className="inline-flex items-center gap-2">
          <CopyButton text={preview.content} label="复制内容" size="sm" />
          <TextAction onClick={onClose}>关闭</TextAction>
        </span>
      </div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-muted bg-surface p-3 font-mono text-xs text-fg">
        {preview.content}
      </pre>
    </div>
  );
}

export function ExtensionDataFilesSection({
  extensionName,
  initialFiles,
  initialPreview = null,
}: ExtensionDataFilesSectionProps) {
  const [files, setFiles] = useState<WorldExtensionDataFileInfo[]>(() =>
    initialFiles ? [...initialFiles] : [],
  );
  const [loading, setLoading] = useState(!initialFiles);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExtensionDataFilePreview | null>(initialPreview);
  const [previewingPath, setPreviewingPath] = useState<string | null>(null);

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await listWorldExtensionDataFiles(extensionName);
      setFiles(Array.isArray(res.files) ? res.files : []);
    } catch (err) {
      setErrorText(extractExactExtensionError(err, "加载扩展产物文件列表失败。"));
    } finally {
      setLoading(false);
    }
  }, [extensionName]);

  useEffect(() => {
    if (initialFiles) return;
    void loadFiles();
  }, [initialFiles, loadFiles]);

  const handlePreview = async (file: WorldExtensionDataFileInfo) => {
    setPreviewingPath(file.relPath);
    setErrorText(null);
    try {
      const raw = file.url
        ? await fetchWorldExtensionDataFileText(file.url)
        : await fetchWorldExtensionDataFileText(extensionName, file.relPath);
      setPreview({ relPath: file.relPath, content: formatPreviewContent(file.relPath, raw) });
    } catch (err) {
      setErrorText(extractExactExtensionError(err, `预览文件 ${file.relPath} 失败。`));
    } finally {
      setPreviewingPath(null);
    }
  };

  return (
    <div data-testid={`extension-data-files-${extensionName}`} className="space-y-3">
      {errorText && <Notice tone="danger">{errorText}</Notice>}

      <RuledSection
        title="产物文件"
        count={files.length}
        level={3}
        info="扩展通过 ctx.files 写入的报告、图表、JSON 与 HTML 产物会在此展示，支持在线预览或新窗口打开。"
        actions={
          <TextAction busy={loading} onClick={() => void loadFiles()}>
            刷新
          </TextAction>
        }
      >
        {!loading && files.length === 0 ? (
          <EmptyState
            title="暂无产物文件"
            description="扩展通过 ctx.files.write() 生成的文档、报告或图表会在此展示。"
          />
        ) : (
          <ExtensionDataFilesTable
            extensionName={extensionName}
            files={files}
            previewingPath={previewingPath}
            onPreview={(file) => void handlePreview(file)}
          />
        )}
      </RuledSection>

      {preview && (
        <ExtensionDataFilePreviewBox
          extensionName={extensionName}
          preview={preview}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}
