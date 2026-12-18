import { expect, test } from "vitest";
import {
  PENGUIN_IM_CONSUMER_MANIFEST,
  checkDeliveryCompatibility,
  delivery,
  digest,
  normalizeParts,
  parseInteractionDelivery,
  penguinConsumerManifest,
  scopeIdentity,
  type ConsumerManifest,
  type MessagePart,
} from "../src/delivery.js";
import { incoming, Manager, type Feed } from "../src/manager.js";
import { Hooks } from "../src/hooks.js";
import { Worker } from "../src/worker.js";
import { taskInput } from "../src/dispatch.js";

const GROUP_CHANNEL = {
  platform: "discord",
  bot: "demo",
  kind: "group" as const,
  peer: "project",
  topic: null,
};

const THREAD_CHANNEL = {
  ...GROUP_CHANNEL,
  segments: ["thread", "42"],
};

const BOARD_CHANNEL = {
  ...GROUP_CHANNEL,
  platform: "boardcli",
  kind: "board" as const,
};

const BOARD_AUDIT_CONSUMER_MANIFEST: ConsumerManifest = {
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
      segments: ["*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
  ],
  supportsInteractions: false,
  supportsParts: true,
};

const TEXT_ONLY_LEGACY_CONSUMER: ConsumerManifest = {
  consumer: "legacy-text-only",
  accepts: [
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
  ],
  supportsInteractions: false,
  supportsParts: false,
};

function makeMessagePacket(
  channel: Record<string, unknown>,
  overrides: {
    messageId?: string;
    sender?: string;
    text?: string;
    mentioned?: boolean;
    self?: boolean;
    parts?: MessagePart[];
    media?: string[];
  } = {},
) {
  const segments = Array.isArray(channel.segments) ? channel.segments : [];
  const key = digest([
    channel.platform,
    channel.bot,
    channel.kind,
    channel.peer,
    channel.topic ?? null,
    ...segments,
  ]);
  const messageId = overrides.messageId ?? "m1";
  const eventId = digest(["message.created", key, messageId]);
  const subscription = "sample";
  const consumer = "penguin";
  const deliveryId = digest([consumer, subscription, eventId]);
  const version = segments.length > 0 || !["private", "group"].includes(String(channel.kind)) ? 2 : 1;
  return {
    consumer,
    subscription,
    deliveryId,
    event: {
      version,
      type: "message.created",
      channel,
      key,
      eventId,
      messageId,
      sender: overrides.sender ?? "alice",
      self: overrides.self ?? false,
      mentioned: overrides.mentioned ?? true,
      text: overrides.text ?? "hello",
      ...(overrides.media ? { media: overrides.media } : {}),
      ...(overrides.parts ? { parts: overrides.parts } : {}),
    },
  };
}

function makeInteractionPacket(
  channel: Record<string, unknown>,
  overrides: {
    interactionId?: string;
    sender?: string;
    action?: string;
    value?: string | number | boolean | string[];
    targetMessageId?: string;
  } = {},
) {
  const segments = Array.isArray(channel.segments) ? channel.segments : [];
  const key = digest([
    channel.platform,
    channel.bot,
    channel.kind,
    channel.peer,
    channel.topic ?? null,
    ...segments,
  ]);
  const interactionId = overrides.interactionId ?? "c1";
  const eventId = digest(["interaction.created", key, interactionId]);
  const subscription = "sample";
  const consumer = "penguin";
  const deliveryId = digest([consumer, subscription, eventId]);
  return {
    consumer,
    subscription,
    deliveryId,
    event: {
      version: 2,
      type: "interaction.created",
      channel,
      key,
      eventId,
      interactionId,
      sender: overrides.sender ?? "alice",
      action: overrides.action ?? "button.confirm",
      ...(overrides.value !== undefined ? { value: overrides.value } : {}),
      ...(overrides.targetMessageId !== undefined
        ? { targetMessageId: overrides.targetMessageId }
        : {}),
    },
  };
}

