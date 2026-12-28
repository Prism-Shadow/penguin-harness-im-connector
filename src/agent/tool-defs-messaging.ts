/**
 * Messaging & Interaction Write World Agent Tools:
 * - world_send_message
 * - world_call_action
 * - world_ask_user
 * - world_relay_session
 * - world_stop_turn
 *
 * Strict DAG rule: MUST NOT import `./index.js`, `./tool-defs-write.js`,
 * `./tool-defs-read.js`, or `./tool-defs-control.js`.
 */
import path from "node:path";
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import type { WorldQuestionOption, WorldSessionTriggerOrigin } from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  failFatal,
  failUnresolvedScope,
  parseScopeFallback,
  READ_ONLY_WORLD_ACTIONS,
  resolveScopeTarget,
  resolveTriggerOrigin,
  withSilentProgressNudge,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

export interface MessagingWorldAgentTools {
  sendMessageTool: BuiltinTool;
  callActionTool: BuiltinTool;
  askUserTool: BuiltinTool;
  relaySessionTool: BuiltinTool;
  stopTurnTool: BuiltinTool;
}

function resolveActorLabel(trigger: WorldSessionTriggerOrigin, ctx: HostToolContext): string {
  return (
    trigger.senderLabel ||
    trigger.senderId ||
    (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent")
  );
}

type AskOptionValidation =
  | { ok: true; options: WorldQuestionOption[] }
  | { ok: false; code: string; reason: string };

function normalizeAskOptions(rawOptions: unknown): AskOptionValidation {
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
    return { ok: false, code: "invalid_options", reason: "参数 options 必须为包含 2 至 4 个选项的数组。" };
  }
  const normalized: WorldQuestionOption[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawOptions.length; i += 1) {
    const item = rawOptions[i];
    let id: string;
    let label: string | undefined;
    let description: string | undefined;
    if (typeof item === "string") {
      label = asNonEmptyString(item);
      id = `opt_${i + 1}`;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      label = asNonEmptyString(obj["label"]);
      id = asNonEmptyString(obj["id"]) ?? `opt_${i + 1}`;
      description = asNonEmptyString(obj["description"]);
    } else {
      return {
        ok: false,
        code: "invalid_option_item",
        reason: `第 ${i + 1} 个选项格式无效，必须为非空字符串或包含 label 的对象。`,
      };
    }
    if (!label) {
      return { ok: false, code: "invalid_option_label", reason: `第 ${i + 1} 个选项缺少非空文本（label）。` };
    }
    if (seenIds.has(id)) id = `${id}_${i + 1}`;
    seenIds.add(id);
    normalized.push({ id, label, ...(description ? { description } : {}) });
  }
  return { ok: true, options: normalized };
}

type AskParamsValidation =
  | {
      ok: true;
      scopeKey: string;
      question: string;
      options: WorldQuestionOption[];
      timeoutSec: number;
      allowedSenderIds?: string[];
    }
  | { ok: false; code: string; reason: string };

function validateAskUserArgs(args: Record<string, unknown>): AskParamsValidation {
  const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
  const question = asNonEmptyString(args["question"]);
  if (!scopeKey) return { ok: false, code: "missing_scope_key", reason: "缺少必填参数 scope_key。" };
  if (!question) return { ok: false, code: "missing_question", reason: "缺少必填参数 question。" };

  const optResult = normalizeAskOptions(args["options"]);
  if (!optResult.ok) return optResult;

  const rawTimeout = args["timeout_sec"] ?? args["timeoutSec"];
  let timeoutSec = 600;
  if (rawTimeout !== undefined) {
    if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 10) {
      return { ok: false, code: "invalid_timeout_sec", reason: "参数 timeout_sec 必须为不小于 10 的数字。" };
    }
    timeoutSec = Math.min(86400, Math.floor(rawTimeout));
  }

  const rawAllowed = args["allowed_sender_ids"] ?? args["allowedSenderIds"];
  let allowedSenderIds: string[] | undefined;
  if (rawAllowed !== undefined) {
    if (!Array.isArray(rawAllowed)) {
      return { ok: false, code: "invalid_allowed_sender_ids", reason: "参数 allowed_sender_ids 必须为字符串数组。" };
    }
    const cleaned = rawAllowed.map((s) => asNonEmptyString(s)).filter((s): s is string => Boolean(s));
    if (cleaned.length > 0) allowedSenderIds = cleaned;
  }

  return {
    ok: true,
    scopeKey,
    question,
    options: optResult.options,
    timeoutSec,
    ...(allowedSenderIds ? { allowedSenderIds } : {}),
  };
}

