import { createHash } from "node:crypto";

export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}

export function identifier(value: unknown): string {
  check(typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value), "invalid_id");
  return value;
}

export function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "invalid_record");
  return value as Record<string, unknown>;
}

const CHAIN_TYPES = new Set(["text", "mention", "image", "voice", "file", "quote"]);
const MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const ACTION_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type TextPart = { type: "text"; text: string };
export type MentionPart = { type: "mention"; target: string; name?: string };
export type MediaPart = {
  type: "image" | "voice" | "file";
  ref?: string;
  name?: string;
  mime?: string;
  size?: number;
  durationMs?: number;
};
export type QuotePart = { type: "quote"; messageId: string; sender?: string; text?: string };
export type MessagePart = TextPart | MentionPart | MediaPart | QuotePart;
export type InteractionValue = string | number | boolean | string[];

export type DeliveryOptions = {
  allowInteractions?: boolean;
};

export type ConsumerAcceptRule = {
  kind: string;
  segments?: string[] | null;
  eventType: string;
  versions: number[];
  fields?: string[];
  requiredFields?: string[];
};

export type ConsumerManifest = {
  consumer: string;
  accepts: ConsumerAcceptRule[];
  optionalAccepts?: ConsumerAcceptRule[];
  supportsInteractions?: boolean;
  supportsParts?: boolean;
};

export type CompatibilityChannelSpec = {
  platform?: string;
  bot?: string;
  kind: string;
  peer?: string;
  topic?: string | null;
  segments?: readonly string[] | null;
};

export type CompatibilityEventSpec = {
  type: string;
  version?: number;
  optionalFields?: readonly string[];
  requiredFields?: readonly string[];
  parts?: readonly unknown[];
};

export type CompatibilityOptions = {
  allowInteractions?: boolean;
  consumerManifest?: ConsumerManifest;
  requiredFields?: readonly string[];
};

export type CompatibilityStatus = "compatible" | "degraded" | "incompatible";

export type DeliveryCompatibilityResult = {
  status: CompatibilityStatus;
  code: string;
  reason: string;
  warnings: string[];
  missingFields: string[];
  consumer: string;
  matchedRule?: ConsumerAcceptRule;
};

const MESSAGE_FIELDS = ["text", "mentioned", "sender", "media", "parts"];
const INTERACTION_FIELDS = ["interactionId", "action", "sender", "value", "targetMessageId"];

const PENGUIN_MESSAGE_RULES: ConsumerAcceptRule[] = [
  {
    kind: "private",
    segments: null,
    eventType: "message.created",
    versions: [1],
    fields: [...MESSAGE_FIELDS],
  },
  {
    kind: "private",
    segments: ["*"],
    eventType: "message.created",
    versions: [2],
    fields: [...MESSAGE_FIELDS],
  },
  {
    kind: "group",
    segments: null,
    eventType: "message.created",
    versions: [1],
    fields: [...MESSAGE_FIELDS],
  },
  {
    kind: "group",
    segments: ["*"],
    eventType: "message.created",
    versions: [2],
    fields: [...MESSAGE_FIELDS],
  },
];

const PENGUIN_INTERACTION_RULES: ConsumerAcceptRule[] = [
  {
    kind: "private",
    segments: null,
    eventType: "interaction.created",
    versions: [2],
    fields: [...INTERACTION_FIELDS],
  },
  {
    kind: "private",
    segments: ["*"],
    eventType: "interaction.created",
    versions: [2],
    fields: [...INTERACTION_FIELDS],
  },
  {
    kind: "group",
    segments: null,
    eventType: "interaction.created",
    versions: [2],
    fields: [...INTERACTION_FIELDS],
  },
  {
    kind: "group",
    segments: ["*"],
    eventType: "interaction.created",
    versions: [2],
    fields: [...INTERACTION_FIELDS],
  },
];