test("6-scenario compatibility matrix matches probe.mjs boundaries and opt-in capabilities", () => {
  // 1. 普通群消息 (message.created v1) -> accepted
  const groupPacket = makeMessagePacket(GROUP_CHANNEL);
  const groupResult = delivery(groupPacket);
  expect(groupResult.eventType).toBe("message.created");
  expect(groupResult.version).toBe(1);
  expect(groupResult.eventId).toBe(groupPacket.event.eventId);
  expect(groupResult.parts).toBeUndefined();
  expect(
    checkDeliveryCompatibility(GROUP_CHANNEL, { type: "message.created", version: 1 }),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "penguin-im" });

  // 2. 话题消息 (message.created v2) -> accepted with exact thread key
  const threadPacket = makeMessagePacket(THREAD_CHANNEL);
  const threadResult = delivery(threadPacket);
  expect(threadResult.eventType).toBe("message.created");
  expect(threadResult.version).toBe(2);
  expect(threadResult.key).toBe(scopeIdentity(THREAD_CHANNEL).key);
  expect(threadResult.key).not.toBe(groupResult.key);
  expect(
    checkDeliveryCompatibility(THREAD_CHANNEL, { type: "message.created", version: 2 }),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "penguin-im" });

  // 3. 带提及和正文的消息链 (message.created v1 + parts) -> accepted AND parts preserved!
  const richParts: MessagePart[] = [
    { type: "mention", target: "bob" },
    { type: "text", text: "hello" },
  ];
  const richPacket = makeMessagePacket(GROUP_CHANNEL, { parts: richParts });
  const richResult = delivery(richPacket);
  expect(richResult.eventType).toBe("message.created");
  expect(richResult.version).toBe(1);
  expect(richResult.parts).toEqual([
    { type: "mention", target: "bob" },
    { type: "text", text: "hello" },
  ]);
  expect(richResult.parts).toHaveLength(2);
  expect(
    checkDeliveryCompatibility(GROUP_CHANNEL, {
      type: "message.created",
      version: 1,
      optionalFields: ["parts"],
      parts: richParts,
    }),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "penguin-im", warnings: [] });

  // Verify degraded vs incompatible distinction for a legacy text-only consumer
  expect(
    checkDeliveryCompatibility(
      GROUP_CHANNEL,
      { type: "message.created", version: 1, optionalFields: ["parts"], parts: richParts },
      { consumerManifest: TEXT_ONLY_LEGACY_CONSUMER },
    ),
  ).toMatchObject({
    status: "degraded",
    code: "parts_dropped",
    missingFields: ["parts"],
  });
  expect(
    checkDeliveryCompatibility(
      GROUP_CHANNEL,
      { type: "message.created", version: 1, requiredFields: ["parts"], parts: richParts },
      { consumerManifest: TEXT_ONLY_LEGACY_CONSUMER },
    ),
  ).toMatchObject({
    status: "incompatible",
    code: "missing_required_field",
    missingFields: ["parts"],
  });

  // 4. 频道按钮 (interaction.created v2) -> rejected by default, accepted with allowInteractions: true
  const channelClickPacket = makeInteractionPacket(GROUP_CHANNEL, {
    value: "approve",
    targetMessageId: "m1",
  });
  expect(() => delivery(channelClickPacket)).toThrow("unsupported_event");
  expect(
    checkDeliveryCompatibility(GROUP_CHANNEL, { type: "interaction.created", version: 2 }),
  ).toMatchObject({ status: "incompatible", code: "unsupported_event", consumer: "penguin-im" });

  const channelClickAccepted = delivery(channelClickPacket, { allowInteractions: true });
  expect(channelClickAccepted).toMatchObject({
    eventType: "interaction.created",
    version: 2,
    eventId: channelClickPacket.event.eventId,
    key: scopeIdentity(GROUP_CHANNEL).key,
    kind: "group",
    sender: "alice",
    interactionId: "c1",
    action: "button.confirm",
    value: "approve",
    targetMessageId: "m1",
  });
  expect(parseInteractionDelivery(channelClickPacket)).toMatchObject({
    eventType: "interaction.created",
    version: 2,
    interactionId: "c1",
    action: "button.confirm",
    value: "approve",
    targetMessageId: "m1",
  });
  expect(
    checkDeliveryCompatibility(
      GROUP_CHANNEL,
      { type: "interaction.created", version: 2 },
      { allowInteractions: true },
    ),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "penguin-im" });

  // 5. 话题按钮 (interaction.created v2) -> rejected by default, accepted with opt-in & exact thread key
  const threadClickPacket = makeInteractionPacket(THREAD_CHANNEL);
  expect(() => delivery(threadClickPacket)).toThrow("unsupported_event");
  expect(
    checkDeliveryCompatibility(THREAD_CHANNEL, { type: "interaction.created", version: 2 }),
  ).toMatchObject({ status: "incompatible", code: "unsupported_event", consumer: "penguin-im" });

  const threadClickAccepted = delivery(threadClickPacket, { allowInteractions: true });
  expect(threadClickAccepted.key).toBe(scopeIdentity(THREAD_CHANNEL).key);
  expect(threadClickAccepted.key).not.toBe(scopeIdentity(GROUP_CHANNEL).key);
  expect(threadClickAccepted.interactionId).toBe("c1");
  expect(threadClickAccepted.action).toBe("button.confirm");
  expect(
    checkDeliveryCompatibility(
      THREAD_CHANNEL,
      { type: "interaction.created", version: 2 },
      { allowInteractions: true },
    ),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "penguin-im" });

  // 6. 看板消息 (kind: 'board') -> rejected by IM Connector, incompatible for penguin-im, compatible for board-audit!
  const boardPacket = makeMessagePacket(BOARD_CHANNEL);
  expect(() => delivery(boardPacket)).toThrow("invalid_kind");
  expect(() => delivery(boardPacket, { allowInteractions: true })).toThrow("invalid_kind");
  expect(
    checkDeliveryCompatibility(BOARD_CHANNEL, { type: "message.created", version: 2 }),
  ).toMatchObject({ status: "incompatible", code: "invalid_kind", consumer: "penguin-im" });
  expect(
    checkDeliveryCompatibility(
      BOARD_CHANNEL,
      { type: "message.created", version: 2 },
      { consumerManifest: BOARD_AUDIT_CONSUMER_MANIFEST },
    ),
  ).toMatchObject({ status: "compatible", code: "ok", consumer: "board-audit" });
});

