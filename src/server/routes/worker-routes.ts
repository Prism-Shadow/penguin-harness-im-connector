/**
 * World Router-Worker Handover, Active Sessions, Stop/Relay & Interactive Ask/Questions HTTP routes:
 * - `POST /runtime/handover`, `GET /runtime/workers`, `GET /runtime/workers/:sessionId`, `GET /runtime/sessions`
 * - `POST /runtime/stop`, `POST /runtime/relay`
 * - `POST /runtime/ask`, `GET /runtime/questions`, `POST /runtime/questions/:id/answer`
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallbacks.js`, and lower layers.
 */
import type { Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import type { WorldQuestionOption, WorldQuestionStatus } from "../../shared/vocabulary.js";
import { fallbackListActiveSessions, fallbackResolveQuestion } from "./fallbacks.js";
import {
  badRequest,
  isWorldBackMode,
  isWorldOnMode,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  type WorldRouteDeps,
} from "./shared.js";

function parseAskOptions(rawOptions: unknown): WorldQuestionOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
    throw badRequest("options 必须为包含 2 至 4 个选项的数组。");
  }
  return rawOptions.map((item, idx) => {
    if (typeof item === "string") {
      return { id: `opt${idx + 1}`, label: item.trim() };
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw badRequest(`第 ${idx + 1} 个选项格式无效。`);
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `opt${idx + 1}`;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const description =
      typeof rec.description === "string" && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    return { id, label, ...(description ? { description } : {}) };
  });
}

function registerHandoverWorkerEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/runtime/handover", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawAction = optionalString(body, "action", { maxLen: 24 })?.trim();
    if (rawAction !== undefined && rawAction !== "handover" && rawAction !== "release") {
      throw badRequest('action 必须为 "handover" 或 "release"。');
    }
    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) throw badRequest("on 必须为 off、mention 或 all。");
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const title = optionalString(body, "title", { maxLen: 200 })?.trim();
    const chatLabel = optionalString(body, "chatLabel", { maxLen: 120 })?.trim();
    const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
    const retainHistory = optionalBoolean(body, "retainHistory");
    const prompt = optionalString(body, "prompt", { maxLen: 20_000 })?.trim();
    const repoPath = optionalString(body, "repoPath", { maxLen: 1_000 })?.trim();
    const branch = optionalString(body, "branch", { maxLen: 160 })?.trim();
    const notifyScopeKey = optionalString(body, "notifyScopeKey", { maxLen: 240 })?.trim();
    const parentSessionId = optionalString(body, "parentSessionId", { maxLen: 200 })?.trim();
    const cleanupWorktree = optionalBoolean(body, "cleanupWorktree");
    const forceNew = optionalBoolean(body, "forceNew");

    try {
      const result = await deps.controller.handoverScope({
        scopeKey,
        ...(rawAction ? { action: rawAction } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(title ? { title } : {}),
        ...(chatLabel ? { chatLabel } : {}),
        ...(topicLabel ? { topicLabel } : {}),
        ...(onRaw !== undefined ? { on: onRaw } : {}),
        ...(backRaw !== undefined ? { back: backRaw } : {}),
        ...(retainHistory !== undefined ? { retainHistory } : {}),
        ...(prompt ? { prompt } : {}),
        ...(repoPath ? { repoPath } : {}),
        ...(branch ? { branch } : {}),
        ...(notifyScopeKey ? { notifyScopeKey } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
        ...(forceNew !== undefined ? { forceNew } : {}),
      });
      const status = result.ok === false && result.code === "worker_concurrency_limit" ? 429 : 200;
      return c.json(result, status);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/workers", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    const filter = { ...(scopeKey ? { scopeKey } : {}), ...(status ? { status } : {}) };
    const workers = deps.controller
      ? deps.controller.listWorkerRuns(filter)
      : deps.worldState.listWorkerRuns(filter);
    return c.json({ workers });
  });

  app.get("/runtime/workers/:sessionId", (c) => {
    const sessionId = safeDecodeParam(c.req.param("sessionId")).trim();
    if (!sessionId) throw badRequest("sessionId 不能为空。");
    const worker = deps.controller
      ? deps.controller.getWorkerRun(sessionId)
      : deps.worldState.findWorkerRun(sessionId);
    if (!worker) {
      throw new HttpError(404, "world_worker_not_found", "未找到对应的 Worker 运行记录。");
    }
    return c.json({ worker });
  });

  app.get("/runtime/sessions", (c) => {
    const accountName = c.req.query("accountName")?.trim() || undefined;
    if (deps.controller) {
      return c.json(
        deps.controller.listActiveSessionsSummary({ ...(accountName ? { accountName } : {}) }),
      );
    }
    return c.json(fallbackListActiveSessions(deps.worldState, accountName));
  });
}

function registerSessionControlEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/runtime/stop", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法中止会话任务。");
    }
    const body = await readJson(c);
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 400 })?.trim() ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    if (!scopeKey && !sessionId) throw badRequest("scopeKey 与 sessionId 至少需提供一项。");
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    const reason = optionalString(body, "reason", { maxLen: 300 })?.trim();
    try {
      return c.json(
        await deps.controller.abortScopeTurn(scopeKey, {
          ...(sessionId ? { sessionId } : {}),
          ...(actor ? { actor } : {}),
          ...(reason ? { reason } : {}),
        }),
      );
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.post("/runtime/relay", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法执行会话接力迁移。");
    }
    const body = await readJson(c);
    const fromScopeKey = requireString(body, "fromScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const toScopeKey = requireString(body, "toScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const force = optionalBoolean(body, "force") ?? false;
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    try {
      return c.json(
        await deps.controller.relaySession({
          fromScopeKey,
          toScopeKey,
          force,
          ...(actor ? { actor } : {}),
        }),
      );
    } catch (err) {
      rethrowControllerError(err);
    }
  });
}

function registerQuestionEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/runtime/ask", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法发送交互式提问。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 400 }).trim();
    const question = requireString(body, "question", { minLen: 1, maxLen: 2000 }).trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const options = parseAskOptions((body as { options?: unknown }).options);
    const rawAllowed = (body as { allowedSenderIds?: unknown }).allowedSenderIds;
    const allowedSenderIds = Array.isArray(rawAllowed)
      ? rawAllowed.map((v) => String(v ?? "").trim()).filter(Boolean)
      : undefined;
    const rawTimeout = (body as { timeoutSec?: unknown }).timeoutSec;
    const timeoutSec =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
    try {
      const result = await deps.controller.askUser({
        scopeKey,
        ...(sessionId ? { sessionId } : {}),
        question,
        options,
        ...(allowedSenderIds && allowedSenderIds.length > 0 ? { allowedSenderIds } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      });
      return c.json(result, 201);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/questions", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const rawStatus = c.req.query("status")?.trim();
    let status: WorldQuestionStatus | undefined;
    if (rawStatus) {
      if (
        rawStatus !== "pending" &&
        rawStatus !== "answered" &&
        rawStatus !== "expired" &&
        rawStatus !== "cancelled"
      ) {
        throw badRequest('status 必须为 "pending"、"answered"、"expired" 或 "cancelled"。');
      }
      status = rawStatus;
    }
    const filter = { ...(scopeKey ? { scopeKey } : {}), ...(status ? { status } : {}) };
    const questions = deps.controller
      ? deps.controller.listQuestions(filter)
      : deps.worldState.listQuestions(filter);
    return c.json({ questions });
  });

  app.post("/runtime/questions/:id/answer", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    if (!id) throw badRequest("questionId 不能为空。");
    const body = await readJson(c);
    const optionId = optionalString(body, "optionId", { maxLen: 100 })?.trim();
    const text = optionalString(body, "text", { maxLen: 500 })?.trim();
    const answeredBy = optionalString(body, "answeredBy", { maxLen: 120 })?.trim() || "local_desktop";
    const senderId = optionalString(body, "senderId", { maxLen: 160 })?.trim();
    const interactionId = optionalString(body, "interactionId", { maxLen: 160 })?.trim();
    if (!optionId && !text) throw badRequest("optionId 与 text 至少需提供一项。");

    if (deps.controller) {
      const result = await deps.controller.answerQuestion(id, {
        ...(optionId ? { optionId } : {}),
        ...(text ? { text } : {}),
        answeredBy,
        ...(senderId ? { senderId } : {}),
        ...(interactionId ? { interactionId } : {}),
      });
      if (result.status === "not_found") {
        throw new HttpError(404, "question_not_found", result.reason ?? result.summary);
      }
      if (result.status === "unauthorized") {
        throw new HttpError(403, "question_unauthorized", result.reason ?? result.summary);
      }
      if (result.status === "expired" || result.status === "cancelled") {
        throw new HttpError(409, `question_${result.status}`, result.reason ?? result.summary);
      }
      if (result.status === "invalid_option") throw badRequest(result.reason ?? result.summary);
      return c.json(result);
    }

    return c.json(
      fallbackResolveQuestion(deps.worldState, id, {
        ...(optionId ? { optionId } : {}),
        ...(text ? { text } : {}),
        answeredBy,
      }),
    );
  });
}

/** Registers worker, session-control, and interactive question endpoints. */
export function registerWorkerRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  registerHandoverWorkerEndpoints(app, deps);
  registerSessionControlEndpoints(app, deps);
  registerQuestionEndpoints(app, deps);
}
