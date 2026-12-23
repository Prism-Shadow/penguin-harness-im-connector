/**
 * Pure scope display, isolation, and attachment helpers shared between
 * `WorldScopeDetailCard` and `WorldTreeView` (prevents circular imports).
 */
import type {
  WorldBindingRecord,
  WorldHistoryAttachment,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  getGitHubResourceBadgeMeta,
  parseGitHubScopeKey,
  type GitHubResourceBadgeMeta,
} from "../../api-meta";

export const PASS_THROUGH_TOOLTIP = "精确绑定优先于账号级 Router 默认会话，摘绑后自动回落";

export function formatGitHubScopeDisplay(scope: WorldScopeNode): {
  repoName: string;
  repoDisplay: string;
  itemLabel?: string;
  resourceBadge: GitHubResourceBadgeMeta | null;
} {
  const parsed = parseGitHubScopeKey(scope.scopeKey);
  const resourceBadge = getGitHubResourceBadgeMeta(scope.scopeKey);
  const rawChat = scope.chatLabel.replace(/^仓库\s+/, "").trim();
  const repoName = parsed?.repo || rawChat || scope.chatLabel;
  const repoDisplay = `仓库 ${repoName}`;
  const rawTopic = scope.topicLabel?.trim();
  let itemLabel: string | undefined;
  if (rawTopic) {
    if (rawTopic.startsWith("#")) {
      itemLabel = rawTopic;
    } else if (parsed?.itemNumber) {
      itemLabel = `#${parsed.itemNumber} ${rawTopic}`;
    } else {
      itemLabel = rawTopic;
    }
  } else if (parsed?.itemNumber) {
    itemLabel =
      parsed.resourceKind === "pr"
        ? `PR #${parsed.itemNumber}`
        : parsed.resourceKind === "discussion"
          ? `Discussion #${parsed.itemNumber}`
          : `Issue #${parsed.itemNumber}`;
  }
  return {
    repoName,
    repoDisplay,
    ...(itemLabel ? { itemLabel } : {}),
    resourceBadge,
  };
}

export function formatScopeHeaderTitle(scope: WorldScopeNode): string {
  if (scope.platform === "github") {
    const gh = formatGitHubScopeDisplay(scope);
    return gh.itemLabel ? `${gh.repoDisplay} → ${gh.itemLabel}` : gh.repoDisplay;
  }
  return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
}

export function resolveScopeIsolation(
  scope: WorldScopeNode,
  allBindings: readonly WorldBindingRecord[],
  allScopes: readonly WorldScopeNode[],
): WorldScopeIsolationInfo {
  if (scope.isolation) return scope.isolation;
  if (scope.boundSessionIds.length === 0) {
    return {
      mode: "unbound",
      label: "未绑定对话",
      summary: "暂未绑定 AI 对话，不会与其他群共享上下文。",
      sharedWith: [],
    };
  }
  const sessionSet = new Set(scope.boundSessionIds);
  const scopeMap = new Map(allScopes.map((s) => [s.scopeKey, s]));
  const seenPeers = new Set<string>();
  const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
  for (const b of allBindings) {
    if (b.scopeKey === scope.scopeKey || !sessionSet.has(b.sessionId)) continue;
    if (seenPeers.has(b.scopeKey)) continue;
    seenPeers.add(b.scopeKey);
    const peerScope = scopeMap.get(b.scopeKey);
    sharedWith.push({
      scopeKey: b.scopeKey,
      chatLabel: peerScope?.chatLabel ?? b.chatLabel,
      ...(peerScope?.topicLabel ?? b.topicLabel
        ? { topicLabel: peerScope?.topicLabel ?? b.topicLabel }
        : {}),
      platformLabel: peerScope?.platformLabel ?? b.platform,
    });
  }
  if (sharedWith.length > 0) {
    return {
      mode: "shared",
      label: `与 ${sharedWith.length} 个群共享上下文`,
      summary: "共享后两边互相能看到聊过的内容。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立对话（不串群）",
    summary: "这个群拥有独立 AI 记忆，不会与其他群互相串话。",
    sharedWith: [],
  };
}

export function formatIsolationBadge(
  iso: WorldScopeIsolationInfo,
): { text: string; tone: "success" | "attention" } | null {
  if (iso.mode === "independent") {
    return { text: "🔒 独立对话（不串群）", tone: "success" };
  }
  if (iso.mode === "shared") {
    if (iso.sharedWith.length > 0) {
      const names = iso.sharedWith
        .slice(0, 2)
        .map((p) => p.chatLabel)
        .join("、");
      const suffix = iso.sharedWith.length > 2 ? ` 等 ${iso.sharedWith.length} 个群` : "";
      return { text: `🔗 与「${names}${suffix}」共享上下文`, tone: "attention" };
    }
    return { text: "🔗 共享上下文", tone: "attention" };
  }
  return null;
}

export function isScopePassThrough(
  scope: WorldScopeNode,
  bindings: readonly WorldBindingRecord[],
): boolean {
  if (scope.isPassThrough) return true;
  return bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true);
}

export function formatAttachmentPill(att: WorldHistoryAttachment): string {
  if (att.kind === "image") {
    return att.fileName ? `🖼️ 图片 · ${att.fileName}` : "🖼️ 图片";
  }
  if (att.kind === "file") {
    return att.fileName ? `📎 文件 · ${att.fileName}` : "📎 文件";
  }
  if (att.kind === "voice") {
    return att.text ? `🎤 语音 · ${att.text}` : "🎤 语音";
  }
  return `📎 ${att.label || att.fileName || "附件"}`;
}
