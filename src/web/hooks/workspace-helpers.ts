/**
 * Pure helper utilities for `useWorldWorkspace` (approval outcome parsing and guide persistence).
 */
import type {
  WorldApprovalEffect,
  WorldApprovalKind,
  WorldBotInfo,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../shared/vocabulary.js";

const GUIDE_STORAGE_KEY = "penguin.world.guide.dismissed";
export const WORLD_FOCUS_SCOPE_EVENT = "world:focus-scope";
let pendingFocusScope: { scopeKey: string | null } | null = null;
let pendingDockOpen: { sessionId: string; scopeKey: string | null; expiresAt: number } | null =
  null;

/** Requests the World panel to focus a specific `scopeKey` (or `null` for unbound session view). */
export function focusWorldPanelScope(scopeKey: string | null | undefined): void {
  const normalized = scopeKey?.trim() || null;
  pendingFocusScope = { scopeKey: normalized };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORLD_FOCUS_SCOPE_EVENT, { detail: normalized }));
  }
}

/** Consumes any pending `focusWorldPanelScope` request (returns `undefined` if none queued). */
export function consumePendingFocusScope(): { scopeKey: string | null } | undefined {
  const val = pendingFocusScope;
  pendingFocusScope = null;
  return val ?? undefined;
}

/** Queues opening the World dock panel as soon as the router switches to `sessionId`. */
export function queueOpenWorldDockForSession(
  sessionId: string,
  scopeKey: string | null | undefined,
): void {
  const sid = sessionId.trim();
  if (!sid) return;
  pendingDockOpen = {
    sessionId: sid,
    scopeKey: scopeKey?.trim() || null,
    expiresAt: Date.now() + 6_000,
  };
}

/** Consumes a matching pending dock-open request when `DockScope` switches to `sessionId`. */
export function consumePendingDockOpenForSession(
  sessionId: string,
): { scopeKey: string | null } | null {
  if (!pendingDockOpen) return null;
  if (Date.now() > pendingDockOpen.expiresAt) {
    pendingDockOpen = null;
    return null;
  }
  if (pendingDockOpen.sessionId !== sessionId) return null;
  const { scopeKey } = pendingDockOpen;
  pendingDockOpen = null;
  return { scopeKey };
}

/**
 * Resolves the primary World `scopeKey` bound to `sessionId`, preferring active bindings
 * whose scope is present in `overview.scopes`.
 */
export function resolveScopeKeyForSession(
  overview: WorldOverviewResponse | null,
  sessionId: string | null | undefined,
): string | null {
  const sid = sessionId?.trim() ?? "";
  if (!overview || !sid) return null;
  const scopeKeys = new Set(overview.scopes.map((s) => s.scopeKey));
  const activeBinding = overview.bindings.find(
    (b) => b.sessionId === sid && b.enabled && b.on !== "off" && scopeKeys.has(b.scopeKey),
  );
  if (activeBinding) return activeBinding.scopeKey;
  const anyBinding = overview.bindings.find(
    (b) => b.sessionId === sid && scopeKeys.has(b.scopeKey),
  );
  if (anyBinding) return anyBinding.scopeKey;
  const directScope = overview.scopes.find((s) => s.boundSessionIds.includes(sid));
  return directScope?.scopeKey ?? null;
}

function parseIsoTimeMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function isRawNumericLabel(label: string): boolean {
  return /^\d{10,}$/.test(label.trim());
}

/**
 * Selects unbound scopes belonging to currently ONLINE bots, sorted by most-recent
 * activity (`lastSeenAt` descending, then discovered/human-readable labels first).
 */
