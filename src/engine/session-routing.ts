/**
 * World Scope Discovery, Owner Group-Join Notification & Auto-Session Routing — Layer 0c.
 *
 * Responsibilities:
 * - Recording newly discovered unbound scopes (`tryRecordDiscoveredScope`)
 * - Private owner alert when a bot joins a new group under `discover_only` (`notifyTrustedOwnerOfNewGroup`)
 * - Concurrency-safe shared-account & per-channel auto-session creation (`tryAutoSession`)
 * - In-place session rotation (`createRotatedSession`)
 *
 * Strict DAG: imports ONLY `./delivery-checked.js` and `./frame-normalizers.js`.
 */
import type { MessagingHistory, WorldState } from "../storage/index.js";
import {
  normalizeWorldGroupJoinPolicy,
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldBindingRecord,
  type WorldDiscoveredScope,
  type WorldPlatform,
  type WorldTrustedControllerRecord,
} from "../shared/vocabulary.js";
import {
  DEFAULT_WHITELIST_HINT,
  prioritizeExactPassThroughBindings,
  type DeliveryPort,
  type MountedReceiverEntry,
  type TransportStatusPort,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldSessionLookup,
  type WorldSessionRecord,
} from "./delivery-checked.js";
import {
  asNonEmptyString,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  type NormalizedFrame,
} from "./frame-normalizers.js";

export interface DiscoveryPort {
  worldState: WorldState;
  mounted: Map<string, MountedReceiverEntry>;
  listBotControllers: (platform: WorldPlatform, botId: string) => WorldTrustedControllerRecord[];
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
  isSensitiveOrControlText?: (text: string) => boolean;
}

export interface AutoSessionPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  inFlightAutoSessions: Map<string, Promise<WorldBindingRecord | null>>;
  inFlightAccountSessions: Map<string, Promise<string | null>>;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  sync: () => void;
}

/** Combined narrow delivery, discovery, and auto-session port union. */
export type RuntimeBridgeHost = DeliveryPort & TransportStatusPort & DiscoveryPort & AutoSessionPort;

/** Persists a newly observed unbound scope when the bot account or receiver is known. */
export function tryRecordDiscoveredScope(
  port: DiscoveryPort,
  scopeKey: string,
  frame: NormalizedFrame,
  nowMs: number,
): WorldDiscoveredScope | null {
  const accounts = port.worldState.listAccounts();
  const matchingAccount = accounts.find(
    (a) =>
      a.enabled &&
      a.platform === frame.platform &&
      (a.botId === frame.botId || frame.botId === "default"),
  );
  const hasExistingBotBinding = port.worldState
    .listBindings()
    .some((b) => b.platform === frame.platform && b.botId === frame.botId);
  const hasMountedReceiver = port.mounted.has(`${frame.platform}:${frame.botId}`);

  if (!matchingAccount && !hasExistingBotBinding && !hasMountedReceiver) {
    return null;
  }

  const effectiveBotId = matchingAccount?.botId ?? frame.botId;
  const rawPreview = frame.text.trim();
  const safePreview =
    rawPreview !== ""
      ? port.isSensitiveOrControlText?.(rawPreview)
        ? "（已隐藏敏感或控制消息）"
        : rawPreview.slice(0, 120)
      : frame.historyAttachments[0]
        ? `[${frame.historyAttachments[0].label}]`
        : undefined;

  return port.worldState.upsertDiscoveredScope({
    scopeKey,
    platform: frame.platform,
    botId: effectiveBotId,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    senderId: frame.senderLabel || frame.senderId,
    ...(safePreview ? { firstMessagePreview: safePreview } : {}),
    whitelistHint: DEFAULT_WHITELIST_HINT,
    seenAt: new Date(nowMs).toISOString(),
  });
}

function resolveOwnerPrivateScopeKey(
  port: DiscoveryPort,
  account: WorldAccountRecord,
  owner: WorldTrustedControllerRecord,
): string | undefined {
  if (owner.sourceScopeKey) {
    const parsedSource = parseScopeKey(owner.sourceScopeKey, account.platform, account.botId);
    if (parsedSource.chatKind === "private") {
      return owner.sourceScopeKey;
    }
  }
  const existingPrivate = port.worldState
    .listBindings()
    .find(
      (b) =>
        b.enabled &&
        b.platform === account.platform &&
        b.botId === account.botId &&
        b.chatKind === "private" &&
        b.scopeKey.endsWith(`/${owner.senderId}`),
    );
  if (existingPrivate) return existingPrivate.scopeKey;
  if (owner.senderId.trim()) {
    return `${account.platform}/${account.botId}/private/${owner.senderId.trim()}`;
  }
  return undefined;
}

