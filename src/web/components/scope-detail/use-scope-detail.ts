/**
 * Derived state and local history hooks for `WorldScopeDetailCard`.
 * Computes peer scopes, relay candidates, attached inbound/outbound filters,
 * cursor watermarks, and manages local history fetching/toggling/purging.
 */
import { useEffect, useMemo, useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldBindingRecord,
  type WorldCursorRecord,
  type WorldHookFilterRule,
  type WorldOverviewResponse,
  type WorldScopeMessagesResponse,
  type WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  getScopeMessages,
  purgeScopeMessages,
  setScopeHistoryPolicy,
  type CreateWorldBindingPayload,
} from "../../api";
import { friendlyWorldError, WORLD_PLATFORM_META } from "../../api-meta";
import { isScopePassThrough, resolveScopeIsolation } from "./scope-helpers";

/** Input options for `useScopeDetail`. */
export interface UseScopeDetailOptions {
  selectedScope: WorldScopeNode;
  overview: WorldOverviewResponse;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onSplitIndependent?: (
    scope: WorldScopeNode,
  ) => Promise<{ newSessionId?: string; summary?: string } | void>;
  onRefresh: () => Promise<void>;
}

/** Builds the deduplicated list of candidate target scopes for session relay. */
function buildRelayCandidates(
  overview: WorldOverviewResponse,
  currentScopeKey: string,
): Array<{ scopeKey: string; label: string }> {
  const seen = new Set<string>([currentScopeKey]);
  const out: Array<{ scopeKey: string; label: string }> = [];
  for (const peer of overview.scopes) {
    if (seen.has(peer.scopeKey)) continue;
    seen.add(peer.scopeKey);
    out.push({
      scopeKey: peer.scopeKey,
      label: `[${peer.platformLabel}] ${peer.chatLabel}${peer.topicLabel ? ` / ${peer.topicLabel}` : ""}`,
    });
  }
  for (const disc of overview.discoveredScopes ?? []) {
    if (seen.has(disc.scopeKey)) continue;
    seen.add(disc.scopeKey);
    const platLabel = WORLD_PLATFORM_META[disc.platform]?.badgeLabel ?? disc.platform;
    out.push({
      scopeKey: disc.scopeKey,
      label: `[${platLabel}] ${disc.chatLabel}${disc.topicLabel ? ` / ${disc.topicLabel}` : ""}（刚发现）`,
    });
  }
  return out;
}

/** Collects inbound and outbound hook filter names attached to a scope's bindings. */
function collectAttachedScopeFilters(
  scopeBindings: readonly WorldBindingRecord[],
  hookFilters: readonly WorldHookFilterRule[],
): { inbound: string[]; outbound: string[] } {
  const inbound = new Set<string>();
  const outbound = new Set<string>();
  const bindingNames = new Set<string>();
  for (const b of scopeBindings) {
    bindingNames.add(b.name);
    if (b.inboundFilter?.trim()) inbound.add(b.inboundFilter.trim());
    if (b.outboundFilter?.trim()) outbound.add(b.outboundFilter.trim());
  }
  for (const rule of hookFilters) {
    if (!rule.bindingName || !bindingNames.has(rule.bindingName)) continue;
    if (normalizeWorldHookFilterDirection(rule.direction) === "outbound") {
      outbound.add(rule.name);
    } else {
      inbound.add(rule.name);
    }
  }
  return { inbound: [...inbound], outbound: [...outbound] };
}

/** Loads, toggles, and purges locally cached message history for the selected scope. */
function useScopeHistory(
  selectedScope: WorldScopeNode,
  onRefresh: () => Promise<void>,
) {
  const [historyData, setHistoryData] = useState<WorldScopeMessagesResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setHistoryLoading(true);
    void getScopeMessages(selectedScope.scopeKey, { limit: 30 })
      .then((res) => {
        if (!cancelled) setHistoryData(res);
      })
      .catch(() => {
        if (!cancelled) setHistoryData(null);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedScope.scopeKey, selectedScope.capabilities.localHistoryCount]);

  const toggleHistory = async (scope: WorldScopeNode, retain: boolean) => {
    setHistoryBusy(true);
    try {
      await setScopeHistoryPolicy(scope.scopeKey, { retain });
      toastSuccess(retain ? "已开启本机聊天记录" : "已关闭本机聊天记录");
      await onRefresh();
      setHistoryData(await getScopeMessages(scope.scopeKey, { limit: 30 }));
    } catch (err) {
      toastError(friendlyWorldError(err, "更新本机记录开关失败，请稍后重试。"));
    } finally {
      setHistoryBusy(false);
    }
  };

  const handlePurge = async (scope: WorldScopeNode) => {
    setHistoryBusy(true);
    try {
      const res = await purgeScopeMessages(scope.scopeKey);
      toastSuccess(`已清空本机记录（共清理 ${res.deleted} 条）`);
      await onRefresh();
      setHistoryData(await getScopeMessages(scope.scopeKey, { limit: 30 }));
    } catch (err) {
      toastError(friendlyWorldError(err, "清空记录失败，请稍后重试。"));
    } finally {
      setHistoryBusy(false);
    }
  };

  return { historyData, historyLoading, historyBusy, toggleHistory, handlePurge };
}

