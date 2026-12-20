/**
 * Derived state and local history hooks for `WorldScopeDetailCard`.
 */
import { useEffect, useMemo, useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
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
  const [historyData, setHistoryData] = useState<WorldScopeMessagesResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [shareTargetKey, setShareTargetKey] = useState<string>("");
  const [splitFeedback, setSplitFeedback] = useState<{
    scopeKey: string;
    newSessionId?: string;
    summary: string;
  } | null>(null);

  const hookFilters: WorldHookFilterRule[] = overview.filters ?? [];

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

  const relayCandidates = useMemo(() => {
    const seen = new Set<string>([selectedScope.scopeKey]);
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
  }, [overview.discoveredScopes, overview.scopes, selectedScope.scopeKey]);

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
  const attachedScopeFilters = useMemo(() => {
    const inbound = new Set<string>();
    const outbound = new Set<string>();
    const bindingNames = new Set<string>();
    for (const b of selectedScopeBindings) {
      bindingNames.add(b.name);
      if (b.inboundFilter?.trim()) inbound.add(b.inboundFilter.trim());
      if (b.outboundFilter?.trim()) outbound.add(b.outboundFilter.trim());
    }
    for (const rule of hookFilters) {
      if (rule.bindingName && bindingNames.has(rule.bindingName)) {
        if (normalizeWorldHookFilterDirection(rule.direction) === "outbound") {
          outbound.add(rule.name);
        } else {
          inbound.add(rule.name);
        }
      }
    }
    return { inbound: [...inbound], outbound: [...outbound] };
  }, [hookFilters, selectedScopeBindings]);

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
    historyData,
    historyLoading,
    historyBusy,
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
    toggleHistory,
    handlePurge,
    handleAttachExisting,
    handleSplitSelected,
  };
}
