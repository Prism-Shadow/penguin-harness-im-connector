/**
 * World Live Runtime Status, Ingest, Explain, Delivery, Outbox, Activity & Action/Send HTTP routes:
 * - `GET /runtime/status`, `POST /runtime/ingest`, `POST /runtime/explain`
 * - `GET /runtime/deliveries`, `GET /runtime/outbox`, `GET /runtime/activity`
 * - `POST /runtime/action`, `POST /runtime/send`
 *
 * Strict DAG: imports ONLY `./shared.js` and lower layers.
 */
import fs from "node:fs";
import type { Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import { evaluateExplain } from "../../capabilities/index.js";
import type { WorldProactiveSendAttachment } from "../../engine/index.js";
import type {
  WorldDeliveryState,
  WorldExplainRequest,
  WorldMessagePart,
  WorldRuntimeStatus,
} from "../../shared/vocabulary.js";
import {
  badRequest,
  isWorldDeliveryState,
  isWorldExplainPreset,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
  type WorldRouteDeps,
} from "./shared.js";

function parseSendAttachments(body: Record<string, unknown>): WorldProactiveSendAttachment[] {
  const attachments: WorldProactiveSendAttachment[] = [];
  const pushAttachment = (
    kind: "image" | "file" | "voice",
    rawPath: unknown,
    fileName?: string,
    mimeType?: string,
  ) => {
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      throw badRequest("附件路径 filePath 必须为非空字符串。");
    }
    const filePath = rawPath.trim();
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw badRequest(`本地附件不存在或不是有效文件：${filePath}`);
    }
    attachments.push({
      kind,
      filePath,
      ...(fileName?.trim() ? { fileName: fileName.trim() } : {}),
      ...(mimeType?.trim() ? { mimeType: mimeType.trim() } : {}),
    });
  };

  const rawImages = (body as { images?: unknown }).images;
  if (rawImages !== undefined) {
    if (!Array.isArray(rawImages)) throw badRequest("images 必须为文件路径数组。");
    for (const p of rawImages) pushAttachment("image", p);
  }
  const rawFiles = (body as { files?: unknown }).files;
  if (rawFiles !== undefined) {
    if (!Array.isArray(rawFiles)) throw badRequest("files 必须为文件路径数组。");
    for (const p of rawFiles) pushAttachment("file", p);
  }
  const rawAttachments = (body as { attachments?: unknown }).attachments;
  if (rawAttachments !== undefined) {
    if (!Array.isArray(rawAttachments)) throw badRequest("attachments 必须为附件对象数组。");
    for (const item of rawAttachments) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw badRequest("attachments 中每一项必须为对象。");
      }
      const rec = item as Record<string, unknown>;
      const kind: "image" | "file" | "voice" =
        rec.kind === "image" || rec.kind === "voice" ? rec.kind : "file";
      pushAttachment(
        kind,
        rec.filePath,
        typeof rec.fileName === "string" ? rec.fileName : undefined,
        typeof rec.mimeType === "string" ? rec.mimeType : undefined,
      );
    }
  }
  return attachments;
}