// Declarative consumer capability manifest for Penguin IM Connector.
// By default, IM Connector accepts private/group message.created (v1/v2) with
// structured parts preserved, while interaction.created v2 is opt-in via
// { allowInteractions: true }.
export const PENGUIN_IM_CONSUMER_MANIFEST: ConsumerManifest = {
  consumer: "penguin-im",
  accepts: PENGUIN_MESSAGE_RULES.map((rule) => ({
    ...rule,
    segments: rule.segments ? [...rule.segments] : null,
    versions: [...rule.versions],
    fields: rule.fields ? [...rule.fields] : undefined,
  })),
  optionalAccepts: PENGUIN_INTERACTION_RULES.map((rule) => ({
    ...rule,
    segments: rule.segments ? [...rule.segments] : null,
    versions: [...rule.versions],
    fields: rule.fields ? [...rule.fields] : undefined,
  })),
  supportsInteractions: false,
  supportsParts: true,
};

export function penguinConsumerManifest(options?: DeliveryOptions): ConsumerManifest {
  const allowInteractions = options?.allowInteractions === true;
  const baseRules = PENGUIN_MESSAGE_RULES.map((rule) => ({
    ...rule,
    segments: rule.segments ? [...rule.segments] : null,
    versions: [...rule.versions],
    fields: rule.fields ? [...rule.fields] : undefined,
  }));
  const interactionRules = PENGUIN_INTERACTION_RULES.map((rule) => ({
    ...rule,
    segments: rule.segments ? [...rule.segments] : null,
    versions: [...rule.versions],
    fields: rule.fields ? [...rule.fields] : undefined,
  }));
  return {
    consumer: PENGUIN_IM_CONSUMER_MANIFEST.consumer,
    accepts: allowInteractions ? [...baseRules, ...interactionRules] : baseRules,
    optionalAccepts: allowInteractions ? [] : interactionRules,
    supportsInteractions: allowInteractions,
    supportsParts: true,
  };
}

export function normalizeParts(raw: unknown): MessagePart[] {
  check(Array.isArray(raw) && raw.length > 0 && raw.length <= 64, "invalid_parts");
  let totalText = 0;
  return raw.map((item) => {
    check(item && typeof item === "object" && !Array.isArray(item), "invalid_part");
    const part = item as Record<string, unknown>;
    check(typeof part.type === "string" && CHAIN_TYPES.has(part.type), "invalid_part");
    switch (part.type) {
      case "text": {
        check(typeof part.text === "string" && part.text.length <= 8000, "invalid_part");
        totalText += part.text.length;
        check(totalText <= 16000, "invalid_part");
        return { type: "text", text: part.text };
      }
      case "mention": {
        const target = identifier(part.target ?? part.id);
        if (part.name !== undefined) {
          check(typeof part.name === "string" && part.name.length <= 128, "invalid_part");
        }
        return {
          type: "mention",
          target,
          ...(part.name !== undefined ? { name: part.name as string } : {}),
        };
      }
      case "image":
      case "voice":
      case "file": {
        const out: MediaPart = { type: part.type };
        if (part.ref !== undefined) out.ref = identifier(part.ref);
        if (part.name !== undefined) {
          check(
            typeof part.name === "string" && part.name.length > 0 && part.name.length <= 255,
            "invalid_part",
          );
          out.name = part.name;
        }
        if (part.mime !== undefined) {
          check(typeof part.mime === "string" && MIME_RE.test(part.mime), "invalid_part");
          out.mime = part.mime;
        }
        if (part.size !== undefined) {
          check(
            typeof part.size === "number" && Number.isSafeInteger(part.size) && part.size >= 0,
            "invalid_part",
          );
          out.size = part.size;
        }
        if (part.durationMs !== undefined) {
          check(
            part.type === "voice" &&
              typeof part.durationMs === "number" &&
              Number.isSafeInteger(part.durationMs) &&
              part.durationMs >= 0,
            "invalid_part",
          );
          out.durationMs = part.durationMs;
        }
        return out;
      }
      case "quote": {
        const out: QuotePart = { type: "quote", messageId: identifier(part.messageId) };
        if (part.sender !== undefined) out.sender = identifier(part.sender);
        if (part.text !== undefined) {
          check(typeof part.text === "string" && part.text.length <= 4000, "invalid_part");
          out.text = part.text;
        }
        return out;
      }
      default:
        throw new Error("invalid_part");
    }
  });
}

