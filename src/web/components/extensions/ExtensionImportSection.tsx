/**
 * Community package import section mounted inside `ExtensionCreateDrawer`.
 * Supports uploading local `.wext.json`/`.zip` files or pasting a GitHub/Raw URL,
 * then renders `ImportInspectionCard` for review before restricted-mode import.
 */
import { useState, type ChangeEvent } from "react";
import {
  Button,
  CollapsibleSection,
  Field,
  Input,
  Notice,
  RuledSection,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionImportInspection,
  WorldExtensionRecord,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  confirmWorldExtensionImport,
  inspectWorldExtensionImport,
  type InspectWorldExtensionImportInput,
} from "../../api-extensions";
import { encodeArrayBufferToBase64, extractExactExtensionError } from "./extension-helpers";
import { ImportInspectionCard } from "./ExtensionImportInspectionCard";

export interface ExtensionImportSectionProps {
  scopes?: readonly WorldScopeNode[];
  disabled?: boolean;
  initialInspection?: WorldExtensionImportInspection | null;
  defaultOpen?: boolean;
  onImported: (extension: WorldExtensionRecord) => void;
  onRefresh?: () => Promise<void>;
}

export function ExtensionImportSection({
  scopes = [],
  disabled = false,
  initialInspection = null,
  defaultOpen,
  onImported,
  onRefresh,
}: ExtensionImportSectionProps) {
  const [urlInput, setUrlInput] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [pendingPayload, setPendingPayload] = useState<InspectWorldExtensionImportInput | null>(null);
  const [inspection, setInspection] = useState<WorldExtensionImportInspection | null>(initialInspection);
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const controlsDisabled = disabled || inspecting || importing;

  const runInspect = async (payload: InspectWorldExtensionImportInput) => {
    setInspecting(true);
    setErrorText(null);
    setPendingPayload(payload);
    try {
      const res = await inspectWorldExtensionImport(payload);
      setInspection(res.inspection);
      setSelectedScopes([]);
      setOverwrite(false);
    } catch (err) {
      const msg = extractExactExtensionError(err, "社区扩展包安全体检失败。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setInspecting(false);
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setFileName(file.name);
    try {
      if (file.name.toLowerCase().endsWith(".zip")) {
        const zipBase64 = encodeArrayBufferToBase64(await file.arrayBuffer());
        await runInspect({ zipBase64 });
      } else {
        await runInspect({ jsonText: await file.text() });
      }
    } catch (err) {
      setErrorText(extractExactExtensionError(err, "读取本地扩展包文件失败。"));
    }
  };

  const handleConfirm = async () => {
    if (!inspection || inspection.blocked) return;
    setImporting(true);
    setErrorText(null);
    try {
      const base = pendingPayload ?? { bundle: inspection.bundle };
      const res = await confirmWorldExtensionImport({
        ...base,
        initialScopes: selectedScopes,
        ...(inspection.conflictingExtension ? { overwrite } : {}),
      });
      toastSuccess(`已安全导入「${res.extension.title || res.extension.name}」（受限模式）`);
      setInspection(null);
      setPendingPayload(null);
      setUrlInput("");
      setFileName(null);
      await onRefresh?.();
      onImported(res.extension);
    } catch (err) {
      const msg = extractExactExtensionError(err, "导入社区扩展包失败。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setImporting(false);
    }
  };

  return (
    <RuledSection
      title="导入社区包"
      level={3}
      info="支持上传 .wext.json / .zip 或粘贴 GitHub / Raw 链接，先完成安全体检再以受限模式导入。"
    >
      <CollapsibleSection
        title="从本地文件或链接导入"
        meta="先安全体检再受限导入"
        defaultOpen={defaultOpen ?? Boolean(initialInspection)}
      >
        <div className="space-y-3 p-3">
          <Field label="本地文件 (.wext.json / .zip)" hint={fileName ? `已选择：${fileName}` : undefined}>
            <input
              type="file"
              accept=".json,.wext.json,.zip"
              disabled={controlsDisabled}
              aria-label="上传社区扩展包文件"
              className="block w-full text-xs text-fg file:mr-2 file:rounded file:border file:border-line file:bg-surface-muted file:px-2.5 file:py-1 file:text-xs file:text-fg"
              onChange={(e) => void handleFileChange(e)}
            />
          </Field>

          <Field label="GitHub 目录或 Raw 链接">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  aria-label="社区扩展链接"
                  size="sm"
                  value={urlInput}
                  disabled={controlsDisabled}
                  placeholder="https://github.com/... 或 raw .wext.json / .zip"
                  onChange={(e) => setUrlInput(e.target.value)}
                />
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={controlsDisabled || !urlInput.trim()}
                onClick={() => void runInspect({ url: urlInput.trim() })}
              >
                {inspecting ? "体检中…" : "安全体检"}
              </Button>
            </div>
          </Field>

          {errorText && <Notice tone="danger">{errorText}</Notice>}

          {inspection && (
            <ImportInspectionCard
              inspection={inspection}
              scopes={scopes}
              selectedScopes={selectedScopes}
              overwrite={overwrite}
              disabled={controlsDisabled}
              importing={importing}
              onToggleScope={(key) =>
                setSelectedScopes((prev) =>
                  prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
                )
              }
              onToggleOverwrite={setOverwrite}
              onClear={() => {
                setInspection(null);
                setPendingPayload(null);
                setErrorText(null);
              }}
              onConfirm={() => void handleConfirm()}
            />
          )}
        </div>
      </CollapsibleSection>
    </RuledSection>
  );
}
