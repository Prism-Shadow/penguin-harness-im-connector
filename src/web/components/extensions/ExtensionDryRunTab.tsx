/**
 * Tab 4 of `ExtensionWorkbenchDrawer`:
 * Zero-side-effect dry-run runner supporting real recent messages OR synthetic trigger modes
 * (`斜杠指令` / `新人入群` / `定时触发` / `按钮点击` / `出站改写`) plus optional
 * `mockSessionText` to test `ctx.session.run` parsing & rendering without LLM token spend.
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
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionRecord,
} from "../../../shared/vocabulary.js";
import { dryRunWorldExtension } from "../../api-extensions";
import { formatActivityOptionLabel } from "../filter-preset-meta";
import { extractExactExtensionError } from "./extension-helpers";
import { DryRunResultPanel } from "./ExtensionDryRunResultPanel";

export type ExtensionDryRunTriggerMode =
  | "command"
  | "notice"
  | "schedule"
  | "interaction"
  | "outbound";

const TRIGGER_OPTIONS = [
  { value: "command", label: "斜杠指令" },
  { value: "notice", label: "新人入群" },
  { value: "schedule", label: "定时触发" },
  { value: "interaction", label: "按钮点击" },
  { value: "outbound", label: "出站改写" },
] as const;

export interface ExtensionDryRunTabProps {
  extension: WorldExtensionRecord;
  defaultScopeKey?: string;
  recentActivity?: readonly WorldActivityEntry[];
  initialResult?: WorldExtensionDryRunResult | null;
  initialTriggerMode?: ExtensionDryRunTriggerMode;
  initialMockSessionText?: string;
  autoRunSignal?: number;
}

function resolveDefaultTriggerMode(ext: WorldExtensionRecord): ExtensionDryRunTriggerMode {
  const hooks = ext.manifest?.hooks ?? [];
  if (hooks.includes("onCommand")) return "command";
  if (hooks.includes("onSchedule")) return "schedule";
  if (hooks.includes("onBeforeSend")) return "outbound";
  if (ext.name.includes("welcome")) return "notice";
  return "command";
}

function resolveDefaultText(ext: WorldExtensionRecord, mode: ExtensionDryRunTriggerMode): string {
  if (mode === "command") {
    const firstCmd = ext.manifest?.commands?.[0];
    if (firstCmd) return firstCmd.usage?.trim() || `/${firstCmd.name}`;
    return "/ping";
  }
  if (mode === "notice") return "新成员 小明 加入了群聊";
  if (mode === "outbound") return "这是一条待发出的测试回复内容";
  return "";
}

function buildDryRunPayload({
  extension,
  defaultScopeKey,
  eventId,
  triggerMode,
  sampleText,
  scheduleId,
  buttonId,
  mockSessionText,
}: {
  extension: WorldExtensionRecord;
  defaultScopeKey?: string;
  eventId: string;
  triggerMode: ExtensionDryRunTriggerMode;
  sampleText: string;
  scheduleId: string;
  buttonId: string;
  mockSessionText: string;
}): WorldExtensionDryRunInput {
  const scopeKey =
    extension.scopeKey && extension.scopeKey !== "*"
      ? extension.scopeKey
      : defaultScopeKey || undefined;

  const payload: WorldExtensionDryRunInput = {
    ...(scopeKey ? { scopeKey } : {}),
    ...(eventId.trim() ? { eventId: eventId.trim() } : {}),
    ...(mockSessionText.trim() ? { mockSessionText } : {}),
    senderLabel: "试跑用户",
  };

  if (triggerMode === "notice") {
    payload.kind = "notice";
    payload.subType = "member_join";
    payload.text = sampleText.trim() || "新成员加入群聊";
  } else if (triggerMode === "schedule") {
    payload.kind = "schedule";
    payload.subType = "interval";
    payload.scheduleId = scheduleId.trim() || "default";
  } else if (triggerMode === "interaction") {
    payload.kind = "interaction";
    payload.subType = "button";
    payload.buttonId = buttonId.trim() || "action_1";
    if (sampleText.trim()) payload.text = sampleText.trim();
  } else if (triggerMode === "outbound") {
    payload.kind = "message";
    payload.outboundText = sampleText.trim() || "待发出测试正文";
  } else {
    payload.kind = "message";
    payload.subType = "text";
    payload.text = sampleText.trim() || resolveDefaultText(extension, "command");
  }
  return payload;
}

function DryRunTriggerControls({
  triggerMode,
  recentCandidates,
  selectedActivityId,
  scheduleId,
  buttonId,
  sampleText,
  mockSessionText,
  running,
  onTriggerModeChange,
  onSelectActivity,
  onScheduleIdChange,
  onButtonIdChange,
  onSampleTextChange,
  onMockSessionTextChange,
}: {
  triggerMode: ExtensionDryRunTriggerMode;
  recentCandidates: readonly WorldActivityEntry[];
  selectedActivityId: string;
  scheduleId: string;
  buttonId: string;
  sampleText: string;
  mockSessionText: string;
  running: boolean;
  onTriggerModeChange: (next: ExtensionDryRunTriggerMode) => void;
  onSelectActivity: (id: string) => void;
  onScheduleIdChange: (value: string) => void;
  onButtonIdChange: (value: string) => void;
  onSampleTextChange: (value: string) => void;
  onMockSessionTextChange: (value: string) => void;
}) {
  return (
    <>
      <div className="space-y-2">
        <div className="text-xs font-medium text-fg-muted">触发场景</div>
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="试跑触发场景"
          value={triggerMode}
          onChange={(v) => onTriggerModeChange(v as ExtensionDryRunTriggerMode)}
          options={TRIGGER_OPTIONS}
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
  defaultScopeKey,
  recentActivity = [],
  initialResult = null,
  initialTriggerMode,
  initialMockSessionText = "",
  autoRunSignal,
}: ExtensionDryRunTabProps) {
  const initialMode = initialTriggerMode ?? resolveDefaultTriggerMode(extension);
  const [triggerMode, setTriggerMode] = useState<ExtensionDryRunTriggerMode>(initialMode);
  const [selectedActivityId, setSelectedActivityId] = useState("");
  const [eventId, setEventId] = useState("");
  const [sampleText, setSampleText] = useState(() => resolveDefaultText(extension, initialMode));
  const [scheduleId, setScheduleId] = useState(
    () => extension.manifest?.schedules?.[0]?.id || "default",
  );
  const [buttonId, setButtonId] = useState("action_1");
  const [mockSessionText, setMockSessionText] = useState(initialMockSessionText);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<WorldExtensionDryRunResult | null>(initialResult);
  const [errorText, setErrorText] = useState<string | null>(null);

  const recentCandidates = useMemo(
    () => recentActivity.filter((e) => e.kind !== "transport").slice(0, 15),
    [recentActivity],
  );

  const handleTriggerModeChange = (next: ExtensionDryRunTriggerMode) => {
    setTriggerMode(next);
    setSelectedActivityId("");
    setEventId("");
    setSampleText(resolveDefaultText(extension, next));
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
        eventId,
        triggerMode,
        sampleText,
        scheduleId,
        buttonId,
        mockSessionText,
      });
      const res = await dryRunWorldExtension(extension.name, payload);
      setResult(res);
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
    eventId,
    triggerMode,
    sampleText,
    scheduleId,
    buttonId,
    mockSessionText,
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
        triggerMode={triggerMode}
        recentCandidates={recentCandidates}
        selectedActivityId={selectedActivityId}
        scheduleId={scheduleId}
        buttonId={buttonId}
        sampleText={sampleText}
        mockSessionText={mockSessionText}
        running={running}
        onTriggerModeChange={handleTriggerModeChange}
        onSelectActivity={handleSelectActivity}
        onScheduleIdChange={setScheduleId}
        onButtonIdChange={setButtonId}
        onSampleTextChange={setSampleText}
        onMockSessionTextChange={setMockSessionText}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-fg-muted">无副作用试跑，不会真实向群聊发送消息</span>
        <Button variant="primary" size="sm" disabled={running} onClick={() => void handleRun()}>
          {running ? "试跑中…" : "运行试跑"}
        </Button>
      </div>

      {errorText && <Notice tone="danger">{errorText}</Notice>}
      {result && <DryRunResultPanel result={result} />}
    </div>
  );
}
