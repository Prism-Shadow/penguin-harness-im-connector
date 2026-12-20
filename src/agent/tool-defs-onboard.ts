/**
 * Day 0 Onboarding & First-Owner Claim World Agent Tools:
 * - world_onboard (status, start, onetime)
 * - world_claim_owner (strictly local_desktop list & claim)
 *
 * Strict DAG rule: imports only `./tool-guard.js` and `../shared/vocabulary.js`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import {
  normalizeWorldControllers,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldPlatformSetupGuide,
  type WorldTrustedControllerRecord,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  boolProp,
  denyUntrusted,
  emitJsonResult,
  failCaught,
  failFatal,
  isWorldPlatform,
  ONBOARD_SECURITY_NOTICE,
  PLATFORM_LABELS,
  resolveTriggerOrigin,
  stripUndefined,
  strProp,
  WORLD_PLATFORMS,
  type WorldAgentToolsController,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

const INVALID_PLATFORM_MSG =
  "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。";

function buildFallbackOnboardChallenge(
  platform: WorldPlatform,
  guide: WorldPlatformSetupGuide | undefined,
  oneTimeUrl: string | undefined,
): WorldAuthChallenge {
  const qrSupported = platform === "wechat" || platform === "qq";
  const qrEndpoint = qrSupported ? `/api/sessions/:sessionId/messaging/${platform}/scan` : undefined;
  const kind: WorldAuthChallenge["kind"] = qrSupported
    ? "qr_scan"
    : platform === "github"
      ? "app_key"
      : "credential_input";
  const cliCommand =
    platform === "github"
      ? "penguin world --server http://127.0.0.1:7369 auth set github --app-id <APP_ID> --installation-id <INSTALL_ID> --private-key-path <PEM_PATH> --repos <owner/repo>"
      : platform === "telegram" || platform === "discord"
        ? `penguin world --server http://127.0.0.1:7369 auth set ${platform} --token <BOT_TOKEN>`
        : `penguin world --server http://127.0.0.1:7369 auth set ${platform} --app-id <APP_ID> --app-secret <APP_SECRET>`;
  return {
    platform,
    platformLabel: PLATFORM_LABELS[platform],
    kind,
    title: `接入 ${PLATFORM_LABELS[platform]} 机器人`,
    summary: guide?.tagline ?? `按标准安全流程接入 ${PLATFORM_LABELS[platform]}。`,
    steps: guide?.quickstartSteps ?? [
      `在本机桌面端安全输入卡或本机终端运行：${cliCommand}`,
      "探活上线后发送第一条私聊消息，随后在电脑端执行首消息认主。",
    ],
    cliCommand,
    ...(oneTimeUrl ? { oneTimeUrl } : {}),
    qrSupported,
    ...(qrEndpoint ? { qrEndpoint } : {}),
    fields: (guide?.fields ?? []).map((f) => ({
      key: f.key,
      label: f.label,
      required: f.required,
      ...(f.secret ? { secret: true } : {}),
      ...(f.hint ? { hint: f.hint } : {}),
    })),
    securityNotice: ONBOARD_SECURITY_NOTICE,
  };
}

async function tryCreateOneTimeUrl(
  controller: WorldAgentToolsController,
  platform: WorldPlatform,
): Promise<string | undefined> {
  if (!controller.createOneTimeAuthSubmit) return undefined;
  try {
    return (await controller.createOneTimeAuthSubmit(platform))?.url || undefined;
  } catch {
    return undefined;
  }
}

async function* handleOnboardStatus(deps: WorldAgentToolsDeps, execCtx: ToolExecutionContext) {
  const { worldState, controller } = deps;
  try {
    if (controller.getAuthStatus) {
      const raw = await controller.getAuthStatus();
      const normalized = Array.isArray(raw) ? { accounts: raw } : raw;
      return yield* emitJsonResult(execCtx, {
        ok: true,
        action: "status",
        ...normalized,
        securityNotice: normalized.securityNotice ?? ONBOARD_SECURITY_NOTICE,
      });
    }

    const receiverByBot = new Map(
      controller.status().activeReceivers.map((r) => [`${r.platform}:${r.botId}`, r]),
    );
    const accounts: WorldAuthAccountSummary[] = worldState.listAccounts().map((acc) => {
      const receiver = receiverByBot.get(`${acc.platform}:${acc.botId}`);
      return {
        name: acc.name,
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        botLabel: acc.botLabel,
        enabled: acc.enabled,
        hasCredentials: Boolean(receiver),
        connected: Boolean(receiver),
        transportState: receiver ? "connected" : "disconnected",
        controllerCount: normalizeWorldControllers(acc.config.controllers).length,
        sessionGranularity: acc.sessionGranularity ?? "per_channel",
      };
    });
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "status",
      accounts,
      supportedPlatforms: ["wechat", "qq", "telegram", "discord", "feishu", "github"],
      securityNotice: ONBOARD_SECURITY_NOTICE,
    });
  } catch (err) {
    return yield* failCaught(execCtx, err, { action: "status", securityNotice: ONBOARD_SECURITY_NOTICE });
  }
}

async function* handleOnboardPlatformAction(
  controller: WorldAgentToolsController,
  action: "start" | "onetime",
  platform: WorldPlatform,
  execCtx: ToolExecutionContext,
) {
  if (action === "onetime") {
    try {
      if (!controller.createOneTimeAuthSubmit) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action: "onetime",
          platform,
          code: "onetime_auth_unavailable",
          reason:
            "当前运行时未启用一次性安全提交链接功能，请改用本机终端 `penguin world --server <url> auth set <platform> --prompt` 安全录入凭据。",
          securityNotice: ONBOARD_SECURITY_NOTICE,
        });
      }
      const submit = await controller.createOneTimeAuthSubmit(platform);
      const securityNotice = submit.securityNotice || ONBOARD_SECURITY_NOTICE;
      return yield* emitJsonResult(execCtx, {
        ok: true,
        action: "onetime",
        submit: { ...submit, securityNotice },
        url: submit.url,
        code: submit.code,
        platform: submit.platform,
        platformLabel: submit.platformLabel,
        expiresAt: submit.expiresAt,
        securityNotice,
      });
    } catch (err) {
      return yield* failCaught(execCtx, err, {
        action: "onetime",
        platform,
        securityNotice: ONBOARD_SECURITY_NOTICE,
      });
    }
  }

  try {
    let challenge: WorldAuthChallenge;
    let securityNotice = ONBOARD_SECURITY_NOTICE;
    if (controller.startAuthFlow) {
      const rawChallenge = await controller.startAuthFlow(platform);
      const oneTimeUrl = rawChallenge.oneTimeUrl ?? (await tryCreateOneTimeUrl(controller, platform));
      securityNotice = rawChallenge.securityNotice || ONBOARD_SECURITY_NOTICE;
      challenge = { ...rawChallenge, ...(oneTimeUrl ? { oneTimeUrl } : {}), securityNotice };
    } else {
      challenge = buildFallbackOnboardChallenge(
        platform,
        controller.getSetupGuides()[platform],
        await tryCreateOneTimeUrl(controller, platform),
      );
    }
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ok: true,
        action: "start",
        worldOnboardCard: true,
        platform: challenge.platform,
        platformLabel: challenge.platformLabel,
        challenge,
        oneTimeUrl: challenge.oneTimeUrl || undefined,
        cliCommand: challenge.cliCommand,
        qrSupported: challenge.qrSupported,
        qrEndpoint: challenge.qrEndpoint || undefined,
        securityNotice,
      }),
    );
  } catch (err) {
    return yield* failCaught(execCtx, err, {
      action: "start",
      platform,
      securityNotice: ONBOARD_SECURITY_NOTICE,
    });
  }
}

/** Builds the `world_onboard` Day 0 interactive onboarding tool. */
export function buildOnboardTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { controller } = deps;
  return {
    name: "world_onboard",
    definition: {
      name: "world_onboard",
      permission: "rw",
      description:
        "【Day 0 机器人接入首选工具】当用户说「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「帮我连上微信/QQ/飞书/TG/Discord」「看看机器人接入/在线状态」时，请立即调用本工具（先用 action='status' 查现状，或直接用 action='start' 生成聊天流内零跳转交互接入卡与 5 分钟一次性安全录入链接），切勿凭空猜测配置流程！支持：查看接入与在线状态（status）、发起标准接入引导流（start，返回 worldOnboardCard 结构化卡片、oneTimeUrl、扫码端点与 CLI 兜底命令）、单独签发 5 分钟单次有效本机安全提交短链（onetime）。仅允许本机电脑端或可信主人调用。严禁要求用户在聊天框或第三方 IM 中发送任何明文 Token、AppSecret 或 PEM 私钥。\n" +
        "FIRST-CALL Day 0 onboarding tool: whenever the user wants to connect a QQ/WeChat/Telegram/Discord/Feishu/GitHub bot or chat with Penguin on their phone, IMMEDIATELY call `world_onboard` (`status` or `start`) instead of guessing. `action='start'` returns a structured `worldOnboardCard: true` payload (with `challenge`, `oneTimeUrl`, `cliCommand`, `qrSupported`, `qrEndpoint`, `securityNotice`) for zero-redirect in-chat onboarding. Allowed ONLY for local_desktop and trusted_controller. NEVER asks users to paste raw secrets into chat.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp("Onboarding action: status, start, or onetime / 操作类型", [
            "status",
            "start",
            "onetime",
          ]),
          platform: strProp(
            "Target platform (required for start and onetime) / 目标平台（start 与 onetime 必填）",
            WORLD_PLATFORMS,
          ),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员，无权查看机器人接入配置状态或发起平台接入流程。请由获授权的可信主人或在电脑端操作。",
        );
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "status" && action !== "start" && action !== "onetime") {
        return yield* failFatal(
          execCtx,
          "invalid_action",
          '参数 action 必须为 "status"、"start" 或 "onetime"。',
        );
      }
      if (action === "status") return yield* handleOnboardStatus(deps, execCtx);

      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* failFatal(execCtx, "invalid_platform", INVALID_PLATFORM_MSG, { action });
      }
      return yield* handleOnboardPlatformAction(controller, action, rawPlatform, execCtx);
    },
  };
}