export function selectRecommendedUnboundScopes(
  overview: WorldOverviewResponse | null,
  rawQuery = "",
): WorldScopeNode[] {
  if (!overview) return [];
  const onlineBots = new Set(
    overview.bots
      .filter((b) => b.transportState === "connected" || b.state === "connected")
      .map((b) => `${b.platform}:${b.botId}`),
  );
  const q = rawQuery.trim().toLowerCase();
  const candidates = overview.scopes.filter((s) => {
    if (s.boundSessionIds.length > 0) return false;
    if (onlineBots.size > 0 && !onlineBots.has(`${s.platform}:${s.botId}`)) return false;
    if (!q) return true;
    return `${s.chatLabel} ${s.topicLabel ?? ""} ${s.platformLabel} ${s.scopeKey}`
      .toLowerCase()
      .includes(q);
  });
  return [...candidates].sort((a, b) => {
    const timeDiff = parseIsoTimeMs(b.lastSeenAt) - parseIsoTimeMs(a.lastSeenAt);
    if (timeDiff !== 0) return timeDiff;
    const rawA = isRawNumericLabel(a.chatLabel) ? 1 : 0;
    const rawB = isRawNumericLabel(b.chatLabel) ? 1 : 0;
    if (rawA !== rawB) return rawA - rawB;
    return a.chatLabel.localeCompare(b.chatLabel, "zh-Hans-CN");
  });
}

/** Counts unique sessions bound under `bot` (for bot-level global impact disclosure). */
export function countBotBoundSessions(
  bot: WorldBotInfo,
  overview: WorldOverviewResponse,
): number {
  const sessions = new Set<string>();
  if (bot.accountSessionId) sessions.add(bot.accountSessionId);
  for (const b of overview.bindings ?? []) {
    if (b.platform === bot.platform && b.botId === bot.botId && b.sessionId) {
      sessions.add(b.sessionId);
    }
  }
  for (const s of overview.scopes ?? []) {
    if (s.platform === bot.platform && s.botId === bot.botId) {
      for (const sid of s.boundSessionIds) sessions.add(sid);
    }
  }
  return sessions.size;
}
const GITHUB_MERGE_PERMISSION_HINT =
  "请前往 GitHub App 设置 → Permissions & events → Repository permissions，将「Contents」设为「Read and write」（并确保「Pull requests」为「Read and write」），保存并在安装页面同意新权限后再试。";

export function extractMergedSha(effect?: WorldApprovalEffect): string | undefined {
  if (!effect) return undefined;
  const raw = effect as unknown as Record<string, unknown>;
  for (const key of ["sha", "mergedSha", "commitSha"]) {
    const val = raw[key];
    if (typeof val === "string" && /^[0-9a-f]{7,40}$/i.test(val.trim())) {
      return val.trim();
    }
  }
  if (
    effect.kind === "github_pr_merge" &&
    typeof effect.receiptId === "string" &&
    /^[0-9a-f]{7,40}$/i.test(effect.receiptId.trim())
  ) {
    return effect.receiptId.trim();
  }
  if (typeof effect.summary === "string") {
    const labeled = /\b(?:sha|commit)\s*[:=：]?\s*`?([0-9a-f]{7,40})`?/i.exec(effect.summary);
    if (labeled?.[1]) return labeled[1];
    const ticked = /`([0-9a-f]{7,40})`/i.exec(effect.summary);
    if (ticked?.[1]) return ticked[1];
  }
  return undefined;
}

export function resolveGitHubMergePermissionHint(
  kind: WorldApprovalKind | undefined,
  applied: boolean,
  summary: string,
): string | undefined {
  if (kind !== "github_pr_merge" || applied) return undefined;
  if (/403|forbidden|not accessible|contents|permission|权限/i.test(summary)) {
    return GITHUB_MERGE_PERMISSION_HINT;
  }
  return undefined;
}

export function readGuideDismissed(): boolean {
  try {
    return (
      typeof window !== "undefined" && window.localStorage?.getItem(GUIDE_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

export function writeGuideDismissed(dismissed: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (dismissed) window.localStorage.setItem(GUIDE_STORAGE_KEY, "1");
    else window.localStorage.removeItem(GUIDE_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}