function parseExplainRequest(body: Record<string, unknown>): WorldExplainRequest {
  const rawPreset = (body as { preset?: unknown }).preset;
  if (rawPreset !== undefined && !isWorldExplainPreset(rawPreset)) {
    throw badRequest(
      "preset 必须为 plain_group、mention_group、rich_parts、channel_button、topic_button 或 board_event 之一。",
    );
  }
  const rawPlatform = (body as { platform?: unknown }).platform;
  if (rawPlatform !== undefined && rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
    throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat、github 或 board 之一。");
  }
  const rawEventType = (body as { eventType?: unknown }).eventType;
  if (
    rawEventType !== undefined &&
    rawEventType !== "message.created" &&
    rawEventType !== "interaction.created"
  ) {
    throw badRequest("eventType 必须为 message.created 或 interaction.created。");
  }
  const rawParts = (body as { parts?: unknown }).parts;
  const parts = Array.isArray(rawParts)
    ? (rawParts.filter((p) => p !== null && typeof p === "object" && !Array.isArray(p)) as WorldMessagePart[])
    : undefined;
  const versionRaw = (body as { eventVersion?: unknown }).eventVersion;
  const eventVersion =
    typeof versionRaw === "number" && Number.isFinite(versionRaw) ? Math.floor(versionRaw) : undefined;
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 200 })?.trim();
  const chatKind = optionalString(body, "chatKind", { maxLen: 40 })?.trim();
  const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
  const text = optionalString(body, "text", { maxLen: 2_000 });
  const mentioned = optionalBoolean(body, "mentioned");
  const interactionId = optionalString(body, "interactionId", { maxLen: 160 })?.trim();
  const action = optionalString(body, "action", { maxLen: 120 })?.trim();
  const senderId = optionalString(body, "senderId", { maxLen: 160 })?.trim();
  const consumer = optionalString(body, "consumer", { maxLen: 80 })?.trim();

  return {
    ...(rawPreset ? { preset: rawPreset } : {}),
    ...(scopeKey ? { scopeKey } : {}),
    ...(rawPlatform ? { platform: rawPlatform } : {}),
    ...(chatKind ? { chatKind } : {}),
    ...(topicLabel ? { topicLabel } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(mentioned !== undefined ? { mentioned } : {}),
    ...(rawEventType ? { eventType: rawEventType } : {}),
    ...(eventVersion !== undefined ? { eventVersion } : {}),
    ...(parts ? { parts } : {}),
    ...(interactionId ? { interactionId } : {}),
    ...(action ? { action } : {}),
    ...(senderId ? { senderId } : {}),
    ...(consumer ? { consumer } : {}),
  };
}

function registerRuntimeStatusAndIngest(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/runtime/status", (c) => {
    if (deps.controller) return c.json(deps.controller.status());
    const fallback: WorldRuntimeStatus = {
      online: false,
      startedAt: null,
      uptimeMs: 0,
      worldProtocolMajor: null,
      worldFeatures: [],
      activeReceivers: [],
      bindingCount: deps.worldState.listBindings().length,
      accountCount: deps.worldState.listAccounts().length,
      inboundCount: 0,
      outboundCount: 0,
      lastEventAt: null,
      queuedDispatchCount: 0,
      activeWorkerCount: deps.worldState.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: deps.worldState.getGlobalSettings().maxConcurrentWorkers,
    };
    return c.json(fallback);
  });

  app.post("/runtime/ingest", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const rawFrame = (body as { frame?: unknown }).frame;
    if (rawFrame === null || typeof rawFrame !== "object" || Array.isArray(rawFrame)) {
      throw badRequest("frame 必须为平台原始协议帧对象。");
    }
    const botId = optionalString(body, "botId", { maxLen: 200 })?.trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 200 })?.trim();
    const waitRaw = (body as { waitForReplyMs?: unknown }).waitForReplyMs;
    const waitForReplyMs = typeof waitRaw === "number" && Number.isFinite(waitRaw) ? waitRaw : undefined;
    const authorizedReopen = optionalBoolean(body, "authorizedReopen") ?? false;
    const interactionId = optionalString(body, "interactionId", { maxLen: 200 })?.trim();
    const replyTtlRaw = (body as { replyTtlMs?: unknown }).replyTtlMs;
    const replyTtlMs =
      typeof replyTtlRaw === "number" && Number.isFinite(replyTtlRaw) ? replyTtlRaw : undefined;
    const driftRaw = (body as { simulateTargetDrift?: unknown }).simulateTargetDrift;
    const simulateTargetDrift = driftRaw === "account" || driftRaw === "scope" ? driftRaw : undefined;
    const simulateUncertainError = optionalBoolean(body, "simulateUncertainError") ?? false;
    const delayRaw = (body as { simulateDelayMs?: unknown }).simulateDelayMs;
    const simulateDelayMs =
      typeof delayRaw === "number" && Number.isFinite(delayRaw) ? delayRaw : undefined;

    const result = await deps.controller.ingestFrame({
      platform: rawPlatform,
      ...(botId ? { botId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      frame: rawFrame as Record<string, unknown>,
      ...(waitForReplyMs !== undefined ? { waitForReplyMs } : {}),
      ...(authorizedReopen ? { authorizedReopen: true } : {}),
      ...(interactionId ? { interactionId } : {}),
      ...(replyTtlMs !== undefined ? { replyTtlMs } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
      ...(simulateUncertainError ? { simulateUncertainError: true } : {}),
      ...(simulateDelayMs !== undefined ? { simulateDelayMs } : {}),
    });
    return c.json(result);
  });

  app.post("/runtime/explain", async (c) => {
    const explainInput = parseExplainRequest(await readJson(c));
    const result = deps.controller
      ? deps.controller.explainEvent(explainInput)
      : evaluateExplain(explainInput, {
          bindings: deps.worldState.listBindings(),
          accounts: deps.worldState.listAccounts(),
          isHistoryRetained: (key) => deps.messagingHistory.getPolicy(key).retain,
          filters: deps.worldState.listHookFilters(),
        });
    return c.json(result);
  });
}

