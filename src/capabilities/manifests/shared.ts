/**
 * Shared platform constants, display labels, read-only board manifest, and
 * consumer manifests for the IM connector capability model.
 */

import type {
  WorldConsumerManifest,
  WorldDeliveryState,
  WorldPlatform,
  WorldPlatformManifest,
} from "../../shared/vocabulary.js";

export const WORLD_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
] as const;

export const PLATFORM_DISPLAY_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const DELIVERY_STATE_LABELS: Readonly<Record<WorldDeliveryState, string>> = {
  waiting: "等待投递",
  running_deferred: "后台运行·延迟投递",
  delivered: "已送达",
  reply_expired: "回复已过期",
  blocked_target_changed: "目标变更已拦截",
  uncertain: "结果待确认",
};

export const BOARD_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "board",
  adapter: "board-readonly",
  readOnly: true,
  supportedResources: [{ kind: "board", maxDepth: 2, segmentKinds: ["card", "column"] }],
  supportedEvents: [
    {
      type: "message.created",
      versions: [2],
      optionalFields: ["parts"],
      matchFilters: ["message"],
    },
  ],
  requiredActions: [],
  optionalActions: ["history"],
  platformSpecificActions: [],
  dynamicConditions: {
    reply: "只读看板适配器不包含任何写回动作",
  },
};

export const PENGUIN_IM_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
  ],
  supportsInteractions: true,
  supportsParts: true,
};

export const PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im-text-only",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
  ],
  supportsInteractions: false,
  supportsParts: false,
};

export const BOARD_AUDIT_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "board-audit",
  accepts: [
    {
      kind: "board",
      segments: null,
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
    {
      kind: "board",
      segments: ["**"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
  ],
  supportsInteractions: false,
  supportsParts: true,
};

/** Resolves a built-in consumer manifest by name (defaults to `penguin-im`). */
export function getConsumerManifest(name?: string): WorldConsumerManifest {
  if (name === "board-audit") return BOARD_AUDIT_CONSUMER_MANIFEST;
  if (name === "penguin-im-text-only") return PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST;
  return PENGUIN_IM_CONSUMER_MANIFEST;
}
