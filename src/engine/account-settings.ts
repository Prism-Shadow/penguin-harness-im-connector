/**
 * World Account Trust, Trusted Controllers & Security Settings.
 *
 * Responsibilities:
 * - 3-tier trusted controller resolution (`listBotControllers`, `isTrustedController`)
 * - Grant/revoke trusted controllers & recent speaker discovery
 * - Per-account security policy (`memberToolPolicy`), turn progress mode (`turnProgressMode`),
 *   and session granularity (`per_channel` vs `per_account`)
 *
 * Leaf domain module under `src/engine/`: imports ONLY `../storage/`, `../shared/`, and `./runtime-bridge.js`.
 */
import type { MessagingHistory, WorldState } from "../storage/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldMemberToolPolicy,
  normalizeWorldOfflineCatchUpMode,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldPlatform,
  type WorldRecentSpeakerRecord,
  type WorldSessionGranularity,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
} from "../shared/vocabulary.js";
import {
  WorldControllerError,
  type ActivityRecordInput,
} from "./runtime-bridge.js";

export interface AccountSettingsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
}

function findAccountOrThrow(worldState: WorldState, accountName: string): WorldAccountRecord {
  const account = worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  return account;
}

function patchAccountConfig(
  worldState: WorldState,
  account: WorldAccountRecord,
  configPatch: Record<string, unknown>,
): WorldAccountRecord {
  return worldState.upsertAccount({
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
    config: { ...account.config, ...configPatch },
  });
}

/** Lists deduplicated trusted controllers authorized for `(platform, botId)`. */
export function listBotControllers(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
): WorldTrustedControllerRecord[] {
  const seen = new Set<string>();
  const out: WorldTrustedControllerRecord[] = [];
  for (const acc of worldState.listAccounts().filter((a) => a.platform === platform && a.botId === botId)) {
    for (const rec of normalizeWorldControllers(acc.config.controllers)) {
      if (seen.has(rec.senderId)) continue;
      seen.add(rec.senderId);
      out.push(rec);
    }
  }
  return out;
}

/** Returns true when `senderId` is a trusted controller for `(platform, botId)`. */
export function isTrustedController(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
  senderId?: string,
): boolean {
  const id = senderId?.trim();
  return Boolean(id) && listBotControllers(worldState, platform, botId).some((c) => c.senderId === id);
}

/** Resolves effective untrusted member tool policy (per-account override or global default). */
export function getMemberToolPolicy(
  worldState: WorldState,
  platform?: WorldPlatform,
  botId?: string,
): WorldMemberToolPolicy {
  const globalDefault = worldState.getGlobalSettings().defaultMemberToolPolicy;
  if (!platform || !botId) return globalDefault;
  const acc = worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId);
  const explicit = acc?.config?.memberToolPolicy;
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return normalizeWorldMemberToolPolicy(explicit);
  }
  return globalDefault;
}

