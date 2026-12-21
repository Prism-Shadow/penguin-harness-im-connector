/**
 * Pinned top section in both Simple View and Advanced View left panes:
 * Surfaces every external IM scope bound to the active chat session right at the top
 * (so users never have to hunt across multiple bot groups to see what THIS conversation
 * is connected to), followed by a quiet "全部机器人" boundary before the full tree.
 */
import { Count, Dot, GlyphIcon, ICONS } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { WorldPlatformIcon, WorldReplyModeIcon } from "./WorldPlatformIcon";
import {
  findSimplePrimaryBinding,
  formatPlainScopeStatus,
  formatSimpleScopeRowTitle,
} from "./WorldSimpleIntents";
import { formatScopeHeaderTitle } from "./scope-detail/scope-helpers";

/** Returns all scopes bound to `sessionId` (active bindings first), optionally filtered by `query`. */
export function findScopesForSession(
  overview: WorldOverviewResponse,
  sessionId: string | undefined,
  query = "",
): WorldScopeNode[] {
  const sid = sessionId?.trim() ?? "";
  if (!sid) return [];
  const bindingByScope = new Map<string, WorldBindingRecord>();
  for (const b of overview.bindings ?? []) {
    if (b.sessionId !== sid) continue;
    const prev = bindingByScope.get(b.scopeKey);
    if (!prev || (!prev.enabled && b.enabled)) bindingByScope.set(b.scopeKey, b);
  }
  const matched = (overview.scopes ?? []).filter(
    (s) => bindingByScope.has(s.scopeKey) || s.boundSessionIds.includes(sid),
  );
  matched.sort((a, b) => {
    const ba = bindingByScope.get(a.scopeKey);
    const bb = bindingByScope.get(b.scopeKey);
    const scoreA = ba && ba.enabled && ba.on !== "off" ? 0 : 1;
    const scoreB = bb && bb.enabled && bb.on !== "off" ? 0 : 1;
    return scoreA - scoreB;
  });
  const q = query.trim().toLowerCase();
  if (!q) return matched;
  return matched.filter((s) =>
    `${s.chatLabel} ${s.topicLabel ?? ""} ${s.platformLabel} ${s.scopeKey}`
      .toLowerCase()
      .includes(q),
  );
}

function resolveAdvancedStatusWord(
  scope: WorldScopeNode,
  binding: WorldBindingRecord | undefined,
): string {
  if (binding) {
    if (!binding.enabled || binding.on === "off") return "已暂停";
    return binding.on === "all" ? "全量" : "仅 @";
  }
  return scope.capabilities.observeAll ? "全量" : "仅 @";
}

export interface CurrentSessionScopesSectionProps {
  overview: WorldOverviewResponse;
  currentSessionId?: string;
  selectedScopeKey: string | null;
  showingUnbound?: boolean;
  searchQuery?: string;
  variant: "simple" | "advanced";
  onSelectScope: (scopeKey: string) => void;
  onSelectUnbound?: () => void;
}

export function CurrentSessionScopesSection({
  overview,
  currentSessionId,
  selectedScopeKey,
  showingUnbound = false,
  searchQuery = "",
  variant,
  onSelectScope,
  onSelectUnbound,
}: CurrentSessionScopesSectionProps) {
  const sid = currentSessionId?.trim() ?? "";
  if (!sid) return null;

  const boundScopes = findScopesForSession(overview, sid, searchQuery);
  const allBoundCount = searchQuery.trim()
    ? findScopesForSession(overview, sid, "").length
    : boundScopes.length;

  return (
    <div data-testid="world-current-session-section">
      <div className="border-b border-line bg-surface-muted/35">
        <div className="flex items-center justify-between gap-2 px-2.5 py-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
            <GlyphIcon d={ICONS.paperPlane} size={12} className="text-fg-muted" />
            <span>当前对话</span>
          </span>
          {allBoundCount > 0 ? (
            <Count n={allBoundCount} />
          ) : (
            <span className="text-xs text-fg-muted">未绑定</span>
          )}
        </div>

        {boundScopes.length > 0 ? (
          <div className="border-t border-line-muted py-0.5">
            {boundScopes.map((scope) => {
              const primaryBinding = findSimplePrimaryBinding(
                overview.bindings.filter((b) => b.sessionId === sid),
                scope.scopeKey,
              ) ?? findSimplePrimaryBinding(overview.bindings, scope.scopeKey);
              const selected = !showingUnbound && selectedScopeKey === scope.scopeKey;
              const title = formatSimpleScopeRowTitle(scope);
              const fullTitle = formatScopeHeaderTitle(scope);
              const plainStatus = formatPlainScopeStatus(scope, primaryBinding);

              return (
                <button
                  key={scope.scopeKey}
                  type="button"
                  onClick={() => onSelectScope(scope.scopeKey)}
                  aria-current={selected ? "true" : undefined}
                  title={`${fullTitle} · ${plainStatus.label}`}
                  className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors duration-150 ${
                    selected
                      ? "bg-surface-muted font-medium text-fg"
                      : "text-fg hover:bg-surface-muted/60"
                  }`}
                >
                  <WorldPlatformIcon platform={scope.platform} size={15} showTitle={false} />
                  <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
                  {variant === "simple" ? (
                    <WorldReplyModeIcon kind={plainStatus.modeKind} label={plainStatus.label} />
                  ) : (
                    <span className="shrink-0 text-xs text-fg-muted">
                      {resolveAdvancedStatusWord(scope, primaryBinding)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : allBoundCount === 0 && onSelectUnbound ? (
          <div className="border-t border-line-muted py-0.5">
            <button
              type="button"
              onClick={onSelectUnbound}
              aria-current={showingUnbound ? "true" : undefined}
              className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors duration-150 ${
                showingUnbound
                  ? "bg-surface-muted font-medium text-fg"
                  : "text-fg-muted hover:bg-surface-muted/60 hover:text-fg"
              }`}
            >
              <Dot tone="neutral" size="xs" />
              <span className="min-w-0 flex-1 truncate text-xs">去绑定或让 AI 接入</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="border-b border-line-muted px-2.5 py-1.5 text-xs text-fg-muted">
        全部机器人
      </div>
    </div>
  );
}
