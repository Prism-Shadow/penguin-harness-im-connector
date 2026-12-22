/** Pure helpers for separating message pipeline traces from transport logs and building 8-step views. */
import type {
  WorldActivityEntry,
  WorldBotInfo,
  WorldExplainPipelineStep,
  WorldExplainResponse,
  WorldOverviewResponse,
} from "../../shared/vocabulary.js";
import { getTransportBadgeMeta, WORLD_PLATFORM_META } from "../api-meta";

export type ActivityViewFilter = "messages" | "extension" | "blocked" | "error" | "transport";

export interface CollapsedActivityItem {
  entry: WorldActivityEntry;
  count: number;
}

export interface TransportEventDetail {
  platformLabel: string;
  botLabel: string;
  liveStatusLabel: string;
  liveTone: "success" | "attention" | "danger" | "neutral";
  timeLabel: string;
  summary: string;
  detail?: string;
  advice: string;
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
  extensionName?: string,
): WorldExplainPipelineStep {
  return {
    key,
    title,
    state,
    fact,
    ...(detail ? { detail } : {}),
    ...(filterName ? { filterName } : {}),
    ...(extensionName ? { extensionName } : {}),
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

export function isTransportActivity(entry: WorldActivityEntry): boolean {
  return entry.kind === "transport";
}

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
  if (entry.status === "ok" || entry.kind === "extension") return "success";
  if (entry.kind === "inbound" || entry.kind === "outbound") return "info";
  return "neutral";
}

export function matchesViewFilter(
  entry: WorldActivityEntry,
  filter: ActivityViewFilter,
): boolean {
  const transport = isTransportActivity(entry);
  if (filter === "transport") return transport;
  if (filter === "messages") return !transport;
  if (filter === "extension") return !transport && entry.kind === "extension";
  const hay = `${entry.summary} ${entry.detail ?? ""}`;
  if (filter === "blocked") {
    return !transport && (entry.kind === "skipped" || /拦截|跳过|drop|blocked|静音|未命中/i.test(hay));
  }
  return entry.status === "error" || /失败|异常|出错|错误|error|expired/i.test(hay);
}

/** Checks whether an activity entry belongs to the active Penguin chat session or any of its bound scopes. */
export function matchesSessionScopes(
  entry: WorldActivityEntry,
  sessionId: string | undefined,
  sessionScopeKeys: ReadonlySet<string>,
): boolean {
  if (!sessionId) return true;
  if (entry.sessionId && entry.sessionId === sessionId) return true;
  if (entry.scopeKey && sessionScopeKeys.has(entry.scopeKey)) return true;
  return false;
}

/** Counts entries in each view bucket (after optional platform/session narrowing). */
export function countActivityBuckets(
  entries: readonly WorldActivityEntry[],
): Record<ActivityViewFilter, number> {
  const counts: Record<ActivityViewFilter, number> = {
    messages: 0,
    extension: 0,
    blocked: 0,
    error: 0,
    transport: 0,
  };
  for (const entry of entries) {
    if (matchesViewFilter(entry, "messages")) counts.messages += 1;
    if (matchesViewFilter(entry, "extension")) counts.extension += 1;
    if (matchesViewFilter(entry, "blocked")) counts.blocked += 1;
    if (matchesViewFilter(entry, "error")) counts.error += 1;
    if (matchesViewFilter(entry, "transport")) counts.transport += 1;
  }
  return counts;
}

/** Collapses consecutive identical activity entries so repetitive bursts stay compact. */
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

/** Picks the newest non-transport item to drive the initial 8-step message view. */
export function pickDefaultMessageActivity(
  items: readonly CollapsedActivityItem[],
): WorldActivityEntry | null {
  const real = items.find((item) => !isTransportActivity(item.entry));
  return real?.entry ?? null;
}

/** Builds an honest transport diagnostic summary (never pretends a reconnect walked the 8-step message pipeline). */
export function buildTransportEventDetail(
  entry: WorldActivityEntry,
  overview: WorldOverviewResponse,
): TransportEventDetail {
  const platformLabel = entry.platform
    ? (WORLD_PLATFORM_META[entry.platform]?.label ?? entry.platform)
    : "系统";
  const matchingBot: WorldBotInfo | undefined = overview.bots.find(
    (b) => b.platform === entry.platform && entry.summary.includes(b.label),
  ) ?? overview.bots.find((b) => b.platform === entry.platform);
  const transportMeta = matchingBot ? getTransportBadgeMeta(matchingBot) : null;
  const isConnectedNow =
    matchingBot?.transportState === "connected" || matchingBot?.state === "connected";
  const raw = `${entry.summary} ${entry.detail ?? ""}`;

  let advice = "这是机器人底层长连接状态日志，不经过 8 步消息路由链路。";
  if (entry.status === "error" || /断开|重连|fetch failed|4009|TLS|timeout/i.test(raw)) {
    advice = isConnectedNow
      ? "属于网络波动导致的短暂断线重连，当前机器人已恢复在线，无需额外处理。"
      : "当前连接尚未恢复；请检查本机网络/代理设置，或切到「空间」选中该机器人点击「检测连接」。";
  } else if (/就绪|已连接|connected/i.test(raw)) {
    advice = "长连接已正常建立，可以实时收发该平台的群聊与私聊消息。";
  }

  return {
    platformLabel,
    botLabel: matchingBot?.label ?? `${platformLabel} 机器人`,
    liveStatusLabel: transportMeta?.label ?? matchingBot?.statusLabel ?? "未知",
    liveTone:
      transportMeta?.tone === "success" ||
      transportMeta?.tone === "attention" ||
      transportMeta?.tone === "danger"
        ? transportMeta.tone
        : "neutral",
    timeLabel: formatShortTime(entry.at),
    summary: entry.summary,
    ...(entry.detail ? { detail: entry.detail } : {}),
    advice,
  };
}

export function synthesizeStepsFromActivity(
  entry: WorldActivityEntry,
  overview: WorldOverviewResponse,
): WorldExplainPipelineStep[] {
  const binding = entry.scopeKey
    ? (overview.bindings.find(
        (b) => b.scopeKey === entry.scopeKey && (!entry.sessionId || b.sessionId === entry.sessionId),
      ) ?? overview.bindings.find((b) => b.scopeKey === entry.scopeKey))
    : undefined;
  const pLabel = entry.platform ? (WORLD_PLATFORM_META[entry.platform]?.label ?? entry.platform) : "系统";
  const isError = entry.status === "error";
  const isDelivery = entry.kind === "outbound" || entry.kind === "delivery";
  const isExtension = entry.kind === "extension";
  const stopped = entry.kind === "skipped" || entry.kind === "discovered";
  const detail = entry.detail || entry.summary;
  const matchedExtension = isExtension
    ? overview.extensions?.find(
        (ext) =>
          entry.summary.includes(ext.name) ||
          (entry.detail?.includes(ext.name) ?? false) ||
          (ext.title ? entry.summary.includes(ext.title) : false),
      )
    : undefined;
  return [
    makeStep("ingest", "收到平台事件", "done", `${pLabel} · ${entry.chatLabel ?? entry.scopeKey ?? "未指定"}`),
    makeStep("identity", "识别身份与来源", "done", entry.scopeKey ?? `事件 ${entry.kind}`),
    makeStep(
      "fast_path",
      "控制指令与扩展快通道",
      isExtension && isError ? "failed" : "done",
      isExtension
        ? entry.summary
        : entry.kind === "action" || entry.kind === "approval"
          ? "命中交互/控制快通道"
          : "常规消息",
      isExtension ? detail : undefined,
      undefined,
      matchedExtension?.name,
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
