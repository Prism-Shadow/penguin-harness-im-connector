/**
 * Pure presentation metadata and helpers for the World scripts workbench:
 * built-in filter presets, revision/decision labels, tripped-status derivation, and error formatting.
 */
import type {
  WorldActivityEntry,
  WorldFilterRevisionRecord,
  WorldFilterRevisionStatus,
  WorldHookFilterRule,
} from "../../shared/vocabulary.js";
import { friendlyWorldError, type WorldFilterPresetItem } from "../api-meta";

export const DEFAULT_WORLD_FILTER_PRESETS: readonly WorldFilterPresetItem[] = [
  {
    id: "sample-30pct",
    direction: "inbound",
    title: "30% 抽样",
    description: "按 30% 概率放行群消息",
    defaultName: "sample-30pct",
    sampleBehavior: "30% 放行，其余丢弃",
    kind: "command",
  },
  {
    id: "debounce-3s",
    direction: "inbound",
    title: "3 秒连发合批",
    description: "合并 3 秒内连发消息",
    defaultName: "debounce-3s",
    sampleBehavior: "等待 3000ms 合批触发",
    kind: "debounce",
  },
  {
    id: "mask-secrets",
    direction: "outbound",
    title: "密钥脱敏",
    description: "发回前替换内网 IP 与密钥",
    defaultName: "mask-secrets",
    sampleBehavior: "敏感内容替换为 [REDACTED]",
    kind: "command",
  },
  {
    id: "block-drafts",
    direction: "outbound",
    title: "草稿拦截",
    description: "命中草稿标记时静默拦截",
    defaultName: "block-drafts",
    sampleBehavior: "含 [DRAFT] 时丢弃",
    kind: "command",
  },
];

export function resolveEffectiveFilterPresets(
  remote?: readonly WorldFilterPresetItem[],
): readonly WorldFilterPresetItem[] {
  return Array.isArray(remote) && remote.length > 0 ? remote : DEFAULT_WORLD_FILTER_PRESETS;
}

export const REVISION_STATUS_META: Readonly<
  Record<WorldFilterRevisionStatus, { label: string; short: string; tone: "success" | "neutral" | "danger" }>
> = {
  active: { label: "当前", short: "当前", tone: "success" },
  history: { label: "历史", short: "历史", tone: "neutral" },
  tripped: { label: "已熔断（连续报错 3 次）", short: "已熔断", tone: "danger" },
};

export function formatRevisionOption(rev: WorldFilterRevisionRecord): string {
  const meta = REVISION_STATUS_META[rev.status] ?? REVISION_STATUS_META.history;
  return `v${rev.revision} · ${meta.short}`;
}

export function defaultSampleText(direction: "inbound" | "outbound"): string {
  return direction === "outbound"
    ? "内网节点 10.0.0.8 构建已完成"
    : "@机器人 查看今天的发布进度";
}

export function decisionMeta(action: string): { label: string; tone: "success" | "attention" | "danger" } {
  if (action === "dispatch") return { label: "放行", tone: "success" };
  if (action === "send") return { label: "允许发出", tone: "success" };
  if (action === "defer") return { label: "暂缓", tone: "attention" };
  return { label: "丢弃", tone: "danger" };
}

export function extractExactFilterError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return friendlyWorldError(err, fallback);
}

/** Derives whether a rule is currently tripped based on drawer state, config, or recent activity. */
export function isRuleTripped(
  rule: WorldHookFilterRule,
  trippedMap: Readonly<Record<string, boolean>>,
  recentActivity: readonly WorldActivityEntry[],
): boolean {
  if (trippedMap[rule.name] !== undefined) return trippedMap[rule.name]!;
  if (rule.config?.tripped === true) return true;
  for (const entry of recentActivity) {
    if (!entry.summary.includes(rule.name)) continue;
    if (entry.status === "error" && entry.summary.includes("熔断")) return true;
    if (entry.status === "ok" && (entry.summary.includes("更新") || entry.summary.includes("回滚"))) {
      return false;
    }
  }
  return false;
}

/** Formats concise factual status (tone + Chinese label) for the table status column. */
export function resolveRuleStatus(
  rule: WorldHookFilterRule,
  tripped: boolean,
): { label: string; tone: "success" | "neutral" | "danger" } {
  if (tripped) return { label: "已熔断", tone: "danger" };
  if (rule.enabled) return { label: "启用", tone: "success" };
  return { label: "停用", tone: "neutral" };
}