function normalizeInteractionValue(raw: unknown): InteractionValue | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    check(raw.length <= 1024, "invalid_value");
    return raw;
  }
  if (typeof raw === "number") {
    check(Number.isFinite(raw), "invalid_value");
    return raw;
  }
  if (typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) {
    check(
      raw.length <= 32 && raw.every((v) => typeof v === "string" && v.length <= 256),
      "invalid_value",
    );
    return [...(raw as string[])];
  }
  throw new Error("invalid_value");
}

export function scopeIdentity(channel: unknown) {
  const c = record(channel);
  const platform = identifier(c.platform);
  check(c.kind === "private" || c.kind === "group", "invalid_kind");
  const kind: "private" | "group" = c.kind;
  check(!("thread" in c || "thread_id" in c), "invalid_segments");
  if (c.topic !== null) {
    check(
      platform === "telegram" && kind === "group" && c.segments === undefined,
      "invalid_topic",
    );
    identifier(c.topic);
  }
  const segments = c.segments ?? [];
  check(
    c.segments === undefined ||
      (Array.isArray(c.segments) && c.segments.length > 0 && c.segments.length <= 32),
    "invalid_segments",
  );
  const ids = Array.from(segments as unknown[], identifier);
  const key = digest([platform, identifier(c.bot), kind, identifier(c.peer), c.topic, ...ids]);
  return { key, kind, version: (ids.length ? 2 : 1) as 1 | 2 };
}

export type InteractionDelivery = {
  eventType: "interaction.created";
  version: 2;
  subscription: string;
  consumer: string;
  deliveryId: string;
  eventId: string;
  interactionId: string;
  action: string;
  value?: InteractionValue;
  targetMessageId?: string;
  key: string;
  kind: "private" | "group";
  sender: string;
};

export type Delivery = {
  eventType?: "message.created" | "interaction.created";
  version?: number;
  subscription: string;
  consumer: string;
  deliveryId: string;
  eventId: string;
  key: string;
  kind: "private" | "group";
  sender: string;
  media: string[];
  self: boolean;
  mentioned: boolean;
  parts?: MessagePart[];
  interactionId?: string;
  action?: string;
  value?: InteractionValue;
  targetMessageId?: string;
};

export function parseInteractionDelivery(raw: unknown): InteractionDelivery {
  const d = record(raw);
  const e = record(d.event);
  const { key, kind } = scopeIdentity(e.channel);
  check(e.type === "interaction.created" && e.version === 2, "unsupported_event");
  const interactionId = identifier(e.interactionId);
  const eventId = digest(["interaction.created", key, interactionId]);
  check(key === e.key && eventId === e.eventId, "source_mismatch");
  const sender = identifier(e.sender);
  check(typeof e.action === "string" && ACTION_RE.test(e.action), "invalid_action");
  const value = normalizeInteractionValue(e.value);
  const targetMessageId =
    e.targetMessageId !== undefined ? identifier(e.targetMessageId) : undefined;
  const subscription = identifier(d.subscription);
  const consumer = identifier(d.consumer);
  const deliveryId = digest([consumer, subscription, eventId]);
  check(deliveryId === d.deliveryId, "delivery_mismatch");
  return {
    eventType: "interaction.created",
    version: 2,
    subscription,
    consumer,
    deliveryId,
    eventId,
    interactionId,
    action: e.action,
    ...(value !== undefined ? { value } : {}),
    ...(targetMessageId !== undefined ? { targetMessageId } : {}),
    key,
    kind,
    sender,
  };
}