/** Sends a best-effort private notification to the primary trusted owner when joining a new group. */
export async function notifyTrustedOwnerOfNewGroup(
  port: DiscoveryPort,
  discovered: WorldDiscoveredScope,
  frame: NormalizedFrame,
): Promise<void> {
  const accounts = port.worldState.listAccounts();
  const account =
    accounts.find(
      (a) =>
        a.enabled &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    ) ??
    accounts.find(
      (a) => a.platform === frame.platform && (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return;
  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (groupJoinPolicy !== "discover_only") return;

  const controllers = port.listBotControllers(account.platform, account.botId);
  if (controllers.length === 0) return;

  const ownerPrivateScopeKey = resolveOwnerPrivateScopeKey(port, account, controllers[0]!);
  if (!ownerPrivateScopeKey) return;

  const text = `👋 机器人刚被拉进新群「${discovered.chatLabel}」（目前静默保护中，不会乱插嘴）。想让我在这个群怎么配合，直接回复一句即可设定规则。`;
  try {
    await port.sendProactiveMessage({
      scopeKey: ownerPrivateScopeKey,
      text,
      allowUnbound: true,
    });
  } catch {
    // Best-effort owner private notification
  }
}

async function resolveSharedAccountSession(
  port: AutoSessionPort,
  account: WorldAccountRecord,
  frame: NormalizedFrame,
  defaults: WorldDefaultProjectAgent | null | undefined,
  projectId: string,
  agentId: string,
): Promise<string | null> {
  const accountKey = `${account.platform}:${account.botId}`;
  const existingInFlight = port.inFlightAccountSessions.get(accountKey);
  if (existingInFlight) return existingInFlight;

  const freshAccount =
    port.worldState.listAccounts().find((a) => a.name === account.name) ?? account;
  const savedAccountSessionId =
    freshAccount.accountSessionId ?? asNonEmptyString(freshAccount.config.accountSessionId);
  const existingValid =
    savedAccountSessionId &&
    (!port.sessions || port.sessions.findById(savedAccountSessionId) !== null);
  if (existingValid) return savedAccountSessionId;

  if (!port.createSession) return null;
  const createSession = port.createSession;
  const work = (async (): Promise<string | null> => {
    const sharedTitle = `${PLATFORM_LABELS[frame.platform]} · ${freshAccount.botLabel}（整号共享对话）`;
    const created = await createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title: sharedTitle,
    });
    if (port.sessions?.updateTitle) {
      try {
        port.sessions.updateTitle(created.sessionId, sharedTitle);
      } catch {
        // non-blocking
      }
    }
    port.worldState.upsertAccount({
      name: freshAccount.name,
      platform: freshAccount.platform,
      botId: freshAccount.botId,
      botLabel: freshAccount.botLabel,
      agentId: freshAccount.agentId,
      autoSession: freshAccount.autoSession,
      defaultOn: freshAccount.defaultOn,
      defaultBack: freshAccount.defaultBack,
      retainHistory: freshAccount.retainHistory,
      enabled: freshAccount.enabled,
      config: {
        ...freshAccount.config,
        sessionGranularity: "per_account",
        accountSessionId: created.sessionId,
      },
    });
    return created.sessionId;
  })();

  port.inFlightAccountSessions.set(accountKey, work);
  try {
    return await work;
  } finally {
    if (port.inFlightAccountSessions.get(accountKey) === work) {
      port.inFlightAccountSessions.delete(accountKey);
    }
  }
}

