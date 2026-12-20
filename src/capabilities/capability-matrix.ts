/**
 * Live Per-Scope Capability Discovery Matrix & Context Isolation Computation.
 *
 * `buildScopeCapabilityMatrix` composes four category builders:
 * - Core Messaging (`receive`, `reply`, `send`, `observe_all`, QQ admin perms)
 * - History & Media (`local_history`, `media.read`)
 * - Interactive & Topic (`topic`, `interaction.created`)
 * - Platform-Specific Actions (delegated to `./capability-matrix-helpers.js`)
 */

import type {
  WorldBindingRecord,
  WorldChatKind,
  WorldPlatform,
  WorldPlatformManifest,
  WorldScopeCapabilities,
  WorldScopeCapabilityItem,
  WorldScopeIsolationInfo,
  WorldScopeIsolationPeer,
  WorldScopeNode,
} from "../shared/vocabulary.js";
import { getPlatformManifest, PLATFORM_DISPLAY_LABELS } from "./manifests.js";
import {
  buildPlatformSpecificCapabilities,
  makeCapabilityItem,
} from "./capability-matrix-helpers.js";

export interface BuildScopeCapabilityMatrixInput {
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  topicLabel?: string;
  capabilities: WorldScopeCapabilities;
  binding?: WorldBindingRecord;
  /** Optional live platform-reported permissions (e.g. QQ `bot_state` or `GROUP_MESSAGE_CREATE` full-message proof). */
  platformPermissions?: {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  };
}

interface MatrixBuildContext {
  input: BuildScopeCapabilityMatrixInput;
  manifest: WorldPlatformManifest;
  isBound: boolean;
  isGroup: boolean;
  observeAll: boolean;
  localHistoryEnabled: boolean;
  replyTtlMs: number;
}

function buildReceiveCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, isGroup, observeAll } = ctx;
  const { binding } = input;
  if (!binding) {
    return makeCapabilityItem({
      key: "receive",
      label: "接收消息",
      category: "core",
      status: "locked",
      reason: "当前聊天处于安全白名单状态，尚未关联 AI 对话，默认不会自动触发回复。",
      unlockHint: "在「关联对话」中为这个聊天选一个或新建 AI 对话即可开始接收处理。",
    });
  }
  if (!binding.enabled || binding.on === "off") {
    return makeCapabilityItem({
      key: "receive",
      label: "接收消息",
      category: "core",
      status: "locked",
      reason: !binding.enabled
        ? "当前挂载规则已暂停，机器人暂时不会处理入站消息。"
        : binding.observe
          ? "当前为「仅观察不回复」模式，不会主动唤醒 AI。"
          : "当前规则已关闭入站接收（on=off）。",
      unlockHint: "在「回复规则」中将触发方式改为「被 @ 时」或「全部消息」并启用规则。",
    });
  }
  return makeCapabilityItem({
    key: "receive",
    label: "接收消息",
    category: "core",
    status: "allowed",
    reason: isGroup
      ? observeAll
        ? "群聊已开启全量消息接收，所有群成员发言都会送入处理。"
        : "群聊已开启被 @ 唤醒模式，在群里 @ 机器人即可触发对话。"
      : "私聊消息会直接送达已关联的专属 AI 对话。",
  });
}

function buildReplyCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, replyTtlMs } = ctx;
  const { platform, binding } = input;
  if (!binding) {
    return makeCapabilityItem({
      key: "reply",
      label: "原处回复",
      category: "core",
      status: "locked",
      reason: "尚未关联 AI 对话，机器人默认不会向聊天窗口发送任何消息。",
      unlockHint: "点击「一键关联对话」或新建独立对话即可启用原处回复。",
      ttlMs: replyTtlMs,
    });
  }
  if (!binding.enabled || binding.back === "off") {
    return makeCapabilityItem({
      key: "reply",
      label: "原处回复",
      category: "core",
      status: "locked",
      reason: "当前规则设为「不自动发（back=off）」，AI 仅在本机思考，不会回发到平台。",
      unlockHint: "在「回复规则」中将发回方式切换为「回复原处」即可自动回发。",
      ttlMs: replyTtlMs,
    });
  }
  return makeCapabilityItem({
    key: "reply",
    label: "原处回复",
    category: "core",
    status: "allowed",
    reason:
      platform === "qq"
        ? "可在原消息 5 分钟/60 秒快捷回复窗口内直接回复（超时绝不静默改为群发）。"
        : platform === "wechat"
          ? "可在微信互动有效窗口内直接原处回复。"
          : "AI 生成回复后会自动精准回发到当前聊天原处。",
    ttlMs: replyTtlMs,
  });
}

