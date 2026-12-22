/**
 * Tab 4 of `ExtensionWorkbenchDrawer`:
 * Zero-side-effect dry-run runner supporting real chat scopes (`scopeKey` with auto-inferred
 * `platform`/`chatKind`), synthetic trigger modes, optional `mockSessionText`, and
 * collapsible 2–5 step multi-step sequence dry-runs sharing temporary state.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  ChoiceGroup,
  CollapsibleSection,
  Input,
  Notice,
  Select,
  Textarea,
  toastError,
} from "@prismshadow/penguin-ui";
import type {
  WorldActivityEntry,
  WorldExtensionDryRunResult,
  WorldExtensionRecord,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { dryRunWorldExtension } from "../../api-extensions";
import { formatActivityOptionLabel } from "../filter-preset-meta";
import { DryRunStepsEditor, type DryRunSequenceStep } from "./DryRunStepsEditor";
import {
  buildDryRunPayload,
  DRY_RUN_TRIGGER_OPTIONS,
  formatDryRunScopeLabel,
  resolveDefaultDryRunText,
  resolveDefaultTriggerMode,
  resolveInitialDryRunScopeKey,
  sortRealScopes,
  type ExtensionDryRunTriggerMode,
} from "./extension-dryrun-helpers";
import { extractExactExtensionError } from "./extension-helpers";
import { DryRunResultPanel } from "./ExtensionDryRunResultPanel";

export type { ExtensionDryRunTriggerMode };

export interface ExtensionDryRunTabProps {
  extension: WorldExtensionRecord;
  scopes?: readonly WorldScopeNode[];
  defaultScopeKey?: string;
  recentActivity?: readonly WorldActivityEntry[];
  initialResult?: WorldExtensionDryRunResult | null;
  initialTriggerMode?: ExtensionDryRunTriggerMode;
  initialMockSessionText?: string;
  initialSteps?: readonly DryRunSequenceStep[];
  autoRunSignal?: number;
}

function DryRunTriggerControls({
  sortedScopes,
  selectedScopeKey,
  triggerMode,
  recentCandidates,
  selectedActivityId,
  scheduleId,
  buttonId,
  sampleText,
  mockSessionText,
  running,
  onScopeKeyChange,
  onTriggerModeChange,
  onSelectActivity,
  onScheduleIdChange,
  onButtonIdChange,
  onSampleTextChange,
  onMockSessionTextChange,
}: {
  sortedScopes: readonly WorldScopeNode[];
  selectedScopeKey: string;
  triggerMode: ExtensionDryRunTriggerMode;
  recentCandidates: readonly WorldActivityEntry[];
  selectedActivityId: string;
  scheduleId: string;
  buttonId: string;
  sampleText: string;
  mockSessionText: string;
  running: boolean;
  onScopeKeyChange: (value: string) => void;
  onTriggerModeChange: (next: ExtensionDryRunTriggerMode) => void;
  onSelectActivity: (id: string) => void;
  onScheduleIdChange: (value: string) => void;
  onButtonIdChange: (value: string) => void;
  onSampleTextChange: (value: string) => void;
  onMockSessionTextChange: (value: string) => void;
}) {
  return (
    <>
      <Select
        label="测试空间（scopeKey）"
        aria-label="测试空间（scopeKey）"
        size="sm"
        value={selectedScopeKey}
        disabled={running}
        onChange={(e) => onScopeKeyChange(e.target.value)}
      >
        {sortedScopes.map((scope) => (
          <option key={scope.scopeKey} value={scope.scopeKey}>
            {formatDryRunScopeLabel(scope)}
          </option>
        ))}
        <option value="">默认模拟空间</option>
      </Select>

      <div className="space-y-2">
        <div className="text-xs font-medium text-fg-muted">触发场景</div>
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="试跑触发场景"
          value={triggerMode}
          onChange={(v) => onTriggerModeChange(v as ExtensionDryRunTriggerMode)}
          options={DRY_RUN_TRIGGER_OPTIONS}
        />
      </div>

      {recentCandidates.length > 0 && triggerMode === "command" && (
        <Select
          label="复用最近真实消息"
          size="sm"
          value={selectedActivityId}
          disabled={running}
          onChange={(e) => onSelectActivity(e.target.value)}
        >
          <option value="">手动输入模拟内容</option>
          {recentCandidates.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {formatActivityOptionLabel(entry)}
            </option>
          ))}
        </Select>
      )}

      {triggerMode === "schedule" ? (
        <Input
          label="定时任务 ID"
          size="sm"
          value={scheduleId}
          disabled={running}
          placeholder="例如：daily-digest"
          onChange={(e) => onScheduleIdChange(e.target.value)}
        />
      ) : triggerMode === "interaction" ? (
        <div className="space-y-3">
          <Input
            label="按钮 ID (buttonId)"
            size="sm"
            value={buttonId}
            disabled={running}
            placeholder="例如：confirm_digest 或 vote:yes"
            onChange={(e) => onButtonIdChange(e.target.value)}
          />
          <Input
            label="附带文本（可选）"
            size="sm"
            value={sampleText}
            disabled={running}
            placeholder="可选：按钮关联的消息正文或回调文本"
            onChange={(e) => onSampleTextChange(e.target.value)}
          />
        </div>
      ) : (
        <Textarea
          label={triggerMode === "outbound" ? "待发出回复正文" : "模拟消息 / 事件正文"}
          rows={4}
          value={sampleText}
          disabled={running}
          placeholder="输入指令或消息正文，如 /签到"
          onChange={(e) => onSampleTextChange(e.target.value)}
        />
      )}

      <CollapsibleSection
        title="模拟隔离 Agent 返回（mockSessionText）"
        meta={mockSessionText.trim() ? "已填写" : "可选 · 0 Token 测 ctx.session.run"}
        defaultOpen={Boolean(mockSessionText.trim())}
      >
        <div className="p-3">
          <Textarea
            aria-label="模拟隔离 Agent 返回（mockSessionText）"
            rows={4}
            value={mockSessionText}
            disabled={running}
            placeholder='可选：粘贴 JSON 或纯文本作为 ctx.session.run() 的模拟返回，例如 {"summary":"今日结论"}'
            onChange={(e) => onMockSessionTextChange(e.target.value)}
          />
        </div>
      </CollapsibleSection>
    </>
  );
}

export function ExtensionDryRunTab({
  extension,
  scopes = [],
  defaultScopeKey,
  recentActivity = [],
  initialResult = null,
  initialTriggerMode,
  initialMockSessionText = "",
  initialSteps = [],
  autoRunSignal,
}: ExtensionDryRunTabProps) {
  const sortedScopes = useMemo(() => sortRealScopes(scopes), [scopes]);
  const initialMode = initialTriggerMode ?? resolveDefaultTriggerMode(extension);
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(() =>
    resolveInitialDryRunScopeKey(sortedScopes, defaultScopeKey),
  );
  const [triggerMode, setTriggerMode] = useState<ExtensionDryRunTriggerMode>(initialMode);
  const [selectedActivityId, setSelectedActivityId] = useState("");
  const [eventId, setEventId] = useState("");
  const [sampleText, setSampleText] = useState(() => resolveDefaultDryRunText(extension, initialMode));
  const [scheduleId, setScheduleId] = useState(() => extension.manifest?.schedules?.[0]?.id || "default");
  const [buttonId, setButtonId] = useState("action_1");
  const [mockSessionText, setMockSessionText] = useState(initialMockSessionText);
  const [sequenceSteps, setSequenceSteps] = useState<DryRunSequenceStep[]>(() => [...initialSteps]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<WorldExtensionDryRunResult | null>(initialResult);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedScope = useMemo(
    () => sortedScopes.find((s) => s.scopeKey === selectedScopeKey),
    [sortedScopes, selectedScopeKey],
  );
  const recentCandidates = useMemo(
    () => recentActivity.filter((e) => e.kind !== "transport").slice(0, 15),
    [recentActivity],
  );

  const handleTriggerModeChange = (next: ExtensionDryRunTriggerMode) => {
    setTriggerMode(next);
    setSelectedActivityId("");
    setEventId("");
    setSampleText(resolveDefaultDryRunText(extension, next));
  };

  const handleSelectActivity = (id: string) => {
    setSelectedActivityId(id);
    const found = id ? recentCandidates.find((entry) => entry.id === id) : undefined;
    setEventId(found ? found.id : "");
    if (found) {
      setTriggerMode("command");
      setSampleText(found.detail?.trim() || found.summary);
    }
  };

  const handleRun = useCallback(async () => {
    setRunning(true);
    setErrorText(null);
    try {
      const payload = buildDryRunPayload({
        extension,
        defaultScopeKey,
        selectedScopeKey,
        selectedScope,
        hasRealScopes: sortedScopes.length > 0,
        eventId,
        triggerMode,
        sampleText,
        scheduleId,
        buttonId,
        mockSessionText,
        sequenceSteps,
      });
      setResult(await dryRunWorldExtension(extension.name, payload));
    } catch (err) {
      const msg = extractExactExtensionError(err, "模拟试跑失败，请检查扩展源码后重试。");
      setErrorText(msg);
      toastError(msg);
    } finally {
      setRunning(false);
    }
  }, [
    extension,
    defaultScopeKey,
    selectedScopeKey,
    selectedScope,
    sortedScopes.length,
    eventId,
    triggerMode,
    sampleText,
    scheduleId,
    buttonId,
    mockSessionText,
    sequenceSteps,
  ]);

  const runRef = useRef(handleRun);
  runRef.current = handleRun;
  const lastAutoRunRef = useRef(0);

  useEffect(() => {
    if (!autoRunSignal || autoRunSignal === lastAutoRunRef.current) return;
    lastAutoRunRef.current = autoRunSignal;
    void runRef.current();
  }, [autoRunSignal]);

  return (
    <div data-testid={`extension-dry-run-${extension.name}`} className="space-y-4">
      <DryRunTriggerControls
        sortedScopes={sortedScopes}
        selectedScopeKey={selectedScopeKey}
        triggerMode={triggerMode}
        recentCandidates={recentCandidates}
        selectedActivityId={selectedActivityId}
        scheduleId={scheduleId}
        buttonId={buttonId}
        sampleText={sampleText}
        mockSessionText={mockSessionText}
        running={running}
        onScopeKeyChange={setSelectedScopeKey}
        onTriggerModeChange={handleTriggerModeChange}
        onSelectActivity={handleSelectActivity}
        onScheduleIdChange={setScheduleId}
        onButtonIdChange={setButtonId}
        onSampleTextChange={setSampleText}
        onMockSessionTextChange={setMockSessionText}
      />

      <DryRunStepsEditor
        steps={sequenceSteps}
        defaultCommandText={resolveDefaultDryRunText(extension, "command")}
        disabled={running}
        onChange={setSequenceSteps}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-fg-muted">
          {sequenceSteps.length > 0
            ? `将连续试跑 ${sequenceSteps.length} 步并共享临时状态，无副作用`
            : "无副作用试跑，不会真实向群聊发送消息"}
        </span>
        <Button variant="primary" size="sm" disabled={running} onClick={() => void handleRun()}>
          {running ? "试跑中…" : "运行试跑"}
        </Button>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {result && <DryRunResultPanel result={result} />}
    </div>
  );
}
