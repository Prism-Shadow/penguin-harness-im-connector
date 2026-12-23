/**
 * State hook for `ExtensionSourceTab`:
 * - Level 1 single-file extensions: uses `fetchWorldExtensionSource` / `saveWorldExtensionSource`.
 * - Level 2 directory packages (`packageKind === "directory"` or > 1 package files):
 *   lists editable files via `listWorldExtensionPackageFiles`, switches files via
 *   `fetchWorldExtensionPackageFile`, and saves via `saveWorldExtensionPackageFile`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldExtensionMode,
  WorldExtensionPackageFileInfo,
  WorldExtensionRecord,
} from "../../../shared/vocabulary.js";
import {
  fetchWorldExtensionPackageFile,
  fetchWorldExtensionSource,
  listWorldExtensionPackageFiles,
  patchWorldExtension,
  reloadWorldExtension,
  saveWorldExtensionPackageFile,
  saveWorldExtensionSource,
  type WorldExtensionPackageFileSource,
  type WorldExtensionSourceRecord,
} from "../../api-extensions";
import { extractExactExtensionError } from "./extension-helpers";

export type ExtensionSourceSavingMode = null | "save" | "save_and_run" | "reload";

export interface UseExtensionSourceStateArgs {
  extension: WorldExtensionRecord;
  initialSource?: WorldExtensionSourceRecord | null;
  initialPackageFiles?: readonly WorldExtensionPackageFileInfo[];
  initialPackageFile?: WorldExtensionPackageFileSource | null;
  onSaved: () => Promise<void>;
  onSavedAndDryRun?: () => void;
}

function pickInitialRelPath(
  files: readonly WorldExtensionPackageFileInfo[],
  entry?: string,
): string {
  const editable = files.filter((f) => f.editable !== false);
  const pool = editable.length > 0 ? editable : files;
  if (entry) {
    const cleanEntry = entry.replace(/^\.\//, "");
    const match = pool.find((f) => f.relPath === cleanEntry);
    if (match) return match.relPath;
  }
  const indexHit = pool.find((f) => f.relPath === "index.mjs");
  return indexHit?.relPath ?? pool[0]?.relPath ?? "";
}

function toMetaFromPackageFile(
  extension: WorldExtensionRecord,
  file: WorldExtensionPackageFileSource,
): WorldExtensionSourceRecord {
  const displayPath = extension.packageDir
    ? `${extension.packageDir}/${file.relPath}`
    : file.relPath;
  return {
    name: file.name,
    filePath: displayPath,
    content: file.content,
    sha256: file.sha256,
    activeRevision: extension.activeRevision,
    updatedAt: file.updatedAt,
  };
}

async function persistExtensionSource({
  extension,
  isMultiFile,
  selectedRelPath,
  code,
  note,
}: {
  extension: WorldExtensionRecord;
  isMultiFile: boolean;
  selectedRelPath: string;
  code: string;
  note: string;
}): Promise<{ nextSource: WorldExtensionSourceRecord; toastText: string }> {
  const trimmedNote = note.trim();
  if (isMultiFile && selectedRelPath) {
    const res = await saveWorldExtensionPackageFile(extension.name, {
      relPath: selectedRelPath,
      content: code,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
    const nextRev =
      res.revision?.revision ?? res.extension?.activeRevision ?? extension.activeRevision;
    return {
      nextSource: {
        name: extension.name,
        filePath: extension.packageDir ? `${extension.packageDir}/${res.relPath}` : res.relPath,
        content: code,
        sha256: res.sha256,
        activeRevision: nextRev,
        updatedAt: new Date().toISOString(),
      },
      toastText: res.revision
        ? `已保存 ${res.relPath}（快照 v${res.revision.revision}）`
        : `已保存 ${res.relPath} 并热重载`,
    };
  }
  const res = await saveWorldExtensionSource(extension.name, {
    content: code,
    ...(trimmedNote ? { note: trimmedNote } : {}),
  });
  return {
    nextSource: res.source,
    toastText: `已保存并生成快照 v${res.revision.revision}`,
  };
}

async function fetchInitialExtensionState(
  extension: WorldExtensionRecord,
): Promise<{
  files: WorldExtensionPackageFileInfo[];
  relPath: string;
  source: WorldExtensionSourceRecord;
}> {
  if (extension.packageKind === "directory") {
    const listed = await listWorldExtensionPackageFiles(extension.name);
    const files = Array.isArray(listed.files) ? listed.files : [];
    const target = pickInitialRelPath(files, extension.manifest?.entry);
    if (target) {
      const file = await fetchWorldExtensionPackageFile(extension.name, target);
      return { files, relPath: file.relPath, source: toMetaFromPackageFile(extension, file) };
    }
  }
  const single = await fetchWorldExtensionSource(extension.name);
  return { files: [], relPath: "", source: single };
}

function useExtensionModeState(
  extension: WorldExtensionRecord,
  onSaved: () => Promise<void>,
) {
  const [mode, setMode] = useState<WorldExtensionMode>(extension.mode);
  const [patchingMode, setPatchingMode] = useState(false);

  useEffect(() => {
    setMode(extension.mode);
  }, [extension.mode, extension.name]);

  const handleToggleMode = async (restricted: boolean) => {
    const nextMode: WorldExtensionMode = restricted ? "restricted" : "standard";
    setPatchingMode(true);
    try {
      await patchWorldExtension(extension.name, { mode: nextMode });
      setMode(nextMode);
      toastSuccess(restricted ? "已切换为受限模式" : "已切换为标准模式");
      await onSaved();
    } catch (err) {
      toastError(extractExactExtensionError(err, "切换运行模式失败。"));
    } finally {
      setPatchingMode(false);
    }
  };

  return { mode, patchingMode, handleToggleMode };
}

export function useExtensionSourceState({
  extension,
  initialSource = null,
  initialPackageFiles,
  initialPackageFile = null,
  onSaved,
  onSavedAndDryRun,
}: UseExtensionSourceStateArgs) {
  const [packageFiles, setPackageFiles] = useState<WorldExtensionPackageFileInfo[]>(() =>
    initialPackageFiles ? [...initialPackageFiles] : [],
  );
  const [selectedRelPath, setSelectedRelPath] = useState<string>(
    () =>
      initialPackageFile?.relPath ??
      (initialPackageFiles?.length
        ? pickInitialRelPath(initialPackageFiles, extension.manifest?.entry)
        : ""),
  );
  const [source, setSource] = useState<WorldExtensionSourceRecord | null>(() =>
    initialPackageFile ? toMetaFromPackageFile(extension, initialPackageFile) : initialSource,
  );
  const [code, setCode] = useState(initialPackageFile?.content ?? initialSource?.content ?? "");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(!initialSource && !initialPackageFile);
  const [savingMode, setSavingMode] = useState<ExtensionSourceSavingMode>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const { mode, patchingMode, handleToggleMode } = useExtensionModeState(extension, onSaved);

  const editableFiles = useMemo(() => {
    const filtered = packageFiles.filter((f) => f.editable !== false);
    return filtered.length > 0 ? filtered : packageFiles;
  }, [packageFiles]);
  const isMultiFile = extension.packageKind === "directory" || editableFiles.length > 1;

  useEffect(() => {
    if (initialSource || initialPackageFile) return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    void fetchInitialExtensionState(extension)
      .then((res) => {
        if (!alive) return;
        setPackageFiles(res.files);
        setSelectedRelPath(res.relPath);
        setSource(res.source);
        setCode(res.source.content);
      })
      .catch((err) => {
        if (alive) setLoadError(extractExactExtensionError(err, "读取扩展源码失败。"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [extension, initialSource, initialPackageFile]);

  const handleSelectPackageFile = useCallback(
    async (nextRelPath: string) => {
      if (!nextRelPath || nextRelPath === selectedRelPath) return;
      setLoading(true);
      setLoadError(null);
      setSaveError(null);
      try {
        const file = await fetchWorldExtensionPackageFile(extension.name, nextRelPath);
        setSelectedRelPath(file.relPath);
        setSource(toMetaFromPackageFile(extension, file));
        setCode(file.content);
      } catch (err) {
        setLoadError(extractExactExtensionError(err, `读取文件 ${nextRelPath} 失败。`));
      } finally {
        setLoading(false);
      }
    },
    [extension, selectedRelPath],
  );

  const handleSave = async (runAfter: boolean) => {
    setSavingMode(runAfter ? "save_and_run" : "save");
    setSaveError(null);
    try {
      const { nextSource, toastText } = await persistExtensionSource({
        extension,
        isMultiFile,
        selectedRelPath,
        code,
        note,
      });
      setSource(nextSource);
      setCode(nextSource.content);
      setNote("");
      toastSuccess(toastText);
      await onSaved();
      if (runAfter) onSavedAndDryRun?.();
    } catch (err) {
      setSaveError(extractExactExtensionError(err, "保存扩展源码失败。"));
    } finally {
      setSavingMode(null);
    }
  };

  const handleReload = async () => {
    setSavingMode("reload");
    setSaveError(null);
    try {
      await reloadWorldExtension(extension.name);
      toastSuccess(`已热重载「${extension.name}」`);
      await onSaved();
    } catch (err) {
      const msg = extractExactExtensionError(err, "热重载扩展失败。");
      setSaveError(msg);
      toastError(msg);
    } finally {
      setSavingMode(null);
    }
  };

  const handleReset = () => {
    if (!source) return;
    setCode(source.content);
    setSaveError(null);
  };

  return {
    isMultiFile, editableFiles, selectedRelPath, source, code, setCode, note, setNote,
    mode, loading, savingMode, patchingMode, loadError, saveError,
    handleSelectPackageFile, handleSave, handleReload, handleToggleMode, handleReset,
  };
}
