/**
 * Pure static fallback metadata for the 4 zero-code World filter presets so the
 * quick-picker renders instantaneously before `GET /api/world/filters/presets` settles.
 */
import type { WorldFilterPresetItem } from "../api-meta";

export const DEFAULT_WORLD_FILTER_PRESETS: readonly WorldFilterPresetItem[] = [
  {
    id: "sample-30pct",
    direction: "inbound",
    title: "30% 概率群内插嘴",
    description: "按 30% 概率随机唤醒 AI 参与群聊，活跃气氛同时避免每句都刷屏。",
    defaultName: "sample-30pct",
    sampleBehavior: "随机 30% 放行进 AI，其余消息静默丢弃",
    kind: "command",
  },
  {
    id: "debounce-3s",
    direction: "inbound",
    title: "连发 3 秒防抖合批",
    description: "将群友 3 秒内连续发送的多条消息合并为一条再交由 AI 统一回复。",
    defaultName: "debounce-3s",
    sampleBehavior: "等待 3000ms 合批窗口后合并触发一次 AI",
    kind: "debounce",
  },
  {
    id: "mask-secrets",
    direction: "outbound",
    title: "内网 IP / 密钥自动打码",
    description: "在回复发出前自动检测并脱敏内网 IP、API Key 与常见密钥片段。",
    defaultName: "mask-secrets",
    sampleBehavior: "命中 10.x / 192.168.x / sk- 等敏感片段自动替换为 [REDACTED]",
    kind: "command",
  },
  {
    id: "block-drafts",
    direction: "outbound",
    title: "草稿标记静默拦截",
    description: "当回复包含草稿或内部标记时自动拦截，防止未完成内容发到外部群。",
    defaultName: "block-drafts",
    sampleBehavior: "检测到 [DRAFT] / [内部草稿] 标记时静默拦截不发送",
    kind: "command",
  },
];

export function resolveEffectiveFilterPresets(
  remote?: readonly WorldFilterPresetItem[],
): readonly WorldFilterPresetItem[] {
  return Array.isArray(remote) && remote.length > 0 ? remote : DEFAULT_WORLD_FILTER_PRESETS;
}