function buildQqProactiveSendCapability(
  ctx: MatrixBuildContext,
): WorldScopeCapabilityItem {
  const { capabilities, binding, platformPermissions } = ctx.input;
  const confirmed = platformPermissions?.proactiveSend === true;
  const denied = platformPermissions?.proactiveSend === false;
  const toolAllowed = binding ? binding.allowProactiveTool !== false : true;
  const available =
    !denied &&
    toolAllowed &&
    (confirmed || (binding ? binding.enabled && binding.back === "send" : capabilities.proactiveSend));

  if (available) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "allowed",
      reason: confirmed
        ? "QQ 平台已开通主动发消息（allow_proactive_msg = true），且已允许 AI 按你的明确指令主动发群消息（平时电脑端聊天不会自动发进群）。"
        : "已开启 QQ 主动发送能力（投递前仍会核验平台主动消息权限与目标指纹）。",
    });
  }
  if (confirmed && !toolAllowed) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "locked",
      statusLabel: "本机已关闭",
      reason: "QQ 平台已开通主动发消息（allow_proactive_msg = true），但你在本机规则关闭了「允许 AI 按指令主动发群消息」。",
      unlockHint: "在「回复规则」中打开「允许 AI 按指令主动发群消息」开关即可启用，不会把电脑私聊同步进群。",
    });
  }
  if (denied) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "locked",
      statusLabel: "平台未开通",
      reason: "QQ 平台当前未对该群开放主动消息权限（allow_proactive_msg = false）。",
      unlockHint: "请在手机 QQ 群资料 → 群机器人设置中开启允许主动发消息。",
    });
  }
  return makeCapabilityItem({
    key: "send",
    label: "主动发消息",
    category: "optional",
    status: "locked",
    reason: "QQ 群聊受平台主动推送额度与权限限制，默认等待平台实网权限确认或手动开启主动发送。",
    unlockHint: "确认 QQ 开放平台已开通主动消息权限后，在「回复规则」确认打开「允许 AI 按指令主动发群消息」。",
  });
}

function buildProactiveSendCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { platform, topicLabel, capabilities, binding } = ctx.input;

  if (platform === "wechat") {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "locked",
      reason: "微信受平台互动时间窗口限制，非互动期的主动推送容易被拦截。",
      unlockHint: "建议保持「回复原处」模式，在收到消息后的互动窗口内及时回复。",
      ttlMs: 10 * 60_000,
    });
  }
  if (platform === "feishu" && Boolean(topicLabel)) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "unsupported",
      reason: "飞书话题子串（Thread）不支持独立主动发送，请使用「回复原处」在话题内响应。",
    });
  }
  if (platform === "qq") {
    return buildQqProactiveSendCapability(ctx);
  }

  const toolAllowed = binding
    ? binding.enabled && binding.allowProactiveTool !== false
    : capabilities.proactiveSend;
  if (toolAllowed) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "allowed",
      reason:
        "平台支持主动发消息，且已允许 AI 按你的明确指令向本聊天发送提醒或总结（平时电脑端聊天不会自动同步进群）。",
    });
  }
  return makeCapabilityItem({
    key: "send",
    label: "主动发消息",
    category: "optional",
    status: "locked",
    statusLabel: binding ? "本机已关闭" : "未开通",
    reason: binding
      ? "平台支持主动发送，但你在本机规则关闭了「允许 AI 按指令主动发群消息」。"
      : "平台支持主动发送，请先关联对话并按需开启。",
    unlockHint: "在「回复规则」中打开「允许 AI 按你的指令主动发群消息」开关即可启用。",
  });
}

function buildObserveAllCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, observeAll } = ctx;
  const { platform, binding, platformPermissions } = input;
  const qqPlatformObserveConfirmed = platform === "qq" && platformPermissions?.observeAll === true;

  if (qqPlatformObserveConfirmed) {
    const localWakeupDesc =
      binding?.on === "all"
        ? "本机触发规矩已设为「每句都回」"
        : binding?.on === "off" || binding?.observe
          ? "本机触发规矩当前为「仅旁听（不插嘴）」"
          : "本机触发规矩当前为「被 @ 才回复」（开启本机记录后普通消息仍会静默留存）";
    return makeCapabilityItem({
      key: "observe_all",
      label: "全量看群消息",
      category: "optional",
      status: "allowed",
      statusLabel: "平台已开通",
      reason: `QQ 平台已开通全量群消息权限（recv_msg_setting = ${platformPermissions?.receiveScope ?? "all"}）；${localWakeupDesc}。`,
    });
  }
  if (observeAll) {
    return makeCapabilityItem({
      key: "observe_all",
      label: "全量看群消息",
      category: "optional",
      status: "allowed",
      reason:
        platform === "telegram"
          ? "已开启全量看群消息（请确保已在 @BotFather 执行 /setprivacy → Disable）。"
          : platform === "discord"
            ? "已开启全量看频道消息（请确保已在开发者后台开启 Message Content Intent）。"
            : "已开启全量群消息观察，不 @ 机器人也能同步上下文。",
    });
  }
  return makeCapabilityItem({
    key: "observe_all",
    label: "全量看群消息",
    category: "optional",
    status: "locked",
    reason: "当前默认仅在被 @ 时响应，不会读取群里与机器人无关的普通闲聊。",
    unlockHint:
      platform === "telegram"
        ? "先给 @BotFather 发送 /setprivacy 设为 Disable，再在「回复规则」开启「每句都回」或「仅旁听」。"
        : platform === "discord"
          ? "在 Discord 开发者后台开启 Message Content Intent，再在「回复规则」开启「每句都回」或「仅旁听」。"
          : platform === "qq"
            ? "确认 QQ 开放平台已开通全量群消息权限后，在「回复规则」切换为「每句都回」或「仅旁听」。"
            : "在「回复规则」中将触发方式切换为「每句都回」或「仅旁听」。",
  });
}

function buildQqAdminPermissionCapabilities(
  adminPermissions: Record<string, boolean>,
): WorldScopeCapabilityItem[] {
  const items: WorldScopeCapabilityItem[] = [];
  if (typeof adminPermissions.at_all_members === "boolean") {
    items.push(
      makeCapabilityItem({
        key: "qq.at_all_members",
        label: "群内 @全体成员",
        category: "platform",
        status: adminPermissions.at_all_members ? "allowed" : "locked",
        statusLabel: adminPermissions.at_all_members ? "平台已授权" : "平台未授权",
        reason: adminPermissions.at_all_members
          ? "QQ 平台已授予本机器人在该群 @全体成员 的权限。"
          : "QQ 平台暂未授予本机器人在该群 @全体成员 的权限。",
      }),
    );
  }
  if (typeof adminPermissions.recall_others_message === "boolean") {
    items.push(
      makeCapabilityItem({
        key: "qq.recall_others_message",
        label: "撤回他人群消息",
        category: "platform",
        status: adminPermissions.recall_others_message ? "allowed" : "locked",
        statusLabel: adminPermissions.recall_others_message ? "平台已授权" : "平台未授权",
        reason: adminPermissions.recall_others_message
          ? "QQ 平台已授予本机器人在该群撤回他人消息的权限。"
          : "QQ 平台暂未授予本机器人在该群撤回他人消息的权限。",
      }),
    );
  }
  return items;
}

function buildCoreMessagingCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const items: WorldScopeCapabilityItem[] = [
    buildReceiveCapability(ctx),
    buildReplyCapability(ctx),
    buildProactiveSendCapability(ctx),
  ];

  if (ctx.isGroup) {
    items.push(buildObserveAllCapability(ctx));
  }

  if (ctx.input.platform === "qq" && ctx.isGroup && ctx.input.platformPermissions?.adminPermissions) {
    items.push(...buildQqAdminPermissionCapabilities(ctx.input.platformPermissions.adminPermissions));
  }

  return items;
}

function buildHistoryAndMediaCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const { input, isBound, localHistoryEnabled } = ctx;
  const { platform, capabilities } = input;

  const historyItem = localHistoryEnabled
    ? makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "allowed",
        reason: `已开启本机记录（当前缓存 ${capabilities.localHistoryCount} 条），AI 可安全回顾本机保存的近期群聊上下文。`,
      })
    : makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "locked",
        reason: "出于隐私保护，本机记录默认关闭；关闭期间不会保存任何聊天内容。",
        unlockHint: "在「本机记录」打开开关即可记录",
      });

  const mediaItem = makeCapabilityItem({
    key: "media.read",
    label: "读取图片与语音附件",
    category: "optional",
    status: isBound ? "allowed" : "locked",
    reason: isBound
      ? "支持读取对方发来的图片、语音转写与文件附件信息。"
      : "关联 AI 对话后即可自动读取聊天中的图片与语音附件。",
    ...(isBound ? {} : { unlockHint: "先为该聊天关联一个 AI 对话即可自动启用。" }),
    ...(platform === "qq" ? { ttlMs: 60_000 } : {}),
  });

  return [historyItem, mediaItem];
}

function buildInteractiveAndTopicCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const { input, manifest } = ctx;
  const { platform, topicLabel } = input;

  const supportsTopics =
    platform === "telegram" ||
    platform === "feishu" ||
    platform === "discord" ||
    platform === "github" ||
    manifest.supportedResources.some(
      (r) => (r.kind === "group" || r.kind === "repo") && r.maxDepth >= 2,
    );

  const topicItem = supportsTopics
    ? makeCapabilityItem({
        key: "topic",
        label: platform === "github" ? "Issue / PR / Discussion 独立上下文隔离" : "话题 / 子区隔离",
        category: "optional",
        status: "allowed",
        reason: topicLabel
          ? `当前已定位到独立子话题「${topicLabel}」，上下文与主群天然隔离。`
          : platform === "github"
            ? "支持将同一仓库下的不同 Issue、PR 与 Discussion 分别绑定到独立 AI 对话，互不串题。"
            : platform === "telegram"
              ? "支持将 Telegram 超级群中的不同 Forum 话题分别绑定到独立 AI 对话。"
              : platform === "feishu"
                ? "支持将飞书群内的不同话题串（Thread）分别绑定到独立 AI 对话。"
                : "支持将 Discord 频道与子区（Thread）分别绑定到独立 AI 对话。",
      })
    : makeCapabilityItem({
        key: "topic",
        label: "话题 / 子区隔离",
        category: "optional",
        status: "unsupported",
        reason:
          platform === "qq"
            ? "QQ 群聊为扁平结构，平台本身不支持按子话题拆分独立会话。"
            : "微信聊天为扁平结构，平台不支持按子话题拆分独立会话。",
      });

  const supportsInteractions =
    platform === "discord" ||
    platform === "feishu" ||
    platform === "telegram" ||
    manifest.supportedEvents.some((e) => e.type === "interaction.created");

  const interactionItem = supportsInteractions
    ? makeCapabilityItem({
        key: "interaction.created",
        label: "卡片按钮交互审批",
        category: "optional",
        status: "allowed",
        reason:
          platform === "discord"
            ? "支持在 Discord 频道内点击原生审批按钮直接批准或拒绝（自带防重复点击与版本冲突保护）。"
            : platform === "feishu"
              ? "支持飞书交互卡片审批回调，并兼容 /confirm 文本指令与本机审批弹窗。"
              : "支持 Telegram 按钮回调与命令审批，并兼容本机审批弹窗。",
        ttlMs: platform === "discord" ? 15 * 60_000 : 5 * 60_000,
      })
    : makeCapabilityItem({
        key: "interaction.created",
        label: "卡片按钮交互审批",
        category: "optional",
        status: "unsupported",
        reason:
          platform === "qq"
            ? "QQ 平台暂不支持原生卡片审批按钮，敏感操作会自动走本机审批弹窗或 /confirm 文本指令。"
            : platform === "github"
              ? "GitHub Issue / PR 评论区暂不支持原生按钮回调，敏感操作会自动走本机审批弹窗或 /confirm 文本指令。"
              : "微信通道暂不支持原生卡片审批按钮，敏感操作会走本机审批面板或 /confirm 指令。",
      });

  return [topicItem, interactionItem];
}

