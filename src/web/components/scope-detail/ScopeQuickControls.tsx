/**
 * Scope Quick Controls Subcomponent:
 * - Attached inbound/outbound script badges
 * - Quick binding toggles (on / back / retainHistory / allowProactiveTool / syncDesktopOutput)
 * - Stop current turn & inline session relay mini-form
 * - Auto-discovered unbound group action card
 */
import { useEffect, useState } from "react";
import { Badge, Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type { WorldBindingRecord, WorldScopeNode } from "../../../shared/vocabulary.js";
import { relayWorldSession, type PatchWorldBindingPayload } from "../../api";
import { friendlyWorldError } from "../../api-meta";
import {
  DiscoveredScopeBanner,
  InlineRelayForm,
  QuickBindingTogglesBar,
} from "./ScopeQuickControlParts";

/** Props for `ScopeQuickControls`. */
export interface ScopeQuickControlsProps {
  selectedScope: WorldScopeNode;
  primaryBinding?: WorldBindingRecord;
  attachedFilters: { inbound: readonly string[]; outbound: readonly string[] };
  relayCandidates: ReadonlyArray<{ scopeKey: string; label: string }>;
  currentSessionId: string;
  busy: boolean;
  stoppingKey: string | null;
  stopFeedback: { scopeKey: string; summary: string } | null;
  onDismissStopFeedback: () => void;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onPatchBinding?: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onAttachExisting: (scope: WorldScopeNode, explicitSessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

/** Manages inline session relay state and POST `/api/world/runtime/relay` invocation. */
function useScopeRelay(
  scopeKey: string,
  relayCandidates: ReadonlyArray<{ scopeKey: string; label: string }>,
  onRefresh: () => Promise<void>,
) {
  const [relayOpen, setRelayOpen] = useState(false);
  const [relayTargetKey, setRelayTargetKey] = useState("");
  const [relayCustomKey, setRelayCustomKey] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayFeedback, setRelayFeedback] = useState<{
    fromScopeKey: string;
    toScopeKey: string;
    sessionId?: string;
    summary: string;
  } | null>(null);

  useEffect(() => {
    if (relayCandidates.length === 0) {
      setRelayTargetKey("");
      return;
    }
    if (!relayCandidates.some((c) => c.scopeKey === relayTargetKey)) {
      setRelayTargetKey(relayCandidates[0]!.scopeKey);
    }
  }, [relayCandidates, relayTargetKey]);

  useEffect(() => {
    setRelayOpen(false);
    setRelayCustomKey("");
  }, [scopeKey]);

  const handleConfirmRelay = async () => {
    const toScopeKey = (relayCustomKey.trim() || relayTargetKey.trim()).trim();
    if (!toScopeKey) {
      toastError("请先选择或输入要接力的目标群。");
      return;
    }
    setRelayBusy(true);
    try {
      const res = await relayWorldSession(scopeKey, toScopeKey);
      if (!res.ok) {
        toastError(res.summary || "接力到其他群失败，请稍后重试。");
        return;
      }
      const summary = res.summary?.includes("原聊天记录留在源群")
        ? res.summary
        : `原聊天记录留在源群，AI 记忆已无缝衔接。${res.summary ? ` ${res.summary}` : ""}`;
      setRelayFeedback({
        fromScopeKey: scopeKey,
        toScopeKey,
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        summary,
      });
      setRelayOpen(false);
      setRelayCustomKey("");
      toastSuccess("原聊天记录留在源群，AI 记忆已无缝衔接");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "接力到其他群失败，请稍后重试。"));
    } finally {
      setRelayBusy(false);
    }
  };

  return {
    relayOpen, setRelayOpen, relayTargetKey, setRelayTargetKey,
    relayCustomKey, setRelayCustomKey, relayBusy, relayFeedback, setRelayFeedback,
    handleConfirmRelay,
  };
}