/** Hook returning derived scope inspector metadata, local history state, and binding actions. */
export function useScopeDetail({
  selectedScope,
  overview,
  currentSessionId,
  availableSessions,
  onBindSession,
  onSplitIndependent,
  onRefresh,
}: UseScopeDetailOptions) {
  const [targetSessionId, setTargetSessionId] = useState<string>(currentSessionId);
  const [shareTargetKey, setShareTargetKey] = useState<string>("");
  const [splitFeedback, setSplitFeedback] = useState<{
    scopeKey: string;
    newSessionId?: string;
    summary: string;
  } | null>(null);

  const history = useScopeHistory(selectedScope, onRefresh);

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  const peerScopes = useMemo(
    () => overview.scopes.filter((s) => s.scopeKey !== selectedScope.scopeKey),
    [overview.scopes, selectedScope.scopeKey],
  );
  const relayCandidates = useMemo(
    () => buildRelayCandidates(overview, selectedScope.scopeKey),
    [overview, selectedScope.scopeKey],
  );
  const selectedIsolation = useMemo(
    () => resolveScopeIsolation(selectedScope, overview.bindings, overview.scopes),
    [overview.bindings, overview.scopes, selectedScope],
  );
  const selectedPassThrough = useMemo(
    () => isScopePassThrough(selectedScope, overview.bindings),
    [overview.bindings, selectedScope],
  );
  const selectedScopeBindings = useMemo(
    () => overview.bindings.filter((b) => b.scopeKey === selectedScope.scopeKey),
    [overview.bindings, selectedScope.scopeKey],
  );
  const attachedScopeFilters = useMemo(
    () => collectAttachedScopeFilters(selectedScopeBindings, overview.filters ?? []),
    [overview.filters, selectedScopeBindings],
  );
  const selectedCursors = useMemo<WorldCursorRecord[]>(() => {
    if (selectedScope.cursors && selectedScope.cursors.length > 0) return selectedScope.cursors;
    return (overview.cursors ?? []).filter((c) => c.scopeKey === selectedScope.scopeKey);
  }, [overview.cursors, selectedScope]);

  useEffect(() => {
    if (peerScopes.length === 0) {
      setShareTargetKey("");
      return;
    }
    if (!peerScopes.some((p) => p.scopeKey === shareTargetKey)) {
      setShareTargetKey(peerScopes[0]!.scopeKey);
    }
  }, [peerScopes, shareTargetKey]);

  useEffect(() => {
    setTargetSessionId(currentSessionId);
  }, [currentSessionId]);

  const handleAttachExisting = async (scope: WorldScopeNode, explicitSessionId?: string) => {
    await onBindSession({
      scopeKey: scope.scopeKey,
      sessionId: explicitSessionId || targetSessionId || currentSessionId,
      botId: scope.botId,
      platform: scope.platform,
      chatKind: scope.chatKind,
      chatLabel: scope.chatLabel,
      ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
      on: scope.capabilities.observeAll ? "all" : "mention",
      observe: false,
      back: scope.capabilities.proactiveSend ? "send" : "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: scope.capabilities.localHistoryEnabled,
    });
  };

  const handleSplitSelected = async (scope: WorldScopeNode) => {
    if (!onSplitIndependent) return;
    const res = await onSplitIndependent(scope);
    if (res && (res.newSessionId || res.summary)) {
      setSplitFeedback({
        scopeKey: scope.scopeKey,
        ...(res.newSessionId ? { newSessionId: res.newSessionId } : {}),
        summary: res.summary || "已为该群拆出独立对话，不再与其他群共享上下文。",
      });
    }
  };

  return {
    targetSessionId,
    setTargetSessionId,
    ...history,
    shareTargetKey,
    setShareTargetKey,
    splitFeedback,
    sessionTitleById,
    peerScopes,
    relayCandidates,
    selectedIsolation,
    selectedPassThrough,
    selectedScopeBindings,
    attachedScopeFilters,
    selectedCursors,
    handleAttachExisting,
    handleSplitSelected,
  };
}
