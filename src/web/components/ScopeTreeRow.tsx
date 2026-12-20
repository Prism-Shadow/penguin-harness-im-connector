/**
 * Single Scope Row rendered inside `WorldTreeView` (flat or nested topic).
 */
import { Badge } from "@prismshadow/penguin-ui";
import type {
  WorldDeliveryRecord,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { COMPATIBILITY_BADGE_META, DELIVERY_BADGE_META } from "../api-meta";
import {
  formatGitHubScopeDisplay,
  formatIsolationBadge,
  PASS_THROUGH_TOOLTIP,
} from "./scope-detail/scope-helpers";

export interface ScopeTreeRowProps {
  scope: WorldScopeNode;
  isolation: WorldScopeIsolationInfo;
  isPassThrough?: boolean;
  latestDelivery?: WorldDeliveryRecord;
  selected: boolean;
  nestedTopic?: boolean;
  onSelect: () => void;
}

export function ScopeTreeRow({
  scope,
  isolation,
  isPassThrough = false,
  latestDelivery,
  selected,
  nestedTopic = false,
  onSelect,
}: ScopeTreeRowProps) {
  const cap = scope.capabilities;
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = scope.compatibility;
  const isoBadge = formatIsolationBadge(isolation);
  const passThrough = Boolean(scope.isPassThrough || isPassThrough);
  const ghDisplay = scope.platform === "github" ? formatGitHubScopeDisplay(scope) : null;
  const ghBadge = ghDisplay?.resourceBadge ?? null;

  const rowTitle = (() => {
    if (ghDisplay) {
      if (nestedTopic) return ghDisplay.itemLabel || ghDisplay.repoDisplay;
      return ghDisplay.itemLabel
        ? `${ghDisplay.repoDisplay} → ${ghDisplay.itemLabel}`
        : ghDisplay.repoDisplay;
    }
    if (nestedTopic) return `# ${scope.topicLabel || "默认话题"}`;
    return `${scope.chatKind === "private" ? "私聊" : "群聊"} · ${scope.chatLabel}`;
  })();

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
        selected
          ? "border-accent bg-accent/8"
          : scope.discovered
            ? "border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10"
            : "border-line/70 bg-surface hover:bg-surface-subtle/80"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {ghBadge && (
            <Badge tone={ghBadge.tone} size="sm">
              {ghBadge.label}
            </Badge>
          )}
          <span className="truncate text-xs font-medium text-fg">{rowTitle}</span>
        </div>
        {scope.discovered ? (
          <Badge tone="attention" variant="solid" size="sm">
            刚发现 · 待绑定
          </Badge>
        ) : (
          <span className="shrink-0 text-[11px] text-fg-muted">{scope.statusLabel}</span>
        )}
      </div>

      {scope.discovered && scope.firstMessagePreview && (
        <div className="mt-1 truncate text-[11px] text-fg-subtle">
          最新消息：「{scope.firstMessagePreview}」
        </div>
      )}

      <div className="mt-1.5 flex flex-wrap gap-1">
        {isoBadge && (
          <Badge tone={isoBadge.tone} size="sm">
            {isoBadge.text}
          </Badge>
        )}
        {passThrough && (
          <span title={PASS_THROUGH_TOOLTIP}>
            <Badge tone="info" size="sm">
              🎯 精确直通 (Pass-Through)
            </Badge>
          </span>
        )}
        <Badge tone={cap.observeAll ? "info" : "neutral"} size="sm">
          {cap.observeAll ? "每句都看" : "仅被 @"}
        </Badge>
        <Badge tone={cap.proactiveSend ? "success" : "neutral"} size="sm">
          {cap.proactiveSend ? "可主动发消息" : "回复原消息"}
        </Badge>
        {compat && compat.status !== "compatible" && (
          <Badge tone={COMPATIBILITY_BADGE_META[compat.status].tone} size="sm">
            {COMPATIBILITY_BADGE_META[compat.status].label}
          </Badge>
        )}
        {deliveryMeta && (
          <Badge tone={deliveryMeta.tone} size="sm">
            {deliveryMeta.label}
          </Badge>
        )}
      </div>
    </button>
  );
}