// Trust only the authenticated local publisher. Validate identifiers again at
// receipt so neither a renamed alias nor an adjacent topic can redirect a turn.
export function delivery(raw: unknown, options?: DeliveryOptions): Delivery {
  const d = record(raw);
  const e = record(d.event);
  const { key, kind, version } = scopeIdentity(e.channel);
  if (e.type === "interaction.created") {
    check(options?.allowInteractions === true, "unsupported_event");
    const parsed = parseInteractionDelivery(raw);
    return {
      ...parsed,
      media: [],
      self: false,
      mentioned: false,
    };
  }
  check(e.version === version && e.type === "message.created", "unsupported_event");
  const eventId = digest([e.type, key, identifier(e.messageId)]);
  check(key === e.key && eventId === e.eventId, "source_mismatch");
  check(typeof e.self === "boolean" && typeof e.mentioned === "boolean", "missing_evidence");
  check(typeof e.text === "string" && e.text.length <= 8000, "invalid_text");
  const media = e.media ?? [];
  check(
    Array.isArray(media) &&
      media.length <= 4 &&
      media.every((k) => ["image", "voice", "file", "unsupported"].includes(k)),
    "invalid_media",
  );
  const parts = e.parts !== undefined ? normalizeParts(e.parts) : undefined;
  const subscription = identifier(d.subscription);
  const consumer = identifier(d.consumer);
  const deliveryId = digest([consumer, subscription, eventId]);
  check(deliveryId === d.deliveryId, "delivery_mismatch");
  return {
    eventType: "message.created",
    version: version as 1 | 2,
    subscription,
    consumer,
    deliveryId,
    eventId,
    key,
    kind,
    sender: identifier(e.sender),
    media: media as string[],
    self: e.self,
    mentioned: e.mentioned,
    ...(parts ? { parts } : {}),
  };
}

function segmentsMatch(
  ruleSegments: readonly string[] | null | undefined,
  actualSegments: readonly string[] | null,
): boolean {
  if (ruleSegments === undefined) return true;
  if (ruleSegments === null || ruleSegments.length === 0) {
    return !actualSegments || actualSegments.length === 0;
  }
  if (!actualSegments || actualSegments.length === 0) return false;
  if (ruleSegments.length === 1 && ruleSegments[0] === "*") return true;
  const hasTrailingWildcard = ruleSegments[ruleSegments.length - 1] === "*";
  if (hasTrailingWildcard) {
    if (actualSegments.length < ruleSegments.length) return false;
    for (let i = 0; i < ruleSegments.length - 1; i++) {
      if (ruleSegments[i] !== "*" && ruleSegments[i] !== actualSegments[i]) return false;
    }
    return true;
  }
  if (ruleSegments.length !== actualSegments.length) return false;
  for (let i = 0; i < ruleSegments.length; i++) {
    if (ruleSegments[i] !== "*" && ruleSegments[i] !== actualSegments[i]) return false;
  }
  return true;
}