async function* handleClaimOwnerList(deps: WorldAgentToolsDeps, execCtx: ToolExecutionContext) {
  const { worldState, controller } = deps;
  try {
    if (controller.listPendingOwnerClaims) {
      const claims = await controller.listPendingOwnerClaims();
      return yield* emitJsonResult(execCtx, {
        ok: true,
        action: "list",
        count: claims.length,
        pendingOwners: claims,
      });
    }
    const pendingOwners: WorldPendingOwnerClaim[] = [];
    for (const acc of worldState
      .listAccounts()
      .filter((a) => normalizeWorldControllers(a.config.controllers).length === 0)) {
      for (const sp of worldState.listRecentSpeakers({ platform: acc.platform, botId: acc.botId })) {
        pendingOwners.push({
          platform: acc.platform,
          platformLabel: PLATFORM_LABELS[acc.platform],
          botId: acc.botId,
          accountName: acc.name,
          botLabel: acc.botLabel,
          senderId: sp.senderId,
          ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
          scopeKey: sp.scopeKey,
          chatKind: sp.scopeKey.includes("/private/") ? "private" : "group",
          chatLabel: sp.chatLabel,
          messageCount: sp.messageCount,
          lastSeenAt: sp.lastSeenAt,
        });
      }
    }
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "list",
      count: pendingOwners.length,
      pendingOwners,
    });
  } catch (err) {
    return yield* failCaught(execCtx, err, { action: "list" });
  }
}

