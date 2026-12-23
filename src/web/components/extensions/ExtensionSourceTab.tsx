/**
 * Tab 1 of `ExtensionWorkbenchDrawer` (`源码编辑`):
 * - Level 1 single-file extensions: single source file via `LineNumberCodeEditor`
 * - Level 2 directory packages: top Penguin `Select` file switcher (`manifest.json`, `index.mjs`,
 *   `lib/*.mjs`, `SKILL.md`, `templates/*`) loading & saving via `/files-source`
 * - Supports `保存快照`, `保存并试跑`, `热重载`, and folded `运行模式` switch.
 */
import {
  Button,
  CollapsibleSection,
  CopyButton,
  Dot,
  InfoPopover,
  Input,
  KeyValue,
  KeyValueRow,
  Notice,
  PrefRow,
  Select,
  Switch,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionMode,
  WorldExtensionPackageFileInfo,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
} from "../../../shared/vocabulary.js";
import type {
  WorldExtensionPackageFileSource,
  WorldExtensionSourceRecord,
} from "../../api-extensions";
import { LineNumberCodeEditor } from "../FilterSourceEditor";
import { formatExtensionFileSize } from "./extension-helpers";
import {
  useExtensionSourceState,
  type ExtensionSourceSavingMode,
} from "./useExtensionSourceState";

export interface ExtensionSourceTabProps {
  extension: WorldExtensionRecord;
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo | null;
  initialSource?: WorldExtensionSourceRecord | null;
  initialPackageFiles?: readonly WorldExtensionPackageFileInfo[];
  initialPackageFile?: WorldExtensionPackageFileSource | null;
  onSaved: () => Promise<void>;
  onSavedAndDryRun?: () => void;
}

function ExtensionPackageFileSwitcher({
  files,
  selectedRelPath,
  disabled,
  onSelect,
}: {
  files: readonly WorldExtensionPackageFileInfo[];
  selectedRelPath: string;
  disabled: boolean;
  onSelect: (relPath: string) => void;
}) {
  return (
    <div
      data-testid="extension-package-file-switcher"
      className="flex flex-wrap items-end justify-between gap-2"
    >
      <div className="min-w-[10rem] flex-1">
        <Select
          label="包内文件"
          aria-label="包内文件"
          size="sm"
          value={selectedRelPath}
          disabled={disabled}
          onChange={(e) => onSelect(e.target.value)}
        >
          {files.map((file) => (
            <option key={file.relPath} value={file.relPath}>
              {file.relPath} ({formatExtensionFileSize(file.size)})
            </option>
          ))}
        </Select>
      </div>
      <span className="pb-1 text-xs text-fg-muted">
        扩展包 · {files.length} 个可编辑文件
      </span>
    </div>
  );
}

function ExtensionSourceMeta({ source }: { source: WorldExtensionSourceRecord }) {
  return (
    <KeyValue size="xs">
      <KeyValueRow label="路径" mono>
        <span className="inline-flex items-center gap-2">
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
  savingMode: ExtensionSourceSavingMode;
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
  restrictedIsolation,
  onToggleMode,
}: {
  mode: WorldExtensionMode;
  disabled: boolean;
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo | null;
  onToggleMode: (restricted: boolean) => void;
}) {
  return (
    <CollapsibleSection
      title="运行模式"
      meta={mode === "restricted" ? "受限模式" : "标准模式"}
      defaultOpen={false}
    >
      <div className="space-y-2 p-3">
        <PrefRow
          label="受限模式"
          info={
            <InfoPopover label="运行模式说明">
              默认使用标准模式（完整 Node 能力）；开启受限模式后运行于独立隔离进程，仅允许纯计算、KV 存储、受控文件/模板与消息回复，禁止外网与写盘。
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
        {restrictedIsolation && (
          <div
            data-testid="restricted-isolation-status"
            className="flex items-center gap-1.5 text-xs text-fg-muted"
          >
            <Dot tone={restrictedIsolation.supported ? "success" : "attention"} size="xs" />
            <span>{restrictedIsolation.summary}</span>
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

export function ExtensionSourceTab({
  extension,
  restrictedIsolation = null,
  initialSource = null,
  initialPackageFiles,
  initialPackageFile = null,
  onSaved,
  onSavedAndDryRun,
}: ExtensionSourceTabProps) {
  const st = useExtensionSourceState({
    extension,
    initialSource,
    initialPackageFiles,
    initialPackageFile,
    onSaved,
    onSavedAndDryRun,
  });
  const dirty = st.source !== null && st.code !== st.source.content;
  const actionDisabled = st.loading || st.savingMode !== null || !st.source;
  const editorLabel =
    st.isMultiFile && st.selectedRelPath ? `源码 · ${st.selectedRelPath}` : "扩展源码";

  return (
    <div className="space-y-4">
      {st.loadError && <Notice tone="danger">{st.loadError}</Notice>}
      {extension.lastError && <Notice tone="danger">最近运行错误：{extension.lastError}</Notice>}
      {st.isMultiFile && st.editableFiles.length > 0 && (
        <ExtensionPackageFileSwitcher
          files={st.editableFiles}
          selectedRelPath={st.selectedRelPath}
          disabled={st.loading || st.savingMode !== null}
          onSelect={(relPath) => void st.handleSelectPackageFile(relPath)}
        />
      )}
      {st.source && <ExtensionSourceMeta source={st.source} />}

      <LineNumberCodeEditor
        label={editorLabel}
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
        restrictedIsolation={restrictedIsolation}
        onToggleMode={(checked) => void st.handleToggleMode(checked)}
      />
    </div>
  );
}
