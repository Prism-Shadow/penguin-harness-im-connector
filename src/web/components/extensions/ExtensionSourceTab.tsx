/**
 * Tab 1 of `ExtensionWorkbenchDrawer`:
 * - Reuses `LineNumberCodeEditor` (380px synced line numbers, wrap toggle, Tab=2 spaces)
 * - Supports `保存快照`, `保存并试跑`, and `热重载`
 * - Folds `运行模式` (`标准模式` vs `受限模式` switch) inside a default-closed `CollapsibleSection`.
 */
import { useEffect, useState } from "react";
import {
  Button,
  CollapsibleSection,
  CopyButton,
  InfoPopover,
  Input,
  KeyValue,
  KeyValueRow,
  Notice,
  PrefRow,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldExtensionMode, WorldExtensionRecord } from "../../../shared/vocabulary.js";
import {
  fetchWorldExtensionSource,
  patchWorldExtension,
  reloadWorldExtension,
  saveWorldExtensionSource,
  type WorldExtensionSourceRecord,
} from "../../api-extensions";
import { LineNumberCodeEditor } from "../FilterSourceEditor";
import { extractExactExtensionError } from "./extension-helpers";

type SavingMode = null | "save" | "save_and_run" | "reload";

export interface ExtensionSourceTabProps {
  extension: WorldExtensionRecord;
  initialSource?: WorldExtensionSourceRecord | null;
  onSaved: () => Promise<void>;
  onSavedAndDryRun?: () => void;
}

function ExtensionSourceMeta({ source }: { source: WorldExtensionSourceRecord }) {
  return (
    <KeyValue size="xs">
      <KeyValueRow label="路径" mono>
        <span className="inline-flex items-center gap-1.5">
          <span className="break-all">{source.filePath}</span>
          <CopyButton text={source.filePath} label="复制路径" size="sm" />
        </span>
      </KeyValueRow>
      <KeyValueRow label="版本" mono>
        v{source.activeRevision} · sha256:{source.sha256.slice(0, 10)}
      </KeyValueRow>
    </KeyValue>
  );
}

function ExtensionSourceActionsBar({
  note,
  savingMode,
  loading,
  actionDisabled,
  onNoteChange,
  onReload,
  onSave,
}: {
  note: string;
  savingMode: SavingMode;
  loading: boolean;
  actionDisabled: boolean;
  onNoteChange: (value: string) => void;
  onReload: () => void;
  onSave: (runAfter: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-36 flex-1">
        <Input
          aria-label="变更说明"
          size="sm"
          value={note}
          disabled={loading || savingMode !== null}
          placeholder="变更说明（可选）"
          onChange={(e) => onNoteChange(e.target.value)}
        />
      </div>
      <Button
        variant="ghost"
        size="sm"
        disabled={loading || savingMode !== null}
        onClick={onReload}
      >
        {savingMode === "reload" ? "重载中…" : "热重载"}
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={actionDisabled}
        onClick={() => onSave(false)}
      >
        {savingMode === "save" ? "保存中…" : "保存快照"}
      </Button>
      <Button variant="primary" size="sm" disabled={actionDisabled} onClick={() => onSave(true)}>
        {savingMode === "save_and_run" ? "保存并试跑中…" : "保存并试跑"}
      </Button>
    </div>
  );
}

function ExtensionModeSection({
  mode,
  disabled,
  onToggleMode,
}: {
  mode: WorldExtensionMode;
  disabled: boolean;
  onToggleMode: (restricted: boolean) => void;
}) {
  return (
    <CollapsibleSection
      title="运行模式"
      meta={mode === "restricted" ? "受限模式" : "标准模式"}
      defaultOpen={false}
    >
      <div className="p-3">
        <PrefRow
          label="受限模式"
          info={
            <InfoPopover label="运行模式说明">
              默认使用标准模式（完整 Node 能力）；开启受限模式后仅允许纯计算、KV 存储和受控 HTTP 调用。
            </InfoPopover>
          }
        >
          <Switch
            aria-label="受限模式"
            checked={mode === "restricted"}
            disabled={disabled}
            onChange={onToggleMode}
          />
        </PrefRow>
      </div>
    </CollapsibleSection>
  );
}

function useExtensionSourceState({
  extension,
  initialSource,
  onSaved,
  onSavedAndDryRun,
}: Required<Pick<ExtensionSourceTabProps, "extension" | "onSaved">> &
  Pick<ExtensionSourceTabProps, "initialSource" | "onSavedAndDryRun">) {
  const [source, setSource] = useState<WorldExtensionSourceRecord | null>(initialSource ?? null);
  const [code, setCode] = useState(initialSource?.content ?? "");
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<WorldExtensionMode>(extension.mode);
  const [loading, setLoading] = useState(!initialSource);
  const [savingMode, setSavingMode] = useState<SavingMode>(null);
  const [patchingMode, setPatchingMode] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setMode(extension.mode);
  }, [extension.mode, extension.name]);

  useEffect(() => {
    if (initialSource) return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    void fetchWorldExtensionSource(extension.name)
      .then((res) => {
        if (!alive) return;
        setSource(res);
        setCode(res.content);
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
  }, [extension.name, initialSource]);

  const handleSave = async (runAfter: boolean) => {
    setSavingMode(runAfter ? "save_and_run" : "save");
    setSaveError(null);
    try {
      const res = await saveWorldExtensionSource(extension.name, {
        content: code,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setSource(res.source);
      setCode(res.source.content);
      setNote("");
      toastSuccess(`已保存并生成快照 v${res.revision.revision}`);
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

  const handleReset = () => {
    if (!source) return;
    setCode(source.content);
    setSaveError(null);
  };

  return {
    source,
    code,
    setCode,
    note,
    setNote,
    mode,
    loading,
    savingMode,
    patchingMode,
    loadError,
    saveError,
    handleSave,
    handleReload,
    handleToggleMode,
    handleReset,
  };
}

export function ExtensionSourceTab({
  extension,
  initialSource = null,
  onSaved,
  onSavedAndDryRun,
}: ExtensionSourceTabProps) {
  const st = useExtensionSourceState({ extension, initialSource, onSaved, onSavedAndDryRun });
  const dirty = st.source !== null && st.code !== st.source.content;
  const actionDisabled = st.loading || st.savingMode !== null || !st.source;

  return (
    <div className="space-y-4">
      {st.loadError && <Notice tone="danger">{st.loadError}</Notice>}
      {extension.lastError && <Notice tone="danger">最近运行错误：{extension.lastError}</Notice>}
      {st.source && <ExtensionSourceMeta source={st.source} />}

      <LineNumberCodeEditor
        label="扩展源码"
        info="保存前自动进行语法与 Manifest 校验，通过后原子写入、生成本地快照并热重载；按 Tab 插入 2 个空格。"
        value={st.code}
        dirty={dirty}
        disabled={st.loading || st.savingMode !== null}
        onChange={st.setCode}
        onReset={st.handleReset}
      />

      {st.saveError && (
        <Notice tone="danger">
          <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs">{st.saveError}</pre>
        </Notice>
      )}

      <ExtensionSourceActionsBar
        note={st.note}
        savingMode={st.savingMode}
        loading={st.loading}
        actionDisabled={actionDisabled}
        onNoteChange={st.setNote}
        onReload={() => void st.handleReload()}
        onSave={(runAfter) => void st.handleSave(runAfter)}
      />

      <ExtensionModeSection
        mode={st.mode}
        disabled={st.patchingMode || st.savingMode !== null}
        onToggleMode={(checked) => void st.handleToggleMode(checked)}
      />
    </div>
  );
}
