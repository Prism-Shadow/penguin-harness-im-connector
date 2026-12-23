/**
 * Single Scope Row rendered inside `BotTreeSection`:
 * One clean Penguin `ListRow` with a 6px `Dot`, scope title, and one quiet state word.
 */
import { Dot } from "@prismshadow/penguin-ui";
import type {
  WorldDeliveryRecord,
  WorldOnMode,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { formatGitHubScopeDisplay } from "./scope-detail/scope-helpers";

export interface ScopeTreeRowProps {
  scope: WorldScopeNode;
  isolation: WorldScopeIsolationInfo;
  isPassThrough?: boolean;
  bindingOn?: WorldOnMode;
  latestDelivery?: WorldDeliveryRecord;
  selected: boolean;
  nestedTopic?: boolean;
  deleting?: boolean;
  onSelect: () => void;
  onDeleteDiscovered?: (scopeKey: string) => void | Promise<void>;
}

function resolveScopeRowState(
  scope: WorldScopeNode,
  passThrough: boolean,
  bindingOn?: WorldOnMode,
): { word: string; tone: "success" | "info" | "attention" | "neutral" } {
  if (scope.discovered || scope.boundSessionIds.length === 0) {
    return { word: "未绑定", tone: "attention" };
  }
  if (passThrough) {
    return { word: "直通 Worker", tone: "info" };
  }
  if (bindingOn === "off") {
    return { word: "静默", tone: "neutral" };
  }
  if (bindingOn === "all" || (!bindingOn && scope.capabilities.observeAll)) {
    return { word: "全量", tone: "success" };
  }
  if (bindingOn === "mention" || scope.capabilities.mentionOnly) {
    return { word: "仅 @", tone: "success" };
  }
  return { word: "静默", tone: "neutral" };
}

function resolveScopeRowTitle(scope: WorldScopeNode, nestedTopic: boolean): string {
  if (scope.platform === "github") {
    const gh = formatGitHubScopeDisplay(scope);
    if (nestedTopic) return gh.itemLabel || gh.repoDisplay;
    return gh.itemLabel ? `${gh.repoDisplay} · ${gh.itemLabel}` : gh.repoDisplay;
  }
  if (nestedTopic) return `# ${scope.topicLabel || "默认话题"}`;
  return scope.chatLabel;
}

export function ScopeTreeRow({
  scope,
  isPassThrough = false,
  bindingOn,
  selected,
  nestedTopic = false,
  deleting = false,
  onSelect,
  onDeleteDiscovered,
}: ScopeTreeRowProps) {
  const passThrough = Boolean(scope.isPassThrough || isPassThrough);
  const state = resolveScopeRowState(scope, passThrough, bindingOn);
  const title = resolveScopeRowTitle(scope, nestedTopic);
  const canDismiss = Boolean(
    scope.discovered && scope.boundSessionIds.length === 0 && onDeleteDiscovered,
  );

  return (
    <div className="group relative flex w-full items-center">
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        title={title}
        className={`flex w-full items-center gap-2 rounded-md py-1.5 text-left transition-colors duration-150 ${
          nestedTopic ? "pl-6 pr-2" : "pl-3 pr-2"
        } ${selected ? "bg-surface-muted font-medium text-fg" : "text-fg hover:bg-surface-muted/60"}`}
      >
        <Dot tone={state.tone} />
        <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
        <span
          className={`shrink-0 whitespace-nowrap text-xs text-fg-muted ${
            canDismiss
              ? "transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0"
              : ""
          }`}
        >
          {state.word}
        </span>
      </button>

      {canDismiss && (
        <button
          type="button"
          aria-label="清理未绑定空间"
          title="清理未绑定空间"
          disabled={deleting}
          onClick={(e) => {
            e.stopPropagation();
            void onDeleteDiscovered?.(scope.scopeKey);
          }}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-sm text-xs text-fg-muted opacity-0 transition-opacity duration-150 hover:bg-surface-muted hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-40"
        >
          ×
        </button>
      )}
    </div>
  );
}
