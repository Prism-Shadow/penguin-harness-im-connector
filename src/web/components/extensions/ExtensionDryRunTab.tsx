/**
 * Tab 3 of `ExtensionWorkbenchDrawer`:
 * Zero-side-effect dry-run runner supporting real recent messages OR synthetic trigger modes
 * (`斜杠指令` / `新人入群` / `定时触发` / `出站改写`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  ChoiceGroup,
  Dot,
  Input,
  KeyValue,
  KeyValueRow,
  Notice,
  RuledSection,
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
import {
  EXTENSION_HOOK_LABELS,
  extractExactExtensionError,
  resolveExtensionDecisionSummary,
} from "./extension-helpers";

export type ExtensionDryRunTriggerMode = "command" | "notice" | "schedule" | "outbound";

const TRIGGER_OPTIONS = [
  { value: "command", label: "斜杠指令" },
  { value: "notice", label: "新人入群" },
  { value: "schedule", label: "定时触发" },
  { value: "outbound", label: "出站改写" },
] as const;

export interface ExtensionDryRunTabProps {
  extension: WorldExtensionRecord;
  defaultScopeKey?: string;
  recentActivity?: readonly WorldActivityEntry[];
  initialResult?: WorldExtensionDryRunResult | null;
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
}: {
  extension: WorldExtensionRecord;
  defaultScopeKey?: string;
  eventId: string;
  triggerMode: ExtensionDryRunTriggerMode;
  sampleText: string;
  scheduleId: string;
}): WorldExtensionDryRunInput {
  const scopeKey =
    extension.scopeKey && extension.scopeKey !== "*"
      ? extension.scopeKey
      : defaultScopeKey || undefined;

  const payload: WorldExtensionDryRunInput = {
    ...(scopeKey ? { scopeKey } : {}),
    ...(eventId.trim() ? { eventId: eventId.trim() } : {}),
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

function DryRunResultBox({
  label,
  content,
  muted = false,
}: {
  label: string;
  content: string;
  muted?: boolean;
}) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-fg-muted">{label}</div>
      <pre
        className={`${muted ? "max-h-40 text-fg-muted" : "max-h-44 break-words text-fg"} overflow-auto whitespace-pre-wrap rounded-md border border-line-muted bg-surface px-3 py-2 font-mono text-xs`}
      >
        {content}
      </pre>
    </div>
  );
}

function DryRunResultPanel({ result }: { result: WorldExtensionDryRunResult }) {
  const summary = resolveExtensionDecisionSummary(result.decision);
  const hookLabel = EXTENSION_HOOK_LABELS[result.hook] ?? result.hook;
  const textOverride =
    result.decision.action === "modify" ? result.decision.textOverride : undefined;
  const reason =
    "reason" in result.decision && typeof result.decision.reason === "string"
      ? result.decision.reason
      : undefined;

  return (
    <RuledSection title="试跑结果" level={3}>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-muted bg-surface-muted/40 px-3 py-2">
          <span className="inline-flex items-center gap-2 text-sm font-medium text-fg">
            <Dot tone={result.ok ? summary.tone : "danger"} />
            <span>{result.ok ? summary.label : "执行异常"}</span>
            <span className="text-xs font-normal text-fg-muted">· {hookLabel}</span>
          </span>
          <span className="font-mono text-xs tabular-nums text-fg-muted">
            耗时 {result.durationMs}ms
          </span>
        </div>

        {(reason || !result.ok) && (
          <KeyValue size="xs">
            <KeyValueRow label="判定动作" mono>
              {result.decision.action}
            </KeyValueRow>
            {reason && <KeyValueRow label="说明">{reason}</KeyValueRow>}
          </KeyValue>
        )}

        {result.repliedText && (
          <DryRunResultBox label="0 Token 秒回内容" content={result.repliedText} />
        )}
        {result.handoffPrompt && (
          <DryRunResultBox label="转交 AI 提示词" content={result.handoffPrompt} />
        )}
        {textOverride && <DryRunResultBox label="改写后正文" content={textOverride} />}

        {result.error && (
          <Notice tone="danger">
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">
              {result.error}
            </pre>
          </Notice>
        )}

        {result.logs.length > 0 && (
          <DryRunResultBox
            label={`执行日志 (${result.logs.length})`}
            content={result.logs.join("\n")}
            muted
          />
        )}
      </div>
    </RuledSection>
  );
}

function DryRunTriggerControls({
  triggerMode,
  recentCandidates,
  selectedActivityId,
  scheduleId,
  sampleText,
  running,
  onTriggerModeChange,
  onSelectActivity,
  onScheduleIdChange,
  onSampleTextChange,
}: {
  triggerMode: ExtensionDryRunTriggerMode;
  recentCandidates: readonly WorldActivityEntry[];
  selectedActivityId: string;
  scheduleId: string;
  sampleText: string;
  running: boolean;
  onTriggerModeChange: (next: ExtensionDryRunTriggerMode) => void;
  onSelectActivity: (id: string) => void;
  onScheduleIdChange: (value: string) => void;
  onSampleTextChange: (value: string) => void;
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
    </>
  );
}

export function ExtensionDryRunTab({
  extension,
  defaultScopeKey,
  recentActivity = [],
  initialResult = null,
  autoRunSignal,
}: ExtensionDryRunTabProps) {
  const initialMode = resolveDefaultTriggerMode(extension);
  const [triggerMode, setTriggerMode] = useState<ExtensionDryRunTriggerMode>(initialMode);
  const [selectedActivityId, setSelectedActivityId] = useState("");
  const [eventId, setEventId] = useState("");
  const [sampleText, setSampleText] = useState(() => resolveDefaultText(extension, initialMode));
  const [scheduleId, setScheduleId] = useState(
    () => extension.manifest?.schedules?.[0]?.id || "default",
  );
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
  }, [extension, defaultScopeKey, eventId, triggerMode, sampleText, scheduleId]);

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
        sampleText={sampleText}
        running={running}
        onTriggerModeChange={handleTriggerModeChange}
        onSelectActivity={handleSelectActivity}
        onScheduleIdChange={setScheduleId}
        onSampleTextChange={setSampleText}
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
