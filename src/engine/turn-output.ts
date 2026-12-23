/**
 * World Passive Outbound Delivery Engines (`desktop_sync` Quadrant 4a & `inbound_reply` Quadrant 4b).
 *
 * Responsibilities:
 * - Persistent desktop output sync hook (`attachPersistentOutputHook`, `deliverDesktopSyncMessage`)
 *   with active-inbound mutex exclusion (`activeInboundSessions`)
 * - Inbound turn reply delivery (`deliverInboundReply`, `sendInboundReplyPieces`)
 * - `NO_REPLY` silent suppression, outbound hook filtering, `sendChecked` verification,
 *   and `live_edit` placeholder finalization
 */
import { randomUUID } from "node:crypto";
import type { AmspRecord } from "@prismshadow/penguin-core";
import type {
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldOutboxReceipt,
} from "../shared/vocabulary.js";
import {
  createProactiveDeliveryRecord,
  isNoReplyText,
  parseScopeKey,
  splitReplyLines,
  toFallbackMarkdown,
  verifySendChecked,
  type ActiveSessionTurn,
  type NormalizedFrame,
  type ScopePlatformPermissionState,
  type WorldChannelEvent,
  type WorldIngestRequest,
} from "./runtime-bridge.js";
import type {
  LiveEditPlaceholderController,
  TurnDispatcherPort,
} from "./turn-progress.js";

// ---- Quadrant 4b: Inbound Turn Passive Reply ----

type TurnDispatcherPortWithPermissions = TurnDispatcherPort & {
  scopePlatformPermissions?: Map<string, ScopePlatformPermissionState>;
};

type ExpiredReplyFallbackDecision =
  | { kind: "blocked"; state: "blocked_target_changed" | "reply_expired"; reason: string }
  | { kind: "fallback"; binding: WorldBindingRecord };

function resolveExpiredReplyFallback(args: {
  port: TurnDispatcherPort;
  fresh: WorldBindingRecord;
  frame: NormalizedFrame;
  deliveryRecord: WorldDeliveryRecord;
  req: WorldIngestRequest;
  runSessionId: string;
  checkedReason: string;
}): ExpiredReplyFallbackDecision {
  const { port, fresh, frame, deliveryRecord, req, runSessionId, checkedReason } = args;
  const reqWithOffline = req as WorldIngestRequest & { isOfflineCatchUp?: boolean };
  const isOfflineCatchUp =
    reqWithOffline.isOfflineCatchUp === true ||
    req.metadata?.isOfflineCatchUp === true ||
    frame.metadata?.isOfflineCatchUp === true ||
    checkedReason.includes("stale_offline_reply_blocked");
  if (isOfflineCatchUp) {
    return { kind: "blocked", state: "reply_expired", reason: checkedReason };
  }

  // Respect explicit pre-expired TTL injection (e.g. replyTtlMs <= 0) used to enforce strict expiry.
  if (typeof req.replyTtlMs === "number" && Number.isFinite(req.replyTtlMs) && req.replyTtlMs <= 0) {
    return { kind: "blocked", state: "reply_expired", reason: checkedReason };
  }

  const latest = port.worldState.findBinding(fresh.name);
  if (!latest || !latest.enabled || latest.sessionId !== runSessionId) {
    return {
      kind: "blocked",
      state: "blocked_target_changed",
      reason: "挂载会话已切换或规则已停用，旧会话迟到回复已拦截。",
    };
  }
  if (latest.back === "off") {
    return { kind: "blocked", state: "reply_expired", reason: checkedReason };
  }

  const scopePerms = (port as TurnDispatcherPortWithPermissions).scopePlatformPermissions?.get(
    latest.scopeKey,
  );
  if (latest.allowProactiveTool === false || scopePerms?.proactiveSend === false) {
    return { kind: "blocked", state: "reply_expired", reason: checkedReason };
  }

  const rechecked = verifySendChecked({
    fresh: latest,
    deliveryRecord,
    currentFingerprint: port.computeAccountFingerprint(latest),
    nowMs: port.now(),
    ...(req.simulateTargetDrift ? { simulateTargetDrift: req.simulateTargetDrift } : {}),
    checkReplyTtl: false,
    source: "inbound_reply",
  });
  if (!rechecked.ok) {
    return { kind: "blocked", state: rechecked.state, reason: rechecked.reason };
  }

  return { kind: "fallback", binding: latest };
}

