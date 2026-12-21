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
  onSelect: () => void;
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
  onSelect,
}: ScopeTreeRowProps) {
  const passThrough = Boolean(scope.isPassThrough || isPassThrough);
  const state = resolveScopeRowState(scope, passThrough, bindingOn);
  const title = resolveScopeRowTitle(scope, nestedTopic);

  return (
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
      <span className="shrink-0 whitespace-nowrap text-xs text-fg-muted">{state.word}</span>
    </button>
  );
}