/** Renders quick control actions (stop turn, session relay, filter badges, binding switches) for a scope. */
export function ScopeQuickControls(props: ScopeQuickControlsProps) {
  const { selectedScope, primaryBinding, attachedFilters, relayCandidates, busy } = props;
  const relay = useScopeRelay(selectedScope.scopeKey, relayCandidates, props.onRefresh);
  const stopTargetKey = `${selectedScope.scopeKey}:${selectedScope.boundSessionIds[0] ?? ""}`;
  const showRelayFeedback =
    relay.relayFeedback &&
    (relay.relayFeedback.fromScopeKey === selectedScope.scopeKey ||
      relay.relayFeedback.toScopeKey === selectedScope.scopeKey);

  return (
    <>
      {selectedScope.boundSessionIds.length > 0 && (
        <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/35 px-2.5 py-2 text-xs">
          {(attachedFilters.inbound.length > 0 || attachedFilters.outbound.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-line/50 pb-1.5">
              <span className="text-[11px] font-medium text-fg-subtle">已挂脚本：</span>
              {attachedFilters.inbound.map((name) => (
                <Badge key={`in:${name}`} tone="info" size="sm">
                  被动接收脚本：{name}
                </Badge>
              ))}
              {attachedFilters.outbound.map((name) => (
                <Badge key={`out:${name}`} tone="attention" size="sm">
                  被动发送脚本：{name}
                </Badge>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[11px] font-medium text-fg-subtle">快捷控制</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || props.stoppingKey === stopTargetKey}
                onClick={() =>
                  void props.onStopTurn(selectedScope.scopeKey, selectedScope.boundSessionIds[0])
                }
              >
                {props.stoppingKey === stopTargetKey ? "停止中…" : "⏹ 停止当前轮"}
              </Button>
              <Button
                variant={relay.relayOpen ? "primary" : "secondary"}
                size="sm"
                aria-expanded={relay.relayOpen}
                disabled={busy || relay.relayBusy}
                onClick={() => relay.setRelayOpen((v) => !v)}
              >
                ↗ 接力到其他群
              </Button>
            </div>
          </div>

          {primaryBinding && props.onPatchBinding && (
            <QuickBindingTogglesBar
              binding={primaryBinding}
              busy={busy}
              onPatchBinding={props.onPatchBinding}
            />
          )}

          {props.stopFeedback && props.stopFeedback.scopeKey === selectedScope.scopeKey && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5 text-[11px] text-fg">
              <span>{props.stopFeedback.summary}</span>
              <button
                type="button"
                onClick={props.onDismissStopFeedback}
                className="rounded px-1.5 py-0.5 text-[10px] text-fg-muted hover:bg-surface-subtle hover:text-fg"
              >
                知道了
              </button>
            </div>
          )}

          {showRelayFeedback && relay.relayFeedback && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-fg">
              <span className="min-w-0 flex-1">{relay.relayFeedback.summary}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {relay.relayFeedback.sessionId && props.onOpenSession && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => props.onOpenSession!(relay.relayFeedback!.sessionId!)}
                  >
                    打开对话 →
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => relay.setRelayFeedback(null)}>
                  知道了
                </Button>
              </div>
            </div>
          )}

          {relay.relayOpen && (
            <InlineRelayForm
              relayCandidates={relayCandidates}
              relayTargetKey={relay.relayTargetKey}
              relayCustomKey={relay.relayCustomKey}
              busy={busy}
              relayBusy={relay.relayBusy}
              onSelectTarget={relay.setRelayTargetKey}
              onChangeCustomKey={relay.setRelayCustomKey}
              onCancel={() => {
                relay.setRelayOpen(false);
                relay.setRelayCustomKey("");
              }}
              onConfirm={() => void relay.handleConfirmRelay()}
            />
          )}
        </div>
      )}

      {selectedScope.discovered && (
        <DiscoveredScopeBanner
          selectedScope={selectedScope}
          currentSessionId={props.currentSessionId}
          busy={busy}
          onCreateSessionAndBind={props.onCreateSessionAndBind}
          onAttachExisting={props.onAttachExisting}
        />
      )}
    </>
  );
}