function handleReplyPieceFailure(args: {
  port: TurnDispatcherPort;
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  expiredReplyFallback: boolean;
  errDetail: string;
}): void {
  const { port, fresh, deliveryRecord, expiredReplyFallback, errDetail } = args;
  if (expiredReplyFallback) {
    port.transitionDelivery(
      deliveryRecord,
      "reply_expired",
      `被动回复窗口已过，且主动补发失败：${errDetail}`,
      { chatLabel: fresh.chatLabel },
    );
    port.log(
      `[world] expired-reply proactive fallback failed for binding=${fresh.name}: ${errDetail}`,
    );
    return;
  }
  port.transitionDelivery(
    deliveryRecord,
    "uncertain",
    "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
    { chatLabel: fresh.chatLabel },
  );
  port.log(
    `[world] uncertain delivery paused (no auto-retry) for binding=${fresh.name}: ${errDetail}`,
  );
}

async function sendInboundReplyPieces(args: {
  port: TurnDispatcherPort;
  fresh: WorldBindingRecord;
  frame: NormalizedFrame;
  deliveryRecord: WorldDeliveryRecord;
  req: WorldIngestRequest;
  placeholder: LiveEditPlaceholderController;
  delivered: WorldOutboxReceipt[];
  pieces: string[];
  replyIdForOrigin?: string;
  effectiveMarkdown: boolean;
  renamedDisplayOnly: boolean;
  expiredReplyFallback?: boolean;
  skipPlaceholderFinalize?: boolean;
}): Promise<void> {
  const {
    port,
    fresh,
    frame,
    deliveryRecord,
    req,
    placeholder,
    delivered,
    pieces,
    replyIdForOrigin,
    effectiveMarkdown,
    renamedDisplayOnly,
    expiredReplyFallback = false,
    skipPlaceholderFinalize,
  } = args;

  if (!skipPlaceholderFinalize && pieces.length === 1 && req.simulateUncertainError !== true) {
    const completedInPlace = await placeholder.tryCompleteInPlace({
      singleText: pieces[0]!,
      fresh,
      deliveryRecord,
      ...(replyIdForOrigin ? { replyIdForOrigin } : {}),
      effectiveMarkdown,
      renamedDisplayOnly,
      delivered,
    });
    if (completedInPlace) return;
  }

  let fallbackActivityRecorded = false;
  for (const piece of pieces) {
    try {
      if (req.simulateUncertainError === true) {
        throw new Error("ETIMEDOUT: uncertain transport outcome");
      }
      const r = await port.deliverOutbound({
        binding: fresh,
        chatId: frame.chatId,
        threadId: frame.threadId,
        ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
        ...(frame.metadata ? { metadata: frame.metadata } : {}),
        text: piece,
        markdown: effectiveMarkdown,
        throwOnAmbiguousError: true,
      });
      if (expiredReplyFallback && r.transportDelivered === false) {
        handleReplyPieceFailure({
          port,
          fresh,
          deliveryRecord,
          expiredReplyFallback: true,
          errDetail: r.transportError || "platform_rejected",
        });
        return;
      }
      delivered.push(r);
      const deliveredReason = expiredReplyFallback
        ? "被动回复窗口已过，已自动降级为主动消息补发成功。"
        : renamedDisplayOnly
          ? `群显示名已变更为「${fresh.chatLabel}」，账号指纹与目标路径复核通过，已成功投递。`
          : "已完成账号指纹、目标路径与回复窗口复核并成功投递。";
      port.transitionDelivery(deliveryRecord, "delivered", deliveredReason, {
        receiptId: r.id,
        chatLabel: fresh.chatLabel,
      });
      if (expiredReplyFallback && !fallbackActivityRecorded) {
        fallbackActivityRecorded = true;
        port.recordActivity({
          kind: "delivery",
          status: "info",
          platform: fresh.platform,
          scopeKey: fresh.scopeKey,
          chatLabel: fresh.chatLabel,
          sessionId: fresh.sessionId,
          summary: `「${fresh.chatLabel}」被动回复窗口已过，已自动降级为主动消息补发成功`,
          detail: "原消息被动回复窗口已超时，已剥离过期 replyToMessageId 并改用主动消息补发。",
        });
      }
    } catch (err) {
      handleReplyPieceFailure({
        port,
        fresh,
        deliveryRecord,
        expiredReplyFallback,
        errDetail: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  }
  if (!skipPlaceholderFinalize) {
    await placeholder.finalizeAfterPieces();
  }
}

/** Delivers an assistant reply generated for an IM inbound turn through outbound filters and `sendChecked`. */
export async function runExtBeforeSend(
  port: TurnDispatcherPort,
  args: {
    fresh: WorldBindingRecord;
    sessionId: string;
    source: "inbound_reply" | "desktop_sync";
    text: string;
    markdown: boolean;
    origin: { scopeKey: string; chatId: string; threadId?: string; replyToMessageId?: string; senderId?: string };
    dropLabel: string;
  },
): Promise<{ dropped: boolean; text: string; markdown: boolean }> {
  if (!port.dispatchBeforeSend) return { dropped: false, text: args.text, markdown: args.markdown };
  const extDecision = await port.dispatchBeforeSend({
    scopeKey: args.fresh.scopeKey,
    platform: args.fresh.platform,
    sessionId: args.sessionId,
    bindingName: args.fresh.name,
    source: args.source,
    text: args.text,
    markdown: args.markdown,
    origin: args.origin,
  });
  if (extDecision.action === "drop") {
    port.recordActivity({
      kind: "extension",
      status: "warning",
      platform: args.fresh.platform,
      scopeKey: args.fresh.scopeKey,
      chatLabel: args.fresh.chatLabel,
      sessionId: args.sessionId,
      summary: `「${args.fresh.chatLabel}」${args.dropLabel}已被扩展 onBeforeSend 拦截`,
      ...(extDecision.reason ? { detail: extDecision.reason } : {}),
    });
    return { dropped: true, text: args.text, markdown: args.markdown };
  }
  if (extDecision.action === "modify") {
    return {
      dropped: false,
      text: extDecision.textOverride,
      markdown: extDecision.markdown ?? args.markdown,
    };
  }
  return { dropped: false, text: args.text, markdown: args.markdown };
}

async function applyInboundOutboundGuards(args: {
  port: TurnDispatcherPort;
  fresh: WorldBindingRecord;
  frame: NormalizedFrame;
  runSessionId: string;
  placeholder: LiveEditPlaceholderController;
  replyIdForOrigin?: string;
  body: string;
}): Promise<{ suppressed: true } | { suppressed: false; text: string; markdown: boolean }> {
  const { port, fresh, frame, runSessionId, placeholder, replyIdForOrigin, body } = args;
  const origin = {
    scopeKey: fresh.scopeKey,
    chatId: frame.chatId,
    ...(frame.threadId ? { threadId: frame.threadId } : {}),
    ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
    ...(frame.senderId ? { senderId: frame.senderId } : {}),
  };

  const outDecision = await port.evaluateOutboundFilters(
    {
      direction: "outbound",
      source: "inbound_reply",
      bindingName: fresh.name,
      scopeKey: fresh.scopeKey,
      platform: fresh.platform,
      sessionId: runSessionId,
      origin,
      text: body,
      markdown: fresh.markdown,
    },
    fresh,
  );
  if (outDecision.action === "drop") {
    port.recordActivity({
      kind: "delivery",
      status: "info",
      platform: fresh.platform,
      scopeKey: fresh.scopeKey,
      chatLabel: fresh.chatLabel,
      sessionId: runSessionId,
      summary: `「${fresh.chatLabel}」被动出站回复已被出站过滤器拦截`,
      ...(outDecision.reason ? { detail: outDecision.reason } : {}),
    });
    await placeholder.finalizeSuppressed("outbound_drop");
    return { suppressed: true };
  }

  let effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
  let effectiveMarkdown = outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;

  const extBefore = await runExtBeforeSend(port, {
    fresh,
    sessionId: runSessionId,
    source: "inbound_reply",
    text: effectiveBody,
    markdown: effectiveMarkdown,
    origin,
    dropLabel: "被动出站回复",
  });
  if (extBefore.dropped) {
    await placeholder.finalizeSuppressed("outbound_drop");
    return { suppressed: true };
  }
  effectiveBody = extBefore.text;
  effectiveMarkdown = extBefore.markdown;

  if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) {
    await placeholder.finalizeSuppressed("no_reply");
    return { suppressed: true };
  }

  return { suppressed: false, text: effectiveBody, markdown: effectiveMarkdown };
}

export async function deliverInboundReply(ctx: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  deliveryRecord: WorldDeliveryRecord;
  req: WorldIngestRequest;
  runSessionId: string;
  activeTurn: ActiveSessionTurn;
  placeholder: LiveEditPlaceholderController;
  delivered: WorldOutboxReceipt[];
  state: { finalDelivered: boolean };
  body: string;
  isInterimOpening?: boolean;
}): Promise<void> {
  const {
    port,
    binding,
    frame,
    deliveryRecord,
    req,
    runSessionId,
    activeTurn,
    placeholder,
    delivered,
    state,
    body,
    isInterimOpening,
  } = ctx;
  if (activeTurn.aborted) return;

  if (isNoReplyText(body)) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: runSessionId,
      summary: "助手输出 NO_REPLY，已静默抑制外发",
    });
    await placeholder.finalizeSuppressed("no_reply");
    return;
  }

  if (typeof req.simulateDelayMs === "number" && Number.isFinite(req.simulateDelayMs) && req.simulateDelayMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(10_000, Math.floor(req.simulateDelayMs!))));
  }
  if (activeTurn.aborted) return;

  const fresh = port.worldState.findBinding(binding.name);
  if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
    port.transitionDelivery(
      deliveryRecord,
      "blocked_target_changed",
      "挂载会话已切换或规则已停用，旧会话迟到回复已拦截。",
    );
    port.log(`[world] suppressed stale reply for binding=${binding.name} oldSession=${runSessionId}`);
    return;
  }
  if (fresh.back === "off") return;
  if (!isInterimOpening && fresh.emit === "final" && state.finalDelivered) return;

  const replyIdForOrigin =
    fresh.back === "reply" || Boolean(frame.metadata?.reviewCommentId)
      ? (frame.replyToMessageId ?? frame.eventId)
      : undefined;

  const guarded = await applyInboundOutboundGuards({
    port,
    fresh,
    frame,
    runSessionId,
    placeholder,
    ...(replyIdForOrigin ? { replyIdForOrigin } : {}),
    body,
  });
  if (guarded.suppressed) return;

  const checked = verifySendChecked({
    fresh,
    deliveryRecord,
    currentFingerprint: port.computeAccountFingerprint(fresh),
    nowMs: port.now(),
    ...(req.simulateTargetDrift ? { simulateTargetDrift: req.simulateTargetDrift } : {}),
    checkReplyTtl: true,
  });

  let effectiveFresh = fresh;
  let effectiveReplyId = replyIdForOrigin;
  let expiredReplyFallback = false;

  if (!checked.ok) {
    if (checked.state !== "reply_expired") {
      port.transitionDelivery(deliveryRecord, checked.state, checked.reason, {
        chatLabel: fresh.chatLabel,
      });
      return;
    }
    const fallback = resolveExpiredReplyFallback({
      port,
      fresh,
      frame,
      deliveryRecord,
      req,
      runSessionId,
      checkedReason: checked.reason,
    });
    if (fallback.kind === "blocked") {
      port.transitionDelivery(deliveryRecord, fallback.state, fallback.reason, {
        chatLabel: fresh.chatLabel,
      });
      return;
    }
    effectiveFresh = fallback.binding;
    effectiveReplyId = undefined;
    expiredReplyFallback = true;
  }

  const renamedDisplayOnly = effectiveFresh.chatLabel !== binding.chatLabel;
  if (!isInterimOpening && effectiveFresh.emit === "final") state.finalDelivered = true;
  const pieces = effectiveFresh.split ? splitReplyLines(guarded.text) : [guarded.text];
  const prevCount = delivered.length;

  await sendInboundReplyPieces({
    port,
    fresh: effectiveFresh,
    frame,
    deliveryRecord,
    req,
    placeholder,
    delivered,
    pieces,
    ...(effectiveReplyId ? { replyIdForOrigin: effectiveReplyId } : {}),
    effectiveMarkdown: guarded.markdown,
    renamedDisplayOnly,
    ...(expiredReplyFallback ? { expiredReplyFallback: true } : {}),
    ...(isInterimOpening ? { skipPlaceholderFinalize: true } : {}),
  });
  if (port.dispatchAfterSend) {
    for (let i = prevCount; i < delivered.length; i += 1) {
      port.dispatchAfterSend(delivered[i]!);
    }
  }
}

