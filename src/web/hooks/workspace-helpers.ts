/**
 * Pure helper utilities for `useWorldWorkspace` (approval outcome parsing and guide persistence).
 */
import type {
  WorldApprovalEffect,
  WorldApprovalKind,
  WorldOverviewResponse,
} from "../../shared/vocabulary.js";

const GUIDE_STORAGE_KEY = "penguin.world.guide.dismissed";
export const WORLD_FOCUS_SCOPE_EVENT = "world:focus-scope";
let pendingFocusScopeKey: string | null = null;

/** Requests the World panel to focus a specific `scopeKey` (immediately or on next mount). */
export function focusWorldPanelScope(scopeKey: string | null | undefined): void {
  const trimmed = scopeKey?.trim() || "";
  if (!trimmed) return;
  pendingFocusScopeKey = trimmed;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORLD_FOCUS_SCOPE_EVENT, { detail: trimmed }));
  }
}

/** Consumes any pending `focusWorldPanelScope` request. */
export function consumePendingFocusScope(): string | null {
  const val = pendingFocusScopeKey;
  pendingFocusScopeKey = null;
  return val;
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