export function setAccountMemberToolPolicy(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  policy: WorldMemberToolPolicy,
): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldMemberToolPolicy(policy);
  const updated = patchAccountConfig(port.worldState, account, { memberToolPolicy: normalized });
  const labelMap: Record<WorldMemberToolPolicy, string> = {
    chat_only: "纯聊天最安全（禁止本机文件与终端）",
    web_readonly: "仅联网只读（允许联网检索与网页总结，禁止本机文件与终端）",
    workspace_readonly: "工作区只读 + 联网（禁止写入与任意终端）",
    inherit: "跟随电脑端权限",
  };
  port.recordActivity({
    kind: "approval",
    status: normalized === "inherit" ? "warning" : "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新普通群友电脑权限档位：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return { account: updated, memberToolPolicy: normalized };
}

export function getAccountTurnProgressMode(
  worldState: WorldState,
  platform?: WorldPlatform,
  botId?: string,
): WorldTurnProgressMode {
  if (!platform || !botId) return "reaction";
  const matching = worldState.listAccounts().filter((a) => a.platform === platform && a.botId === botId);
  const acc = matching.find((a) => a.enabled) ?? matching[0];
  return normalizeWorldTurnProgressMode(acc?.turnProgressMode ?? acc?.config?.turnProgressMode);
}

export function setAccountTurnProgressMode(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  mode: WorldTurnProgressMode,
): { account: WorldAccountRecord; turnProgressMode: WorldTurnProgressMode } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldTurnProgressMode(mode);
  const updated = patchAccountConfig(port.worldState, account, { turnProgressMode: normalized });
  const labelMap: Record<WorldTurnProgressMode, string> = {
    off: "关闭进度提示",
    reaction: "表情进度提示（👀 → ✅）",
    live_edit: "实时进度消息 + 停止按钮（Telegram/Discord/飞书）",
  };
  port.recordActivity({
    kind: "action",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新机器人进度反馈模式：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return { account: updated, turnProgressMode: normalized };
}

export function setAccountSecuritySettings(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  patch: { memberToolPolicy?: WorldMemberToolPolicy; turnProgressMode?: WorldTurnProgressMode },
): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy; turnProgressMode: WorldTurnProgressMode } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const nextPolicy =
    patch.memberToolPolicy !== undefined
      ? normalizeWorldMemberToolPolicy(patch.memberToolPolicy)
      : normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
  const nextProgress =
    patch.turnProgressMode !== undefined
      ? normalizeWorldTurnProgressMode(patch.turnProgressMode)
      : normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
  const updated = patchAccountConfig(port.worldState, account, {
    memberToolPolicy: nextPolicy,
    turnProgressMode: nextProgress,
  });
  port.recordActivity({
    kind: "approval",
    status: nextPolicy === "inherit" ? "warning" : "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新账号安全与反馈设置（权限=${nextPolicy}，进度反馈=${nextProgress}，${account.botLabel}）`,
  });
  return { account: updated, memberToolPolicy: nextPolicy, turnProgressMode: nextProgress };
}

export function setAccountSessionGranularity(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  granularity: WorldSessionGranularity,
): { account: WorldAccountRecord; sessionGranularity: WorldSessionGranularity; accountSessionId?: string } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldSessionGranularity(granularity);
  const updated = patchAccountConfig(port.worldState, account, { sessionGranularity: normalized });
  const labelMap: Record<WorldSessionGranularity, string> = {
    per_channel: "按群/频道独立建会话（默认隔离）",
    per_account: "整号共享单一对话（回复严格回原渠道）",
  };
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    ...(updated.accountSessionId ? { sessionId: updated.accountSessionId } : {}),
    summary: `已切换账号对话粒度：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return {
    account: updated,
    sessionGranularity: normalized,
    ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
  };
}

export function setAccountOfflineCatchUp(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  mode: WorldOfflineCatchUpMode,
): { account: WorldAccountRecord; offlineCatchUp: WorldOfflineCatchUpMode } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldOfflineCatchUpMode(mode) ?? "skip_to_now";
  const updated = patchAccountConfig(port.worldState, account, { offlineCatchUp: normalized });
  port.recordActivity({
    kind: "action",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新账号离线补拉策略：「${normalized}」（${account.botLabel}）`,
  });
  return { account: updated, offlineCatchUp: normalized };
}