async function* handleClaimOwnerGrant(
  deps: WorldAgentToolsDeps,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { worldState, controller } = deps;
  const rawPlatform = asNonEmptyString(args["platform"]);
  if (!isWorldPlatform(rawPlatform)) {
    return yield* failFatal(execCtx, "invalid_platform", INVALID_PLATFORM_MSG, { action: "claim" });
  }
  const botId = asNonEmptyString(args["botId"]);
  const senderId = asNonEmptyString(args["senderId"]);
  if (!botId || !senderId) {
    return yield* failFatal(
      execCtx,
      "missing_required_fields",
      "claim 操作缺少必填参数 botId 或 senderId。",
      { action: "claim" },
    );
  }
  const label = asNonEmptyString(args["label"]);
  const bindPrivateChat = asOptBool(args["bindPrivateChat"]) ?? true;

  try {
    if (controller.claimFirstOwner) {
      const result = await controller.claimFirstOwner(
        stripUndefined({ platform: rawPlatform, botId, senderId, label, bindPrivateChat }),
      );
      return yield* emitJsonResult(execCtx, {
        ok: result.ok ?? true,
        action: "claim",
        platform: rawPlatform,
        botId,
        senderId,
        ...result,
      });
    }

    const account = worldState.listAccounts().find((a) => a.platform === rawPlatform && a.botId === botId);
    if (!account) {
      return yield* emitJsonResult(execCtx, {
        ok: false,
        action: "claim",
        code: "world_account_not_found",
        reason: `未找到机器人账号（${rawPlatform}/${botId}）。`,
      });
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const granted: WorldTrustedControllerRecord = {
      senderId,
      ...(label ? { label } : {}),
      grantedAt: new Date().toISOString(),
    };
    worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: { ...account.config, controllers: [...existing.filter((c) => c.senderId !== senderId), granted] },
    });
    return yield* emitJsonResult(execCtx, {
      ok: true,
      action: "claim",
      accountName: account.name,
      platform: rawPlatform,
      botId,
      senderId,
      controller: granted,
      bindPrivateChat,
      summary: `已将 ${label ?? senderId} 设为 ${account.botLabel} 的可信主人。`,
    });
  } catch (err) {
    return yield* failCaught(execCtx, err, { action: "claim" });
  }
}

