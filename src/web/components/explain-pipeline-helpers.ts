/** Pure helpers for deriving 8-step explain pipeline items and filtering live activity. */
import type {
  WorldActivityEntry,
  WorldExplainPipelineStep,
  WorldExplainResponse,
  WorldOverviewResponse,
} from "../../shared/vocabulary.js";
import { WORLD_PLATFORM_META } from "../api-meta";

export type ActivityStatusFilter = "all" | "blocked" | "error" | "offline";

export interface CollapsedActivityItem {
  entry: WorldActivityEntry;
  count: number;
}

export const STEP_STATE_TAG: Readonly<Record<WorldExplainPipelineStep["state"], string>> = {
  done: "通过",
  stopped: "拦截",
  failed: "异常",
  pending: "跳过",
};

function makeStep(
  key: string,
  title: string,
  state: WorldExplainPipelineStep["state"],
  fact: string,
  detail?: string,
  filterName?: string,
): WorldExplainPipelineStep {
  return {
    key,
    title,
    state,
    fact,
    ...(detail ? { detail } : {}),
    ...(filterName ? { filterName } : {}),
  };
}

export const IDLE_PIPELINE_STEPS: readonly WorldExplainPipelineStep[] = [
  makeStep("ingest", "收到平台事件", "pending", "待模拟"),
  makeStep("identity", "识别身份与来源", "pending", "待模拟"),
  makeStep("fast_path", "控制指令与交互快通道", "pending", "待模拟"),
  makeStep("inbound_gate", "入站规则与过滤脚本", "pending", "待模拟"),
  makeStep("fifo_queue", "会话串行排队", "pending", "待模拟"),
  makeStep("execute_guard", "模型执行与工具守卫", "pending", "待模拟"),
  makeStep("outbound_gate", "出站把关（NO_REPLY 与脚本）", "pending", "待模拟"),
  makeStep("deliver", "sendChecked 复核送达", "pending", "待模拟"),
];

export function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function activityDotTone(
  entry: WorldActivityEntry,
): "success" | "attention" | "danger" | "info" | "neutral" {
  if (entry.status === "error") return "danger";
  if (entry.status === "warning" || entry.kind === "skipped") return "attention";
  if (entry.status === "ok") return "success";
  if (entry.kind === "inbound" || entry.kind === "outbound") return "info";
  return "neutral";
}

export function matchesStatusFilter(
  entry: WorldActivityEntry,
  filter: ActivityStatusFilter,
): boolean {
  if (filter === "all") return true;
  const hay = `${entry.summary} ${entry.detail ?? ""}`;
  if (filter === "blocked") {
    return entry.kind === "skipped" || /拦截|跳过|drop|blocked|静音|未命中/i.test(hay);
  }
  if (filter === "error") {
    return entry.status === "error" || /失败|异常|出错|错误|error|expired/i.test(hay);
  }
  return /离线|恢复|水位|catch.?up|replay|digest|重连/i.test(hay);
}

/** Collapses consecutive identical activity entries so repetitive noise stays compact. */
export function collapseActivityStream(
  entries: readonly WorldActivityEntry[],
): CollapsedActivityItem[] {
  const collapsed: CollapsedActivityItem[] = [];
  for (const entry of entries) {
    const prev = collapsed[collapsed.length - 1];
    const sameAsPrev =
      prev !== undefined &&
      prev.entry.kind === entry.kind &&
      prev.entry.status === entry.status &&
      (prev.entry.platform ?? "") === (entry.platform ?? "") &&
      (prev.entry.scopeKey ?? "") === (entry.scopeKey ?? "") &&
      prev.entry.summary === entry.summary;
    if (sameAsPrev) {
      prev.count += 1;
    } else {
      collapsed.push({ entry, count: 1 });
    }
  }
  return collapsed;
}

/** Picks the newest real routing/message activity item to drive the initial 8-step view. */
export function pickDefaultActivity(
  items: readonly CollapsedActivityItem[],
): WorldActivityEntry | null {
  const real = items.find((item) => item.entry.kind !== "transport");
  return (real ?? items[0])?.entry ?? null;
}

