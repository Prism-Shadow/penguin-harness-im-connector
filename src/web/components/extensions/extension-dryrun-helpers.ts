/**
 * Pure scope-resolution and payload-building helpers for `ExtensionDryRunTab`.
 */
import type {
  WorldExtensionDryRunInput,
  WorldExtensionRecord,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import type { DryRunSequenceStep } from "./DryRunStepsEditor";

export type ExtensionDryRunTriggerMode =
  | "command"
  | "notice"
  | "schedule"
  | "interaction"
  | "outbound";

export const DRY_RUN_TRIGGER_OPTIONS = [
  { value: "command", label: "斜杠指令" },
  { value: "notice", label: "新人入群" },
  { value: "schedule", label: "定时触发" },
  { value: "interaction", label: "按钮点击" },
  { value: "outbound", label: "出站改写" },
] as const;

export function sortRealScopes(scopes: readonly WorldScopeNode[]): WorldScopeNode[] {
  const seen = new Set<string>();
  const out: WorldScopeNode[] = [];
  for (const s of scopes) {
    if (!s.scopeKey || seen.has(s.scopeKey)) continue;
    seen.add(s.scopeKey);
    out.push(s);
  }
  return out.sort((a, b) => Number(Boolean(a.discovered)) - Number(Boolean(b.discovered)));
}

export function resolveInitialDryRunScopeKey(
  sortedScopes: readonly WorldScopeNode[],
  defaultScopeKey?: string,
): string {
  if (defaultScopeKey && sortedScopes.some((s) => s.scopeKey === defaultScopeKey)) {
    return defaultScopeKey;
  }
  return sortedScopes.find((s) => !s.discovered)?.scopeKey ?? "";
}

export function formatDryRunScopeLabel(scope: WorldScopeNode): string {
  const title = scope.topicLabel ? `${scope.chatLabel} / ${scope.topicLabel}` : scope.chatLabel;
  return `[${scope.platformLabel}] ${title}${scope.discovered ? " (已发现)" : ""}`;
}

export function resolveDefaultTriggerMode(ext: WorldExtensionRecord): ExtensionDryRunTriggerMode {
  const hooks = ext.manifest?.hooks ?? [];
  if (hooks.includes("onCommand")) return "command";
  if (hooks.includes("onSchedule")) return "schedule";
  if (hooks.includes("onBeforeSend")) return "outbound";
  if (ext.name.includes("welcome")) return "notice";
  return "command";
}

export function resolveDefaultDryRunText(
  ext: WorldExtensionRecord,
  mode: ExtensionDryRunTriggerMode,
): string {
  if (mode === "command") {
    const firstCmd = ext.manifest?.commands?.[0];
    return firstCmd ? firstCmd.usage?.trim() || `/${firstCmd.name}` : "/ping";
  }
  if (mode === "notice") return "新成员 小明 加入了群聊";
  if (mode === "outbound") return "这是一条待发出的测试回复内容";
  return "";
}

export function buildDryRunSequencePayload(
  steps: readonly DryRunSequenceStep[],
  opts: { scopeKey?: string; selectedScope?: WorldScopeNode; fallbackCommandText: string },
): WorldExtensionDryRunInput[] {
  return steps.map((step) => {
    const base: WorldExtensionDryRunInput = {
      ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
      ...(opts.selectedScope
        ? { platform: opts.selectedScope.platform, chatKind: opts.selectedScope.chatKind }
        : {}),
      senderLabel: "试跑用户",
      ...(step.mockSessionText.trim() ? { mockSessionText: step.mockSessionText } : {}),
    };
    if (step.kind === "interaction") {
      return {
        ...base,
        kind: "interaction",
        subType: "button",
        buttonId: step.buttonId.trim() || "action_1",
        ...(step.text.trim() ? { text: step.text.trim() } : {}),
      };
    }
    return {
      ...base,
      kind: "message",
      subType: "text",
      text: step.text.trim() || opts.fallbackCommandText,
    };
  });
}

export function buildDryRunPayload(opts: {
  extension: WorldExtensionRecord;
  defaultScopeKey?: string;
  selectedScopeKey: string;
  selectedScope?: WorldScopeNode;
  hasRealScopes: boolean;
  eventId: string;
  triggerMode: ExtensionDryRunTriggerMode;
  sampleText: string;
  scheduleId: string;
  buttonId: string;
  mockSessionText: string;
  sequenceSteps: readonly DryRunSequenceStep[];
}): WorldExtensionDryRunInput {
  const fallbackScope =
    opts.extension.scopeKey && opts.extension.scopeKey !== "*"
      ? opts.extension.scopeKey
      : opts.defaultScopeKey || undefined;
  const scopeKey = opts.hasRealScopes ? opts.selectedScopeKey || undefined : fallbackScope;

  const payload: WorldExtensionDryRunInput = {
    ...(scopeKey ? { scopeKey } : {}),
    ...(opts.selectedScope
      ? { platform: opts.selectedScope.platform, chatKind: opts.selectedScope.chatKind }
      : {}),
    ...(opts.eventId.trim() ? { eventId: opts.eventId.trim() } : {}),
    ...(opts.mockSessionText.trim() ? { mockSessionText: opts.mockSessionText } : {}),
    senderLabel: "试跑用户",
  };

  if (opts.sequenceSteps.length > 0) {
    payload.steps = buildDryRunSequencePayload(opts.sequenceSteps, {
      scopeKey,
      selectedScope: opts.selectedScope,
      fallbackCommandText: resolveDefaultDryRunText(opts.extension, "command"),
    });
  }

  if (opts.triggerMode === "notice") {
    payload.kind = "notice";
    payload.subType = "member_join";
    payload.text = opts.sampleText.trim() || "新成员加入群聊";
  } else if (opts.triggerMode === "schedule") {
    payload.kind = "schedule";
    payload.subType = "interval";
    payload.scheduleId = opts.scheduleId.trim() || "default";
  } else if (opts.triggerMode === "interaction") {
    payload.kind = "interaction";
    payload.subType = "button";
    payload.buttonId = opts.buttonId.trim() || "action_1";
    if (opts.sampleText.trim()) payload.text = opts.sampleText.trim();
  } else if (opts.triggerMode === "outbound") {
    payload.kind = "message";
    payload.outboundText = opts.sampleText.trim() || "待发出测试正文";
  } else {
    payload.kind = "message";
    payload.subType = "text";
    payload.text = opts.sampleText.trim() || resolveDefaultDryRunText(opts.extension, "command");
  }
  return payload;
}