export function checkDeliveryCompatibility(
  channel: CompatibilityChannelSpec,
  eventSpec: CompatibilityEventSpec,
  options?: CompatibilityOptions,
): DeliveryCompatibilityResult {
  const manifest =
    options?.consumerManifest ??
    penguinConsumerManifest({ allowInteractions: options?.allowInteractions === true });
  const consumer = manifest.consumer;
  const kind = channel.kind;
  const segments =
    Array.isArray(channel.segments) && channel.segments.length > 0 ? channel.segments : null;
  const eventType = eventSpec.type;
  const version =
    eventSpec.version !== undefined
      ? eventSpec.version
      : eventType === "interaction.created"
        ? 2
        : segments || (kind !== "private" && kind !== "group")
          ? 2
          : 1;

  const kindMatches = manifest.accepts.filter((r) => r.kind === "*" || r.kind === kind);
  if (kindMatches.length === 0) {
    const supportedKinds = [...new Set(manifest.accepts.map((r) => r.kind))];
    return {
      status: "incompatible",
      code: "invalid_kind",
      reason: `消费者 ${consumer} 不支持资源类型 "${kind}"（仅支持：${supportedKinds.join("、")}）`,
      warnings: [],
      missingFields: [],
      consumer,
    };
  }

  const eventMatches = kindMatches.filter(
    (r) => r.eventType === "*" || r.eventType === eventType,
  );
  if (eventMatches.length === 0) {
    const canOptIn =
      manifest.optionalAccepts?.some(
        (r) =>
          (r.kind === "*" || r.kind === kind) &&
          (r.eventType === "*" || r.eventType === eventType),
      ) === true;
    return {
      status: "incompatible",
      code: "unsupported_event",
      reason: canOptIn
        ? `消费者 ${consumer} 当前未开启 "${eventType}" 消费模式（如需消费按钮/交互事件，请显式启用 allowInteractions: true）`
        : `消费者 ${consumer} 不支持事件类型 "${eventType}"`,
      warnings: [],
      missingFields: [],
      consumer,
    };
  }

  const segmentMatches = eventMatches.filter((r) => segmentsMatch(r.segments, segments));
  if (segmentMatches.length === 0) {
    return {
      status: "incompatible",
      code: "unsupported_segments",
      reason: `消费者 ${consumer} 不支持资源路径层级（segments=${JSON.stringify(segments)}）`,
      warnings: [],
      missingFields: [],
      consumer,
    };
  }

  const versionMatches = segmentMatches.filter((r) => r.versions.includes(version));
  if (versionMatches.length === 0) {
    return {
      status: "incompatible",
      code: "unsupported_version",
      reason: `消费者 ${consumer} 不支持 ${eventType} v${version}`,
      warnings: [],
      missingFields: [],
      consumer,
    };
  }

  const matchedRule = versionMatches[0]!;
  const preservedFields = new Set(matchedRule.fields ?? []);
  if (manifest.supportsParts === false) preservedFields.delete("parts");

  const requiredFields = [
    ...new Set([
      ...(eventSpec.requiredFields ?? []),
      ...(options?.requiredFields ?? []),
      ...(matchedRule.requiredFields ?? []),
    ]),
  ];
  const missingRequired = requiredFields.filter((f) => !preservedFields.has(f));
  if (missingRequired.length > 0) {
    return {
      status: "incompatible",
      code: "missing_required_field",
      reason: `绑定规则强依赖字段 ${missingRequired.join("、")}，但消费者 ${consumer} 未声明保留这些字段`,
      warnings: [],
      missingFields: missingRequired,
      consumer,
      matchedRule,
    };
  }

  const optionalFields = [
    ...new Set([
      ...(eventSpec.optionalFields ?? []),
      ...(Array.isArray(eventSpec.parts) && eventSpec.parts.length > 0 ? ["parts"] : []),
    ]),
  ];
  const missingOptional = optionalFields.filter((f) => !preservedFields.has(f));
  if (missingOptional.length > 0) {
    const warnings = missingOptional.map((f) =>
      f === "parts"
        ? `消费者 ${consumer} 不保留结构化消息链 parts，解析后将降级为纯文本正文`
        : `消费者 ${consumer} 未保留可选字段 "${f}"，部分语义将降级`,
    );
    return {
      status: "degraded",
      code: missingOptional.includes("parts") ? "parts_dropped" : "optional_fields_dropped",
      reason: warnings.join("；"),
      warnings,
      missingFields: missingOptional,
      consumer,
      matchedRule,
    };
  }

  return {
    status: "compatible",
    code: "ok",
    reason: `消费者 ${consumer} 完全兼容 ${kind}${segments ? `(${segments.join("/")})` : ""} 的 ${eventType} v${version} 事件`,
    warnings: [],
    missingFields: [],
    consumer,
    matchedRule,
  };
}