/** Builds the `world_claim_owner` local-desktop-only owner claim tool. */
export function buildClaimOwnerTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { controller } = deps;
  return {
    name: "world_claim_owner",
    definition: {
      name: "world_claim_owner",
      permission: "rw",
      description:
        "查看等待首消息认主的外部发送者列表（list），或将首个发消息的发送者确认为该机器人的本机可信主人并可选自动绑定私聊（claim）。安全硬边界：仅限本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（含私聊或可信主人）远程调用。\n" +
        "List pending first-message owner claims or claim the first owner for a bot (optionally auto-binding private chat). STRICTLY restricted to local_desktop — NEVER callable from external IM senders.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp("Owner claim operation: list or claim / 操作类型", ["list", "claim"]),
          platform: strProp("Target platform (required for claim) / 目标平台（claim 必填）", WORLD_PLATFORMS),
          botId: strProp("Target botId (required for claim) / 机器人 ID（claim 必填）"),
          senderId: strProp(
            "Target senderId to grant as owner (required for claim) / 待设为可信主人的发送者 ID（claim 必填）",
          ),
          label: strProp("Optional human-friendly display label for the owner / 可选主人备注名称"),
          bindPrivateChat: boolProp(
            "Whether to auto-bind the owner's private chat (default true) / 是否自动绑定私聊（默认 true）",
          ),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier !== "local_desktop") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "local_desktop_only",
          triggerTier: trigger.tier,
          reason:
            "安全边界拦截：首消息认主（world_claim_owner）严格限制为 Penguin 本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（包括私聊）远程自认或变更可信主人身份。请在电脑端桌面或本机终端执行 `penguin world auth owners / claim-owner`。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "claim") {
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "list" 或 "claim"。');
      }
      if (action === "list") return yield* handleClaimOwnerList(deps, execCtx);
      return yield* handleClaimOwnerGrant(deps, args, execCtx);
    },
  };
}