// ---- Quadrant 4a: Persistent Desktop Output Sync ----

async function deliverDesktopSyncMessage(
  port: TurnDispatcherPort,
  sessionId: string,
  bindingName: string,
  body: string,
  snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
): Promise<void> {
  const fresh = port.worldState.findBinding(bindingName);
  const fallbackParsed = parseScopeKey(snapshot.scopeKey, "qq");
  if (isNoReplyText(body)) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: fresh?.platform ?? fallbackParsed.platform,
      scopeKey: snapshot.scopeKey,
      chatLabel: fresh?.chatLabel ?? snapshot.chatLabel,
      sessionId,
      summary: "助手输出 NO_REPLY，已静默抑制外发",
    });
    return;
  }

  const deliveryRecord = createProactiveDeliveryRecord({
    deliveries: port.deliveries,
    now: port.now,
    binding: fresh ?? {
      name: bindingName,
      scopeKey: snapshot.scopeKey,
      sessionId,
      platform: fallbackParsed.platform,
      botId: fallbackParsed.botId,
      chatLabel: snapshot.chatLabel,
    },
    eventId: `hook_${randomUUID().slice(0, 10)}`,
    accountFingerprint: snapshot.accountFingerprint,
    scopeKey: snapshot.scopeKey,
  });

  if (
    !fresh ||
    !fresh.enabled ||
    fresh.sessionId !== sessionId ||
    !port.isDesktopOutputSyncEnabled(fresh)
  ) {
    port.transitionDelivery(
      deliveryRecord,
      "blocked_target_changed",
      "挂载会话已切换、规则已停用或主动发送权限已关闭，已拦截桌面自动同步。",
    );
    return;
  }

  const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
  const outDecision = await port.evaluateOutboundFilters(
    {
      direction: "outbound",
      source: "desktop_sync",
      bindingName: fresh.name,
      scopeKey: fresh.scopeKey,
      platform: fresh.platform,
      sessionId,
      origin: {
        scopeKey: fresh.scopeKey,
        chatId: parsed.chatId,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      },
      text: body,
      markdown: fresh.markdown,
    },
    fresh,
  );
  if (outDecision.action === "drop") {
    port.recordActivity({
      kind: "delivery",
      status: "info",
      platform: fresh.platform,
      scopeKey: fresh.scopeKey,
      chatLabel: fresh.chatLabel,
      sessionId,
      summary: `「${fresh.chatLabel}」桌面自动同步消息已被出站过滤器拦截`,
      ...(outDecision.reason ? { detail: outDecision.reason } : {}),
    });
    return;
  }

  let effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
  let effectiveMarkdown = outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;

  const extBefore = await runExtBeforeSend(port, {
    fresh,
    sessionId,
    source: "desktop_sync",
    text: effectiveBody,
    markdown: effectiveMarkdown,
    origin: {
      scopeKey: fresh.scopeKey,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    },
    dropLabel: "桌面自动同步消息",
  });
  if (extBefore.dropped) return;
  effectiveBody = extBefore.text;
  effectiveMarkdown = extBefore.markdown;

  if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) return;

  const checked = verifySendChecked({
    fresh,
    deliveryRecord,
    currentFingerprint: port.computeAccountFingerprint(fresh),
    nowMs: port.now(),
    contextLabel: "桌面自动同步",
  });
  if (!checked.ok) {
    port.transitionDelivery(deliveryRecord, checked.state, checked.reason);
    return;
  }

  const rawPieces = fresh.split ? splitReplyLines(effectiveBody) : [effectiveBody];
  const pieces = rawPieces.length > 0 ? rawPieces : [effectiveBody];
  const renamedDisplayOnly = fresh.chatLabel !== snapshot.chatLabel;

  for (const piece of pieces) {
    try {
      const receipt = await port.deliverOutbound({
        binding: fresh,
        chatId: parsed.chatId,
        threadId: parsed.threadId,
        text: piece,
        markdown: effectiveMarkdown,
        throwOnAmbiguousError: true,
        activitySummary: `桌面回复已自动同步至「${fresh.chatLabel}」`,
      });
      port.transitionDelivery(
        deliveryRecord,
        "delivered",
        renamedDisplayOnly
          ? `群显示名已变更为「${fresh.chatLabel}」，桌面回复已完成账号指纹与目标路径复核并自动同步投递。`
          : "桌面回复已完成账号指纹与目标路径复核并自动同步投递。",
        { receiptId: receipt.id, chatLabel: fresh.chatLabel },
      );
      port.dispatchAfterSend?.(receipt);
    } catch (err) {
      port.transitionDelivery(
        deliveryRecord,
        "uncertain",
        "桌面自动同步外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
        { chatLabel: fresh.chatLabel },
      );
      port.log(
        `[world] uncertain desktop output hook delivery paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
  }
}

/** Subscribes to `sessionId` events to broadcast desktop-originated replies when `syncDesktopOutput` is enabled. */
export function attachPersistentOutputHook(
  port: TurnDispatcherPort,
  sessionId: string,
): () => void {
  let disposed = false;
  let inCompaction = false;
  let sawRunning = false;
  const heldByBinding = new Map<
    string,
    { text: string; accountFingerprint: string; scopeKey: string; chatLabel: string }
  >();
  let sendChain: Promise<void> = Promise.resolve();

  const enqueue = (
    bindingName: string,
    body: string,
    snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
  ) => {
    sendChain = sendChain.then(async () => {
      if (disposed || !port.isOnline()) return;
      await deliverDesktopSyncMessage(port, sessionId, bindingName, body, snapshot);
    });
  };

  const unsub = port.channels.get(sessionId).subscribe((evt: WorldChannelEvent) => {
    if (disposed || !port.isOnline()) return;
    if ((port.activeInboundSessions.get(sessionId) ?? 0) > 0) return;

    let data: unknown;
    try {
      if (typeof evt.data !== "string") return;
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as { type?: string; state?: string };
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") {
          sawRunning = true;
          inCompaction = false;
          heldByBinding.clear();
        } else if (ev.state === "idle") {
          if (heldByBinding.size > 0) {
            const entries = [...heldByBinding.entries()];
            heldByBinding.clear();
            for (const [bindingName, held] of entries) enqueue(bindingName, held.text, held);
          }
          if (sawRunning) sawRunning = false;
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    const payload = msg.payload as { type?: string; role?: string; text?: string } | undefined;
    if (!payload || typeof payload !== "object") return;

    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") inCompaction = true;
      else if (payload.type === "compaction_end") inCompaction = false;
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type !== "text" || payload.role !== "assistant" || typeof payload.text !== "string") return;

    const body = toFallbackMarkdown(payload.text).trim();
    if (!body) return;

    const targetBindings = port.worldState
      .listBindings()
      .filter((b) => b.enabled && b.sessionId === sessionId && port.isDesktopOutputSyncEnabled(b));
    for (const binding of targetBindings) {
      const snapshot = {
        accountFingerprint: port.computeAccountFingerprint(binding),
        scopeKey: binding.scopeKey,
        chatLabel: binding.chatLabel,
      };
      if (binding.emit === "final") {
        heldByBinding.set(binding.name, { text: body, ...snapshot });
      } else {
        enqueue(binding.name, body, snapshot);
      }
    }
  });

  return () => {
    disposed = true;
    heldByBinding.clear();
    unsub();
  };
}