async function createAutoSessionBinding(
  port: AutoSessionPort,
  scopeKey: string,
  frame: NormalizedFrame,
  account: WorldAccountRecord,
): Promise<WorldBindingRecord | null> {
  const defaults = await port.resolveDefaultProjectAgent?.(account.agentId);
  const projectId = defaults?.projectId ?? "default_project";
  const agentId = account.agentId || defaults?.agentId || "default_agent";
  const granularity = normalizeWorldSessionGranularity(
    account.sessionGranularity ?? account.config.sessionGranularity,
  );

  const alreadyBound = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(port.worldState, alreadyBound)[0]!;
  }

  let targetSessionId: string;
  if (granularity === "per_account") {
    const sharedId = await resolveSharedAccountSession(
      port,
      account,
      frame,
      defaults,
      projectId,
      agentId,
    );
    if (!sharedId) return null;
    targetSessionId = sharedId;
  } else {
    if (!port.createSession) return null;
    const title = `${PLATFORM_LABELS[frame.platform]} · ${frame.chatLabel}${frame.topicLabel ? ` / ${frame.topicLabel}` : ""}`;
    const created = await port.createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title,
    });
    if (port.sessions?.updateTitle) {
      try {
        port.sessions.updateTitle(created.sessionId, title);
      } catch {
        // non-blocking
      }
    }
    targetSessionId = created.sessionId;
  }

  const scopeDisambiguator =
    granularity === "per_account" || frame.threadId
      ? `-${sha256Hex(scopeKey).slice(0, 6)}`
      : "";
  const name = sanitizeSlug(
    `auto-${frame.platform}-${frame.chatId.slice(-8)}${scopeDisambiguator}-${targetSessionId.slice(-6)}`,
  );
  const binding = port.worldState.upsertBinding({
    name,
    scopeKey,
    sessionId: targetSessionId,
    botId: account.botId,
    platform: frame.platform,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    on: account.defaultOn,
    observe: false,
    back: account.defaultBack,
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: account.retainHistory,
    enabled: true,
  });
  if (account.retainHistory) {
    port.messagingHistory.setPolicy(scopeKey, { retain: true });
  }
  port.sync();
  return binding;
}

/** Auto-creates and binds a session for an inbound frame when account policy permits. */
export async function tryAutoSession(
  port: AutoSessionPort,
  scopeKey: string,
  frame: NormalizedFrame,
): Promise<WorldBindingRecord | null> {
  const existingInFlight = port.inFlightAutoSessions.get(scopeKey);
  if (existingInFlight) return existingInFlight;

  const alreadyBound = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(port.worldState, alreadyBound)[0]!;
  }

  const account = port.worldState
    .listAccounts()
    .find(
      (a) =>
        a.enabled &&
        a.autoSession &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return null;

  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (frame.chatKind === "group" && groupJoinPolicy === "discover_only") {
    return null;
  }

  const qualifies = frame.chatKind === "private" || frame.mentioned || account.defaultOn === "all";
  if (!qualifies) return null;

  const work = createAutoSessionBinding(port, scopeKey, frame, account);
  port.inFlightAutoSessions.set(scopeKey, work);
  try {
    return await work;
  } finally {
    if (port.inFlightAutoSessions.get(scopeKey) === work) {
      port.inFlightAutoSessions.delete(scopeKey);
    }
  }
}

/** Creates a fresh rotated session inheriting project/agent/model settings from an existing binding. */
export async function createRotatedSession(
  port: Pick<AutoSessionPort, "sessions" | "createSession" | "resolveDefaultProjectAgent">,
  binding: WorldBindingRecord,
  title: string,
  explicitBaseSessionId?: string,
): Promise<WorldSessionRecord> {
  if (!port.createSession) {
    throw new Error("WorldLiveController 未配置 createSession 能力，无法创建新会话。");
  }
  const baseId = explicitBaseSessionId ?? binding.sessionId;
  const existing = port.sessions?.findById(baseId) ?? null;
  const defaults = existing ? null : await port.resolveDefaultProjectAgent?.();
  const projectId = existing?.projectId ?? defaults?.projectId ?? "default_project";
  const agentId = existing?.agentId ?? defaults?.agentId ?? "default_agent";
  const provider = existing?.provider ?? defaults?.provider;
  const modelId = existing?.modelId ?? defaults?.modelId;
  const workspace = existing?.workspace ?? defaults?.workspace;

  const created = await port.createSession({
    projectId,
    agentId,
    ...(provider && modelId ? { provider, modelId } : {}),
    ...(workspace ? { workspace } : {}),
    title,
  });
  if (port.sessions?.updateTitle) {
    try {
      port.sessions.updateTitle(created.sessionId, title);
    } catch {
      // non-blocking
    }
  }
  return created;
}