test("consumer manifest accurately declares default text+parts and opt-in interaction capabilities", () => {
  expect(PENGUIN_IM_CONSUMER_MANIFEST.consumer).toBe("penguin-im");
  expect(PENGUIN_IM_CONSUMER_MANIFEST.supportsParts).toBe(true);
  expect(PENGUIN_IM_CONSUMER_MANIFEST.supportsInteractions).toBe(false);
  expect(PENGUIN_IM_CONSUMER_MANIFEST.accepts.every((r) => r.eventType === "message.created")).toBe(
    true,
  );
  expect(
    PENGUIN_IM_CONSUMER_MANIFEST.optionalAccepts?.some(
      (r) => r.eventType === "interaction.created" && r.versions.includes(2),
    ),
  ).toBe(true);

  const interactiveManifest = penguinConsumerManifest({ allowInteractions: true });
  expect(interactiveManifest.supportsInteractions).toBe(true);
  expect(
    interactiveManifest.accepts.some(
      (r) => r.kind === "group" && r.eventType === "interaction.created" && r.versions.includes(2),
    ),
  ).toBe(true);
});

test("normalizeParts validates all 6 part types and rejects malformed parts", () => {
  const parts = normalizeParts([
    { type: "mention", id: "bob", name: "Bob" },
    { type: "text", text: "please check" },
    { type: "image", ref: "img_1", mime: "image/png", size: 1024 },
    { type: "voice", ref: "v_1", mime: "audio/ogg", durationMs: 2500 },
    { type: "file", ref: "f_1", name: "spec.pdf", mime: "application/pdf", size: 4096 },
    { type: "quote", messageId: "m0", sender: "carol", text: "earlier note" },
  ]);
  expect(parts).toEqual([
    { type: "mention", target: "bob", name: "Bob" },
    { type: "text", text: "please check" },
    { type: "image", ref: "img_1", mime: "image/png", size: 1024 },
    { type: "voice", ref: "v_1", mime: "audio/ogg", durationMs: 2500 },
    { type: "file", ref: "f_1", name: "spec.pdf", mime: "application/pdf", size: 4096 },
    { type: "quote", messageId: "m0", sender: "carol", text: "earlier note" },
  ]);

  expect(() => normalizeParts([])).toThrow("invalid_parts");
  expect(() => normalizeParts([{ type: "unknown" }])).toThrow("invalid_part");
  expect(() => normalizeParts([{ type: "image", durationMs: 100 }])).toThrow("invalid_part");
  expect(() => normalizeParts([{ type: "mention", target: "../bad" }])).toThrow("invalid_id");
});