/** Merges recent speakers from world state and bound local history (newest 30). */
export function listBotRecentSpeakers(
  port: Pick<AccountSettingsPort, "worldState" | "messagingHistory">,
  platform: WorldPlatform,
  botId: string,
): WorldRecentSpeakerRecord[] {
  const trustedIds = new Set(listBotControllers(port.worldState, platform, botId).map((c) => c.senderId));
  const merged = new Map<string, WorldRecentSpeakerRecord>();
  for (const sp of port.worldState.listRecentSpeakers({ platform, botId })) {
    merged.set(sp.senderId, { ...sp, isTrusted: trustedIds.has(sp.senderId) });
  }

  const seenScopes = new Set<string>();
  for (const b of port.worldState.listBindings().filter((b) => b.platform === platform && b.botId === botId)) {
    if (seenScopes.has(b.scopeKey)) continue;
    seenScopes.add(b.scopeKey);
    for (const msg of port.messagingHistory.query(b.scopeKey, { limit: 50 }).messages) {
      if (msg.direction !== "inbound") continue;
      const sid = msg.senderId?.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const seenIso = new Date(msg.createdAtMs).toISOString();
      const existing = merged.get(sid);
      if (!existing) {
        merged.set(sid, {
          platform,
          botId,
          senderId: sid,
          ...(msg.senderLabel?.trim() ? { senderLabel: msg.senderLabel.trim() } : {}),
          scopeKey: b.scopeKey,
          chatLabel: b.chatLabel,
          messageCount: 1,
          lastSeenAt: seenIso,
          isTrusted: trustedIds.has(sid),
        });
      } else {
        if (!existing.senderLabel && msg.senderLabel?.trim()) existing.senderLabel = msg.senderLabel.trim();
        if (seenIso > existing.lastSeenAt) {
          existing.lastSeenAt = seenIso;
          existing.scopeKey = b.scopeKey;
          existing.chatLabel = b.chatLabel;
        }
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, 30);
}

export function grantAccountController(
  port: Pick<AccountSettingsPort, "worldState" | "now" | "recordActivity">,
  accountName: string,
  input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string },
): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[] } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const senderId = input.senderId.trim();
  if (!senderId) {
    throw new WorldControllerError(400, "invalid_sender_id", "请提供有效的用户 ID（senderId）。");
  }
  const existing = normalizeWorldControllers(account.config.controllers);
  const prev = existing.find((c) => c.senderId === senderId);
  const label = input.label?.trim() || prev?.label;
  const sourceScopeKey = input.sourceScopeKey?.trim() || prev?.sourceScopeKey;
  const sourceChatLabel = input.sourceChatLabel?.trim() || prev?.sourceChatLabel;
  const nextRecord: WorldTrustedControllerRecord = {
    senderId,
    ...(label ? { label } : {}),
    ...(sourceScopeKey ? { sourceScopeKey } : {}),
    ...(sourceChatLabel ? { sourceChatLabel } : {}),
    grantedAt: prev?.grantedAt || new Date(port.now()).toISOString(),
  };
  const nextControllers = [...existing.filter((c) => c.senderId !== senderId), nextRecord];
  const updated = patchAccountConfig(port.worldState, account, { controllers: nextControllers });
  const displayName = label ? `${label} (${senderId.slice(0, 12)})` : senderId.slice(0, 16);
  port.recordActivity({
    kind: "approval",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已授予「${displayName}」可信主人权限（${account.botLabel}）`,
    detail: "该账号现在可在群内 /new 重开对话、调整单群安全规则，并在私聊中 /confirm 确认审批。",
  });
  return { account: updated, controllers: nextControllers };
}

export function revokeAccountController(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  senderId: string,
): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[]; removed: boolean } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const targetId = senderId.trim();
  const existing = normalizeWorldControllers(account.config.controllers);
  const removedEntry = existing.find((c) => c.senderId === targetId);
  const nextControllers = existing.filter((c) => c.senderId !== targetId);
  const removed = nextControllers.length !== existing.length;
  const updated = patchAccountConfig(port.worldState, account, { controllers: nextControllers });
  if (removed) {
    const displayName = removedEntry?.label
      ? `${removedEntry.label} (${targetId.slice(0, 12)})`
      : targetId.slice(0, 16);
    port.recordActivity({
      kind: "approval",
      status: "warning",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已撤销「${displayName}」的可信主人权限（${account.botLabel}）`,
      detail: "撤权立即生效：该账号后续将按普通成员处理，无法再直接重开群会话或确认审批。",
    });
  }
  return { account: updated, controllers: nextControllers, removed };
}