function registerRuntimeInspectAndAction(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/runtime/deliveries", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const bindingName = c.req.query("bindingName")?.trim();
    const rawState = c.req.query("state")?.trim();
    if (rawState !== undefined && rawState !== "" && !isWorldDeliveryState(rawState)) {
      throw badRequest(
        "state 必须为 waiting、running_deferred、delivered、reply_expired、blocked_target_changed 或 uncertain。",
      );
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) throw badRequest("limit 必须为正整数。");

    const deliveries =
      deps.controller?.getDeliveries({
        ...(scopeKey ? { scopeKey } : {}),
        ...(bindingName ? { bindingName } : {}),
        ...(rawState && isWorldDeliveryState(rawState) ? { state: rawState } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    const summary: Record<WorldDeliveryState, number> = {
      waiting: 0,
      running_deferred: 0,
      delivered: 0,
      reply_expired: 0,
      blocked_target_changed: 0,
      uncertain: 0,
    };
    for (const d of deliveries) summary[d.state] += 1;
    return c.json({ deliveries, count: deliveries.length, summary });
  });

  app.get("/runtime/outbox", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const rawPlatform = c.req.query("platform")?.trim();
    if (rawPlatform !== undefined && rawPlatform !== "" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const sessionId = c.req.query("sessionId")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) throw badRequest("limit 必须为正整数。");

    const receipts =
      deps.controller?.getOutbox({
        ...(scopeKey ? { scopeKey } : {}),
        ...(rawPlatform && isWorldPlatform(rawPlatform) ? { platform: rawPlatform } : {}),
        ...(sessionId ? { sessionId } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    return c.json({ receipts, count: receipts.length });
  });

  app.get("/runtime/activity", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 50;
    if (!Number.isFinite(limit) || limit < 1) throw badRequest("limit 必须为正整数。");

    const activities =
      deps.controller?.getRecentActivity({
        ...(scopeKey ? { scopeKey } : {}),
        limit: Math.min(100, Math.floor(limit)),
      }) ?? [];
    return c.json({ activities, count: activities.length });
  });

  app.post("/runtime/action", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const action = requireString(body, "action", { minLen: 1, maxLen: 120 }).trim();
    const rawArgs = (body as { args?: unknown }).args;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
      throw badRequest("args 必须为 JSON 对象。");
    }
    const eventId = optionalString(body, "eventId", { maxLen: 200 })?.trim();
    const result = await deps.controller.callScopeAction({
      scopeKey,
      action,
      ...(rawArgs ? { args: rawArgs as Record<string, unknown> } : {}),
      ...(eventId ? { eventId } : {}),
    });
    return c.json(result, 200);
  });

  app.post("/runtime/send", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const rawText = optionalString(body, "text", { maxLen: 16_000 }) ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const replyToMessageId = optionalString(body, "replyToMessageId", { maxLen: 200 })?.trim();
    const markdown = optionalBoolean(body, "markdown");
    const allowUnbound = optionalBoolean(body, "allowUnbound");
    const driftRaw = optionalString(body, "simulateTargetDrift", { maxLen: 32 });
    const simulateTargetDrift = driftRaw === "account" || driftRaw === "scope" ? driftRaw : undefined;
    const attachments = parseSendAttachments(body);
    if (rawText.trim() === "" && attachments.length === 0) {
      throw badRequest("text 与附件（images/files/attachments）不能同时为空。");
    }

    const result = await deps.controller.sendProactiveMessage({
      scopeKey,
      text: rawText,
      ...(sessionId ? { sessionId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(allowUnbound !== undefined ? { allowUnbound } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
    });
    return c.json(result, 200);
  });
}

/** Registers core runtime status, ingest, explain, outbox, activity, action, and send endpoints. */
export function registerRuntimeActionRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  registerRuntimeStatusAndIngest(app, deps);
  registerRuntimeInspectAndAction(app, deps);
}