test("manager incoming, worker observations, and taskInput preserve parts without regressing plain messages", async () => {
  const key = scopeIdentity(GROUP_CHANNEL).key;
  const feed: Feed = {
    key,
    on: "discord/project",
    subscription: "sample",
    consumer: "penguin",
    match: "mention",
    media: false,
  };
  const richParts: MessagePart[] = [
    { type: "mention", target: "bob" },
    { type: "text", text: "hello team" },
  ];
  const richRaw = {
    ...makeMessagePacket(GROUP_CHANNEL, { text: "hello team", parts: richParts }),
    cursor: { epoch: "ep1", seq: 1 },
    replyAvailable: false,
  };
  const parsedInput = incoming(richRaw, feed);
  expect(parsedInput.parts).toEqual(richParts);

  // taskInput forwards parts in JSON payload when present, omits when absent
  const richPrompt = await taskInput(
    parsedInput,
    parsedInput.text,
    async () => {
      throw new Error("unexpected_call");
    },
    false,
    "discord/project",
  );
  expect(JSON.parse(richPrompt.text)).toMatchObject({
    text: "hello team",
    parts: richParts,
  });

  const plainRaw = {
    ...makeMessagePacket(GROUP_CHANNEL, { messageId: "m2", text: "plain message" }),
    cursor: { epoch: "ep1", seq: 2 },
    replyAvailable: false,
  };
  const plainInput = incoming(plainRaw, feed);
  expect(plainInput.parts).toBeUndefined();
  const plainPrompt = await taskInput(
    plainInput,
    plainInput.text,
    async () => {
      throw new Error("unexpected_call");
    },
    false,
    "discord/project",
  );
  expect(JSON.parse(plainPrompt.text)).not.toHaveProperty("parts");

  // Worker observer preserves parts cleanly
  const db = new Hooks(":memory:", "proj_parts");
  db.set({
    name: "obs_group",
    session: "sess_obs",
    scope: "discord/project",
    key,
    kind: "group",
    on: "mention",
    back: "none",
    observe: true,
  });
  const pending: Array<Record<string, unknown>> = [];
  let sub = "";
  let consumer = "";
  const m = new Manager(
    db,
    { port: 1, projectId: "proj_parts", agentId: "agent1", workspace: "." },
    async () => {
      throw new Error("unexpected_session");
    },
    async (op, params) => {
      if (op === "ls") {
        return { key, channel: GROUP_CHANNEL, events: ["mention"], on: "discord/project" };
      }
      if (op === "subscriptions.create") {
        sub = String((params as { subscription: string }).subscription);
        consumer = String((params as { consumer: string }).consumer);
        return { ...(params as object), key, cursor: { epoch: "ep1", seq: 0 } };
      }
      if (op === "inbox.pending") return [...pending];
      if (op === "inbox.ack") {
        const id = (params as { deliveryId: string }).deliveryId;
        const idx = pending.findIndex((p) => p.deliveryId === id);
        if (idx >= 0) pending.splice(idx, 1);
        return { ok: true };
      }
      return { ok: true };
    },
  );
  const worker = new Worker(m, async () => {
    throw new Error("unexpected_task");
  });
  try {
    await worker.tick();
    const eventId = digest(["message.created", key, "m_obs"]);
    pending.push({
      subscription: sub,
      consumer,
      deliveryId: digest([consumer, sub, eventId]),
      cursor: { epoch: "ep1", seq: 1 },
      replyAvailable: false,
      event: {
        version: 1,
        type: "message.created",
        channel: GROUP_CHANNEL,
        key,
        eventId,
        messageId: "m_obs",
        sender: "alice",
        self: false,
        mentioned: true,
        text: "hello observer",
        parts: richParts,
      },
    });
    await worker.tick();
    await worker.drain();
    const obs = worker.observations("obs_group", "sess_obs");
    expect(obs).toHaveLength(1);
    expect(obs[0]?.parts).toEqual(richParts);
  } finally {
    db.close();
  }
});
