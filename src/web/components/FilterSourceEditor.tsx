/**
 * Local `.mjs` script source editor tab for `FilterRevisionsDrawer`:
 * - Synced muted tabular-nums line-number gutter beside monospace textarea
 * - Smooth `Tab` (2-space indent) and `Shift+Tab` (unindent) without losing focus
 * - Preserves full `node --check` syntax error output on save failure
 * - Supports both `保存快照` and `保存并试跑` (saves snapshot vN+1 then jumps to live dry-run)
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Button,
  CopyButton,
  FieldLabel,
  InfoPopover,
  Input,
  KeyValue,
  KeyValueRow,
  Notice,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldFilterSourceRecord, WorldHookFilterRule } from "../../shared/vocabulary.js";
import { fetchWorldFilterSource, saveWorldFilterSource } from "../api-filters";
import { extractExactFilterError } from "./filter-preset-meta";

type SavingMode = null | "save" | "save_and_run";

/** Applies 2-space Tab indentation (or Shift+Tab unindent) and returns updated text + caret offset. */
function applyCodeTabKey(
  value: string,
  start: number,
  end: number,
  shiftKey: boolean,
): { nextValue: string; nextCaret: number } | null {
  if (!shiftKey) {
    return {
      nextValue: `${value.slice(0, start)}  ${value.slice(end)}`,
      nextCaret: start + 2,
    };
  }
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const linePrefix = value.slice(lineStart, lineStart + 2);
  const removeCount = linePrefix === "  " ? 2 : linePrefix.startsWith(" ") || linePrefix.startsWith("\t") ? 1 : 0;
  if (removeCount === 0) return null;
  return {
    nextValue: `${value.slice(0, lineStart)}${value.slice(lineStart + removeCount)}`,
    nextCaret: Math.max(lineStart, start - removeCount),
  };
}

/** Monospace code editor with synced line-number gutter and Tab=2 spaces support. */
function LineNumberCodeEditor({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lineNumbers = useMemo(() => {
    const count = Math.max(1, value.split("\n").length);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  }, [value]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const el = e.currentTarget;
    const result = applyCodeTabKey(value, el.selectionStart, el.selectionEnd, e.shiftKey);
    if (!result) return;
    onChange(result.nextValue);
    const caret = result.nextCaret;
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      target.selectionStart = caret;
      target.selectionEnd = caret;
    });
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <FieldLabel>脚本源码</FieldLabel>
        <InfoPopover label="脚本源码校验说明">
          保存前自动运行 node --check 语法校验，通过后原子写入并生成本地快照；按 Tab 插入 2 个空格。
        </InfoPopover>
      </div>
      <div className="flex h-72 overflow-hidden rounded-md border border-line-muted bg-surface font-mono text-xs leading-5 focus-within:border-line">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="min-w-10 select-none overflow-hidden border-r border-line-muted bg-surface-muted/50 px-2 py-2 text-right tabular-nums text-fg-muted"
        >
          {lineNumbers.map((num) => (
            <div key={num} className="leading-5">
              {num}
            </div>
          ))}
        </div>
        <textarea
          ref={textareaRef}
          aria-label="脚本源码"
          wrap="off"
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={(e) => {
            if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          className="h-full min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-transparent px-3 py-2 font-mono text-xs leading-5 text-fg outline-none disabled:opacity-60"
        />
      </div>
    </div>
  );
}

/** Tab 1: local `.mjs` script source editor with `node --check` validation and `保存并试跑`. */
export function FilterSourceTab({
  rule,
  onSaved,
  onSavedAndDryRun,
}: {
  rule: WorldHookFilterRule;
  onSaved: () => Promise<void>;
  onSavedAndDryRun?: () => void;
}) {
  const [source, setSource] = useState<WorldFilterSourceRecord | null>(null);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(true);
  const [savingMode, setSavingMode] = useState<SavingMode>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (rule.kind !== "command") return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    void fetchWorldFilterSource(rule.name)
      .then((res) => {
        if (!alive) return;
        setSource(res.source);
        setCode(res.source.content);
      })
      .catch((err) => {
        if (alive) setLoadError(extractExactFilterError(err, "读取脚本源码失败。"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [rule.name, rule.kind]);

  if (rule.kind !== "command") {
    return <Notice tone="info">防抖合批为内置规则，无本地脚本文件。</Notice>;
  }

  const handleSave = async (runAfter: boolean) => {
    setSavingMode(runAfter ? "save_and_run" : "save");
    setSaveError(null);
    try {
      const res = await saveWorldFilterSource(rule.name, code, note.trim() || undefined);
      setSource(res.source);
      setNote("");
      toastSuccess(`已保存并生成快照 v${res.source.revision.revision}`);
      await onSaved();
      if (runAfter) onSavedAndDryRun?.();
    } catch (err) {
      setSaveError(extractExactFilterError(err, "保存脚本失败。"));
    } finally {
      setSavingMode(null);
    }
  };

  const actionDisabled = loading || savingMode !== null || !source;

  return (
    <div className="space-y-4">
      {loadError && <Notice tone="danger">{loadError}</Notice>}
      {source && (
        <KeyValue size="xs">
          <KeyValueRow label="路径" mono>
            <span className="inline-flex items-center gap-1.5">
              <span className="break-all">{source.scriptPath}</span>
              <CopyButton text={source.scriptPath} label="复制路径" size="sm" />
            </span>
          </KeyValueRow>
          <KeyValueRow label="版本" mono>
            v{source.currentRevision} · sha256:{source.sha256.slice(0, 10)}
          </KeyValueRow>
        </KeyValue>
      )}

      <LineNumberCodeEditor value={code} disabled={loading || savingMode !== null} onChange={setCode} />

      {saveError && (
        <Notice tone="danger">
          <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs">{saveError}</pre>
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-36 flex-1">
          <Input
            aria-label="变更说明"
            size="sm"
            value={note}
            disabled={loading || savingMode !== null}
            placeholder="变更说明（可选）"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <Button variant="secondary" size="sm" disabled={actionDisabled} onClick={() => void handleSave(false)}>
          {savingMode === "save" ? "保存中…" : "保存快照"}
        </Button>
        <Button variant="primary" size="sm" disabled={actionDisabled} onClick={() => void handleSave(true)}>
          {savingMode === "save_and_run" ? "保存并试跑中…" : "保存并试跑"}
        </Button>
      </div>
    </div>
  );
}