export function synthesizeStepsFromActivity(
  entry: WorldActivityEntry,
  overview: WorldOverviewResponse,
): WorldExplainPipelineStep[] {
  const binding = entry.scopeKey
    ? overview.bindings.find((b) => b.scopeKey === entry.scopeKey)
    : undefined;
  const pLabel = entry.platform ? (WORLD_PLATFORM_META[entry.platform]?.label ?? entry.platform) : "系统";
  const isError = entry.status === "error";
  const isDelivery = entry.kind === "outbound" || entry.kind === "delivery";
  const stopped = entry.kind === "skipped" || entry.kind === "discovered";
  const detail = entry.detail || entry.summary;
  return [
    makeStep("ingest", "收到平台事件", "done", `${pLabel} · ${entry.chatLabel ?? entry.scopeKey ?? "未指定"}`),
    makeStep("identity", "识别身份与来源", "done", entry.scopeKey ?? `事件 ${entry.kind}`),
    makeStep(
      "fast_path",
      "控制指令与交互快通道",
      "done",
      entry.kind === "action" || entry.kind === "approval" ? "命中交互/控制快通道" : "常规消息",
    ),
    makeStep(
      "inbound_gate",
      "入站规则与过滤脚本",
      stopped ? "stopped" : "done",
      stopped ? entry.summary : binding ? `命中 ${binding.name}` : "已放行",
      stopped ? detail : undefined,
      binding?.inboundFilter,
    ),
    makeStep(
      "fifo_queue",
      "会话串行排队",
      stopped ? "pending" : "done",
      stopped ? "已跳过" : entry.sessionId ? `会话 ${entry.sessionId.slice(0, 12)}` : "已入队",
    ),
    makeStep(
      "execute_guard",
      "模型执行与工具守卫",
      stopped ? "pending" : isError && !isDelivery ? "failed" : "done",
      stopped ? "未执行" : isError && !isDelivery ? "执行异常" : "权限已校验",
      isError && !isDelivery ? detail : undefined,
    ),
    makeStep(
      "outbound_gate",
      "出站把关（NO_REPLY 与脚本）",
      stopped || (isError && !isDelivery) ? "pending" : "done",
      binding ? `发回=${binding.back}` : "默认策略",
      undefined,
      binding?.outboundFilter,
    ),
    makeStep(
      "deliver",
      "sendChecked 复核送达",
      stopped ? "pending" : isError ? "failed" : "done",
      isError ? "送达失败" : isDelivery ? entry.summary : "已完成",
      isError || isDelivery ? detail : undefined,
    ),
  ];
}

export function synthesizeStepsFromResponse(result: WorldExplainResponse): WorldExplainPipelineStep[] {
  const matched = result.matches.find((m) => m.decision === "matched");
  const first = matched ?? result.matches[0];
  const stopped = !matched;
  const incompatible = !matched && result.matches.some((m) => m.decision === "incompatible");
  return [
    makeStep("ingest", "收到平台事件", "done", `${result.eventSummary.platform} · ${result.eventSummary.type}`),
    makeStep("identity", "识别身份与来源", "done", result.eventSummary.scopeKey ?? result.eventSummary.kind),
    makeStep(
      "fast_path",
      "控制指令与交互快通道",
      "done",
      result.eventSummary.type === "interaction.created" ? "命中交互快通道" : "常规消息",
    ),
    makeStep(
      "inbound_gate",
      "入站规则与过滤脚本",
      stopped ? "stopped" : "done",
      matched ? `命中 ${matched.bindingName}` : (first?.code ?? "skipped"),
      first?.reason,
    ),
    makeStep(
      "fifo_queue",
      "会话串行排队",
      stopped ? "pending" : "done",
      matched?.sessionId ? `会话 ${matched.sessionId}` : "已跳过",
    ),
    makeStep("execute_guard", "模型执行与工具守卫", stopped ? "pending" : "done", stopped ? "未执行" : "按账号策略执行"),
    makeStep("outbound_gate", "出站把关（NO_REPLY 与脚本）", stopped ? "pending" : "done", stopped ? "未触发" : "已检查出站规则"),
    makeStep(
      "deliver",
      "sendChecked 复核送达",
      incompatible ? "failed" : stopped ? "pending" : "done",
      incompatible ? "类型不兼容" : stopped ? "未发送" : "可正常送达",
    ),
  ];
}