/**
 * Computes a live per-scope Capability Discovery matrix showing exactly what this scope
 * can do right now (`allowed` / `locked` / `unsupported`), why, how to unlock it, and any TTL window.
 */
export function buildScopeCapabilityMatrix(
  input: BuildScopeCapabilityMatrixInput,
): WorldScopeCapabilityItem[] {
  const { platform, chatKind, capabilities, binding } = input;
  const ctx: MatrixBuildContext = {
    input,
    manifest: getPlatformManifest(platform),
    isBound: Boolean(binding && binding.enabled),
    isGroup: chatKind === "group",
    observeAll: capabilities.observeAll || binding?.on === "all" || binding?.observe === true,
    localHistoryEnabled: capabilities.localHistoryEnabled || binding?.retainHistory === true,
    replyTtlMs: platform === "qq" ? 5 * 60_000 : platform === "wechat" ? 10 * 60_000 : 60 * 60_000,
  };

  return [
    ...buildCoreMessagingCapabilities(ctx),
    ...buildHistoryAndMediaCapabilities(ctx),
    ...buildInteractiveAndTopicCapabilities(ctx),
    ...buildPlatformSpecificCapabilities(platform, chatKind, ctx.isBound),
  ];
}

/**
 * Computes explicit context isolation state for a scope:
 * - `"unbound"`: no active enabled binding
 * - `"independent"`: bound to its own session(s), sharing with zero other scopes
 * - `"shared"`: shares at least one sessionId with one or more peer enabled scopes
 */
export function computeScopeIsolation(
  scopeKey: string,
  allBindings: readonly WorldBindingRecord[],
  allScopes: readonly Pick<
    WorldScopeNode,
    "scopeKey" | "chatLabel" | "topicLabel" | "platformLabel" | "chatKind"
  >[] = [],
): WorldScopeIsolationInfo {
  const scopeBindings = allBindings.filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    return {
      mode: "unbound",
      label: "暂未绑定对话",
      summary: "当前聊天尚未关联 AI 对话，不会与其他群共享任何上下文。",
      sharedWith: [],
    };
  }

  const scopeByKey = new Map(allScopes.map((s) => [s.scopeKey, s]));
  const sessionIds = new Set(scopeBindings.map((b) => b.sessionId));
  const peerMap = new Map<string, WorldScopeIsolationPeer>();

  for (const b of allBindings) {
    if (!b.enabled || b.scopeKey === scopeKey) continue;
    if (!sessionIds.has(b.sessionId)) continue;
    if (peerMap.has(b.scopeKey)) continue;
    const scopeMeta = scopeByKey.get(b.scopeKey);
    peerMap.set(b.scopeKey, {
      scopeKey: b.scopeKey,
      chatLabel: scopeMeta?.chatLabel ?? b.chatLabel,
      ...((scopeMeta?.topicLabel ?? b.topicLabel)
        ? { topicLabel: scopeMeta?.topicLabel ?? b.topicLabel }
        : {}),
      platformLabel: scopeMeta?.platformLabel ?? PLATFORM_DISPLAY_LABELS[b.platform],
    });
  }

  const sharedWith = [...peerMap.values()];
  const selfKind = scopeByKey.get(scopeKey)?.chatKind ?? scopeBindings[0]!.chatKind;

  if (sharedWith.length === 0) {
    return {
      mode: "independent",
      label: "独立对话（不串群）",
      summary:
        selfKind === "private"
          ? "当前私聊拥有专属独立对话，记忆严格隔离，绝不会串到任何群聊。"
          : "当前群拥有专属独立对话，发言不会串到其他群。",
      sharedWith: [],
    };
  }

  const peerNames = sharedWith
    .map((p) => `「${p.chatLabel}${p.topicLabel ? ` / ${p.topicLabel}` : ""}」`)
    .join("、");

  return {
    mode: "shared",
    label: `与 ${sharedWith.length} 个群共享上下文`,
    summary: `当前群与${peerNames}共用同一个 AI 对话，两边互相能看到对方聊过的内容。`,
    sharedWith,
  };
}