function inferAttachmentKind(filePath: string, rawKind?: string): "image" | "file" | "voice" {
  if (rawKind === "image" || rawKind === "voice" || rawKind === "file") return rawKind;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".webp" || ext === ".bmp") {
    return "image";
  }
  if (ext === ".mp3" || ext === ".ogg" || ext === ".wav" || ext === ".m4a" || ext === ".silk" || ext === ".opus") {
    return "voice";
  }
  return "file";
}

function parseSendAttachments(
  rawList: unknown,
  workspaceDir?: string,
): Array<{ kind: "image" | "file" | "voice"; filePath: string; fileName?: string; mimeType?: string }> {
  if (!Array.isArray(rawList)) return [];
  const out: Array<{ kind: "image" | "file" | "voice"; filePath: string; fileName?: string; mimeType?: string }> = [];
  for (const item of rawList.slice(0, 4)) {
    let rawPath = "";
    let rawKind: string | undefined;
    let fileName: string | undefined;
    let mimeType: string | undefined;
    if (typeof item === "string") {
      rawPath = item.trim();
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      rawPath = asNonEmptyString(rec["filePath"]) ?? asNonEmptyString(rec["path"]) ?? "";
      rawKind = asNonEmptyString(rec["kind"]);
      fileName = asNonEmptyString(rec["fileName"]) ?? asNonEmptyString(rec["name"]);
      mimeType = asNonEmptyString(rec["mimeType"]);
    }
    if (!rawPath) continue;
    const resolvedPath =
      !path.isAbsolute(rawPath) && workspaceDir ? path.resolve(workspaceDir, rawPath) : rawPath;
    out.push({
      kind: inferAttachmentKind(resolvedPath, rawKind),
      filePath: resolvedPath,
      ...(fileName ? { fileName } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return out;
}

/** Builds the `world_send_message` Active Push tool. */
export function buildSendMessageTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_send_message",
    definition: {
      name: "world_send_message",
      permission: "rw",
      description:
        "Active Push (decoupled from bindings): send text, native local image/file/voice `attachments: [{ filePath }]` (never embed local file paths in Markdown), or GitHub Issue/PR comments (`scopeKey=\"github/<botId>/repo/<owner>/<repo>/pr/<num>\"` or `.../issue/<num>`). Automatically replies in-place when targeting the active turn's scope without an explicit `replyToMessageId`. For public GitHub comments, always prefer this authorized GitHub App tool over local `gh` CLI; report HTTP 403 repo-access errors to the owner instead of falling back to `gh`.",
      parameters: {
        type: "object",
        required: [],
        properties: {
          text: { type: "string", description: "Message text to send (optional when attachments are provided)" },
          attachments: {
            type: "array",
            description: "Local image, file, or voice attachments to upload and send natively (max 4)",
            items: {
              type: "object",
              required: ["filePath"],
              properties: {
                filePath: { type: "string", description: "Absolute or workspace-relative path to the local file" },
                kind: { type: "string", enum: ["image", "file", "voice"], description: "Optional attachment type (auto-inferred from extension)" },
                fileName: { type: "string", description: "Optional display filename" },
                mimeType: { type: "string", description: "Optional MIME type" },
              },
              additionalProperties: false,
            },
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: { type: "string", description: "Target chat/group name (optional)" },
          markdown: {
            type: "boolean",
            description: "Whether to render Markdown when supported by the target platform (optional)",
          },
          replyToMessageId: {
            type: "string",
            description:
              "Optional target eventId/messageId to reply in-place (auto-filled with current inbound eventId when targeting the active turn's scope)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权指挥机器人主动向群聊或其他空间发送消息。需要获授权的可信主人或在电脑端操作。",
        });
      }

      const text = asNonEmptyString(args["text"]) ?? "";
      const attachments = parseSendAttachments(args["attachments"] ?? args["files"], ctx.workspaceDir);
      if (!text && attachments.length === 0) {
        return yield* failFatal(execCtx, "invalid_text", "参数 text 与 attachments 不能同时为空。");
      }

      const resolved = resolveScopeTarget(
        { scopeKey: asNonEmptyString(args["scopeKey"]), chatLabel: asNonEmptyString(args["chatLabel"]) },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const explicitReplyId = asNonEmptyString(args["replyToMessageId"]);
      const isSameTriggerScope = Boolean(trigger.scopeKey && trigger.scopeKey === resolved.target.scopeKey);
      const replyToMessageId =
        explicitReplyId ?? (trigger.eventId && isSameTriggerScope ? trigger.eventId : undefined);
      try {
        if (isSameTriggerScope) {
          controller.markTurnUserVisibleReply?.(ctx.sessionId, resolved.target.scopeKey, { replied: false });
        }
        const result = await controller.sendProactiveMessage({
          scopeKey: resolved.target.scopeKey,
          text,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        const transportFailed = result.receipt?.transportDelivered === false;
        if (result.ok && !transportFailed && isSameTriggerScope) {
          controller.markTurnUserVisibleReply?.(ctx.sessionId, resolved.target.scopeKey, { replied: true });
        }
        if (result.ok) {
          const compactReceipt = result.receipt
            ? {
                id: result.receipt.id,
                deliveredAt: result.receipt.deliveredAt,
                ...(result.receipt.remoteMessageId ? { remoteMessageId: result.receipt.remoteMessageId } : {}),
                ...(result.receipt.transportDelivered !== undefined
                  ? { transportDelivered: result.receipt.transportDelivered }
                  : {}),
                ...(result.receipt.transportError ? { transportError: result.receipt.transportError } : {}),
              }
            : undefined;
          const compactDelivery = result.delivery
            ? { id: result.delivery.id, state: result.delivery.state }
            : undefined;
          return yield* emitJsonResult(execCtx, {
            ok: true,
            scopeKey: resolved.target.scopeKey,
            chatLabel: resolved.target.chatLabel,
            ...(replyToMessageId ? { replyToMessageId } : {}),
            ...(attachments.length > 0 ? { attachmentCount: attachments.length } : {}),
            ...(transportFailed ? { reason: result.reason } : {}),
            ...(!transportFailed && isSameTriggerScope
              ? {
                  hint: "已直达当前空间；若最终答复已完整发出，请直接回复 NO_REPLY 避免重复发两遍。",
                }
              : {}),
            ...(compactReceipt ? { receipt: compactReceipt } : {}),
            ...(compactDelivery ? { delivery: compactDelivery } : {}),
          });
        }
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(result.code ? { code: result.code } : {}),
          reason: result.reason,
          ...(result.receipt?.transportError ? { transportError: result.receipt.transportError } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}

function extractGitHubSlugFromArgs(
  actionArgs: Record<string, unknown> | undefined,
): { owner: string; repo: string; number?: number } | undefined {
  if (!actionArgs) return undefined;
  const rawRepo = asNonEmptyString(actionArgs["repo"]) ?? asNonEmptyString(actionArgs["repository"]);
  const rawOwner = asNonEmptyString(actionArgs["owner"]);
  let owner = "";
  let repo = "";
  if (rawRepo) {
    const cleaned = rawRepo
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length >= 2) {
      owner = parts[0]!;
      repo = parts[1]!;
    } else if (rawOwner && parts.length === 1) {
      owner = rawOwner;
      repo = parts[0]!;
    }
  }
  if (!owner || !repo) return undefined;
  const rawNum = actionArgs["number"] ?? actionArgs["prNumber"] ?? actionArgs["issueNumber"];
  const num = typeof rawNum === "number" ? rawNum : typeof rawNum === "string" ? Number(rawNum) : NaN;
  return {
    owner,
    repo,
    ...(Number.isInteger(num) && num > 0 ? { number: num } : {}),
  };
}

function resolveImplicitGitHubActionScope(
  action: string,
  explicitScopeKey: string | undefined,
  actionArgs: Record<string, unknown> | undefined,
  worldState: WorldAgentToolsDeps["worldState"],
): { scopeKey: string; chatLabel: string } | undefined {
  if (!action.startsWith("github.")) return undefined;
  if (explicitScopeKey?.startsWith("github/")) return undefined;
  const parsed = extractGitHubSlugFromArgs(actionArgs);
  if (!parsed) return undefined;
  const ghAccount = worldState
    .listAccounts()
    .find((acc) => acc.platform === "github" && acc.enabled);
  const botId = ghAccount?.botId ?? "public";
  const base = `github/${botId}/repo/${parsed.owner}/${parsed.repo}`;
  const scopeKey = parsed.number
    ? `${base}/${action.startsWith("github.pr.") ? "pr" : "issue"}/${parsed.number}`
    : base;
  return { scopeKey, chatLabel: `${parsed.owner}/${parsed.repo}` };
}

/** Builds the `world_call_action` manifest-declared platform action tool. */
export function buildCallActionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_call_action",
    definition: {
      name: "world_call_action",
      permission: "rw",
      description:
        "Invoke a manifest-declared platform action (e.g. `github.repo.overview`, `github.pr.list`, `github.issue.list`, `github.issue.info`, `github.pr.files`, `github.pr.checks`, `github.pr.review`, `github.issue.create`, `github.label.add`, `qq.group.state`, `reaction.add`, `feishu.card.update`, `telegram.topic.create`) without requiring a passive binding. For GitHub actions from any IM chat, pass `args: { repo: 'owner/repo' }` (plus optional `number` for PR/issue actions) to auto-route without knowing `scopeKey`. Always prefer this tool over local `gh` CLI for GitHub repo/PR/issue reads and public writes (compact budget-capped responses, authorized GitHub App identity); report HTTP 403 repo-access errors clearly instead of falling back to `gh`.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          scopeKey: {
            type: "string",
            description:
              "Target scopeKey (optional; auto-resolves from current session or from args.repo for github.* actions)",
          },
          chatLabel: { type: "string", description: "Target chat/group name to match (optional)" },
          action: {
            type: "string",
            description:
              "Manifest-declared action name (e.g. github.repo.overview, github.pr.list, github.issue.list, github.issue.info, qq.group.state, reaction.add, feishu.card.update, telegram.topic.create)",
          },
          args: {
            type: "object",
            description:
              "Optional action-specific arguments object (e.g. { repo: 'owner/repo', state: 'open', limit: 15 })",
          },
          eventId: {
            type: "string",
            description:
              "Optional source message/event id for message-scoped actions like reaction.add",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (!action) return yield* failFatal(execCtx, "invalid_action", "参数 action 必须为非空字符串。");

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member" && !READ_ONLY_WORLD_ACTIONS.has(action)) {
        const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason: isGitHubAction
            ? `权限不足：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action}）。仅允许调用安全只读动作（github.repo.overview、github.pr.list、github.issue.list、github.issue.info、github.pr.files、github.pr.checks）。`
            : `权限不足：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action}）。仅获授权的可信主人或电脑端可调用。`,
        });
      }

      if (action === "github.pr.merge") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          requiresApproval: true,
          code: "approval_required",
          reason:
            '安全保护：合并 GitHub PR（github.pr.merge）属于高危不可逆操作，禁止通过 world_call_action 直接执行。请改用 world_request_action（action: "github_pr_merge"）提交本机审批，由主人确认后再执行合并。',
        });
      }

      const rawActionArgs = args["args"];
      const actionArgs =
        rawActionArgs !== null && typeof rawActionArgs === "object" && !Array.isArray(rawActionArgs)
          ? (rawActionArgs as Record<string, unknown>)
          : undefined;
      const explicitScopeKey = asNonEmptyString(args["scopeKey"]);
      const implicitGitHub = resolveImplicitGitHubActionScope(
        action,
        explicitScopeKey,
        actionArgs,
        worldState,
      );
      const resolved = implicitGitHub
        ? { ok: true as const, target: implicitGitHub }
        : resolveScopeTarget(
            { scopeKey: explicitScopeKey, chatLabel: asNonEmptyString(args["chatLabel"]) },
            worldState,
            ctx.sessionId,
          );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      const eventId = asNonEmptyString(args["eventId"]);

      try {
        const res = await controller.callScopeAction({
          scopeKey: resolved.target.scopeKey,
          action,
          ...(actionArgs ? { args: actionArgs } : {}),
          ...(eventId ? { eventId } : {}),
        });
        return yield* emitJsonResult(
          execCtx,
          withSilentProgressNudge(controller, ctx.sessionId, {
            ok: res.ok,
            status: res.status,
            action: res.action,
            scopeKey: res.scopeKey,
            chatLabel: resolved.target.chatLabel,
            ...(res.viaTransport !== undefined ? { viaTransport: res.viaTransport } : {}),
            ...(res.result ? { result: res.result } : {}),
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            reason: res.reason,
            ...(res.unlockHint ? { unlockHint: res.unlockHint } : {}),
          }),
        );
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "unsupported",
          action,
          scopeKey: resolved.target.scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}

/** Builds the `world_ask_user` interactive 2-4 choice card tool. */
export function buildAskUserTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { controller } = deps;
  return {
    name: "world_ask_user",
    definition: {
      name: "world_ask_user",
      permission: "rw",
      description:
        "Send a 2–4 option interactive choice card to a World chat scope (native buttons on Telegram/Discord/Feishu, numbered text fallback on QQ/WeChat/GitHub, with idempotent dedupe). Untrusted members may only ask within their own source scopeKey (cross-group asking is blocked).",
      parameters: {
        type: "object",
        required: ["scope_key", "question", "options"],
        properties: {
          scope_key: { type: "string", description: "Target World scopeKey" },
          question: {
            type: "string",
            description: "Question prompt displayed on the card",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  required: ["label"],
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  additionalProperties: false,
                },
              ],
            },
            description: "2–4 selectable choices (strings or { id?, label, description? })",
          },
          timeout_sec: {
            type: "integer",
            minimum: 10,
            maximum: 86400,
            description: "Optional expiry timeout in seconds (default 600)",
          },
          allowed_sender_ids: {
            type: "array",
            items: { type: "string" },
            description: "Optional allowlist of sender IDs permitted to answer this card",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const parsed = validateAskUserArgs(args);
      if (!parsed.ok) return yield* failFatal(execCtx, parsed.code, parsed.reason);

      const { scopeKey, question, options, timeoutSec, allowedSenderIds } = parsed;
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member" && (!trigger.scopeKey || trigger.scopeKey !== scopeKey)) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_cross_scope_denied",
          triggerTier: trigger.tier,
          scopeKey,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，仅允许在当前来源聊天空间内发起互动提问卡，严禁跨群或向其他空间发送提问卡。",
        });
      }

      if (!controller.askUser) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "world_ask_user_unavailable",
          scopeKey,
          reason: "当前运行时未挂载互动提问卡能力（askUser）。",
        });
      }

      try {
        const res = await controller.askUser({
          scopeKey,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          question,
          options,
          ...(allowedSenderIds ? { allowedSenderIds } : {}),
          timeoutSec,
        });
        const messageId = res.delivery.messageId ?? res.question.messageId;
        const summary = res.delivery.delivered
          ? `已向 ${scopeKey} 发送互动提问卡（${res.delivery.renderMode === "buttons" ? "原生按钮" : "编号文本"}，ID：${res.question.id}），等待用户作答。`
          : `已创建互动提问卡（ID：${res.question.id}），但未能自动送达目标空间${res.delivery.reason ? `：${res.delivery.reason}` : ""}。`;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          questionId: res.question.id,
          status: res.question.status,
          renderMode: res.delivery.renderMode,
          delivered: res.delivery.delivered,
          ...(messageId ? { messageId } : {}),
          expiresAt: res.question.expiresAt,
          summary,
          ...(res.delivery.reason ? { reason: res.delivery.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}

/** Builds the `world_relay_session` cross-scope session migration tool. */
export function buildRelaySessionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { controller } = deps;
  return {
    name: "world_relay_session",
    definition: {
      name: "world_relay_session",
      permission: "rw",
      description:
        "Relay/migrate a bound Session seamlessly from one scope (e.g. owner DM) to another scope (e.g. a team group), unbinding the source and notifying both sides. Pass `force: true` to override an existing target binding. Strictly restricted to `local_desktop` and `trusted_controller`.",
      parameters: {
        type: "object",
        required: ["from_scope_key", "to_scope_key"],
        properties: {
          from_scope_key: {
            type: "string",
            description: "Source scopeKey to migrate the session from",
          },
          to_scope_key: {
            type: "string",
            description: "Destination scopeKey to migrate the session to",
          },
          force: {
            type: "boolean",
            description: "Optional: replace an existing binding on to_scope_key if present (default false)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，严禁执行会话接力迁移（world_relay_session）。该操作会跨空间切换会话绑定，仅允许本机电脑端或获授权的可信主人执行。",
        });
      }

      const fromScopeKey =
        asNonEmptyString(args["from_scope_key"]) ?? asNonEmptyString(args["fromScopeKey"]);
      const toScopeKey =
        asNonEmptyString(args["to_scope_key"]) ?? asNonEmptyString(args["toScopeKey"]);
      if (!fromScopeKey || !toScopeKey) {
        return yield* failFatal(
          execCtx,
          "missing_scope_key",
          "缺少必填参数 from_scope_key 或 to_scope_key。",
        );
      }
      if (fromScopeKey === toScopeKey) {
        return yield* failFatal(
          execCtx,
          "same_scope_key",
          "来源空间（from_scope_key）与目标空间（to_scope_key）相同，无需执行会话接力。",
        );
      }

      const force = typeof args["force"] === "boolean" ? args["force"] : undefined;
      const actor = resolveActorLabel(trigger, ctx);
      if (!controller.relaySession) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: "world_relay_session_unavailable",
          reason: "当前运行时未挂载会话接力能力（relaySession）。",
        });
      }

      try {
        const res = await controller.relaySession({
          fromScopeKey,
          toScopeKey,
          ...(force !== undefined ? { force } : {}),
          actor,
        });
        return yield* emitJsonResult(execCtx, { ...res });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}

/** Builds the `world_stop_turn` active turn abort tool. */
export function buildStopTurnTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { controller } = deps;
  return {
    name: "world_stop_turn",
    definition: {
      name: "world_stop_turn",
      permission: "rw",
      description:
        "Abort the active AI turn for a scope (clearing queued follow-ups while preserving session context, equivalent to `/stop`). Allowed anywhere for `local_desktop` and `trusted_controller`; `untrusted_member` is blocked from stopping group chats or other scopes (allowed only for their own private DM scope).",
      parameters: {
        type: "object",
        required: ["scope_key"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target scopeKey whose active turn should be aborted",
          },
          session_id: {
            type: "string",
            description: "Optional explicit sessionId to abort",
          },
          reason: { type: "string", description: "Optional human-readable abort reason" },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) return yield* failFatal(execCtx, "missing_scope_key", "缺少必填参数 scope_key。");

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        const isSameScope = Boolean(trigger.scopeKey && trigger.scopeKey === scopeKey);
        const isDmScope =
          trigger.chatKind === "private" ||
          (trigger.chatKind === undefined && parseScopeFallback(scopeKey).chatKind === "private");
        if (!isSameScope || !isDmScope) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason: !isSameScope
              ? "权限不足：当前消息来自未授权的普通成员，严禁中止其他聊天空间正在执行的任务。仅本机电脑端或获授权的可信主人可跨空间中止任务。"
              : "权限不足：群聊中未授权的普通群成员无权中止正在执行的任务（仅可信主人、本机电脑端或本人私聊可中止当前轮次）。",
          });
        }
      }

      const sessionId = asNonEmptyString(args["session_id"]) ?? asNonEmptyString(args["sessionId"]);
      const reason = asNonEmptyString(args["reason"]);
      const actor = resolveActorLabel(trigger, ctx);
      if (!controller.abortScopeTurn) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: "world_stop_turn_unavailable",
          reason: "当前运行时未挂载中止轮次能力（abortScopeTurn）。",
        });
      }

      try {
        const res = await controller.abortScopeTurn(scopeKey, {
          ...(sessionId ? { sessionId } : {}),
          actor,
          ...(reason ? { reason } : {}),
        });
        return yield* emitJsonResult(execCtx, { ...res });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}

/** Composes all 5 messaging & interaction World Agent tools. */
export function createMessagingWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): MessagingWorldAgentTools {
  return {
    sendMessageTool: buildSendMessageTool(deps, ctx),
    callActionTool: buildCallActionTool(deps, ctx),
    askUserTool: buildAskUserTool(deps, ctx),
    relaySessionTool: buildRelaySessionTool(deps, ctx),
    stopTurnTool: buildStopTurnTool(deps, ctx),
  };
}
