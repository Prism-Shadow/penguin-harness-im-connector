/**
 * Sections 1 & 2 of `WorldScopeDetailCard`:
 * - Section 1 · RuledSection("即刻操作"): Active Push (发消息 Drawer), Active Pull (看历史),
 *   Session Relay (转群接力), and Stop Current Turn (⏹ 停止)
 * - Section 2 · RuledSection("自动接发"): Passive inbound/outbound rules via SettingsGroup
 */
import { useEffect, useState } from "react";
import {
  Button,
  Dot,
  GlyphIcon,
  ICONS,
  RuledSection,
  SettingRow,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { relayWorldSession, type PatchWorldBindingPayload } from "../../api";
import { friendlyWorldError } from "../../api-meta";
import {
  DiscoveredScopeBanner,
  InlineRelayForm,
  ProactiveSendDrawer,
  QuickBindingTogglesBar,
} from "./ScopeQuickControlParts";

export interface ScopeQuickControlsProps {
  selectedScope: WorldScopeNode;
  primaryBinding?: WorldBindingRecord;
  attachedFilters: { inbound: readonly string[]; outbound: readonly string[] };
  isolation?: WorldScopeIsolationInfo;
  sessionLabel?: string;
  historyCount?: number;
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
  onSplitIndependent?: () => void;
  onOpenFilterDrawer?: (filterName?: string) => void;
  onOpenHistoryDrawer?: () => void;
  onOpenSessionsDrawer?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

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
      toastError("请先选择或输入目标空间。");
      return;
    }
    setRelayBusy(true);
    try {
      const res = await relayWorldSession(scopeKey, toScopeKey);
      if (!res.ok) {
        toastError(res.summary || "转群接力失败，请稍后重试。");
        return;
      }
      const summary = res.summary || "AI 对话已无缝转接至目标空间。";
      setRelayFeedback({
        fromScopeKey: scopeKey,
        toScopeKey,
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        summary,
      });
      setRelayOpen(false);
      setRelayCustomKey("");
      toastSuccess("转群接力完成");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "转群接力失败，请稍后重试。"));
    } finally {
      setRelayBusy(false);
    }
  };

  return {
    relayOpen,
    setRelayOpen,
    relayTargetKey,
    setRelayTargetKey,
    relayCustomKey,
    setRelayCustomKey,
    relayBusy,
    relayFeedback,
    setRelayFeedback,
    handleConfirmRelay,
  };
}

function ScopeInstantActionsSection({
  props,
  relay,
  isBound,
  stopTargetKey,
  onOpenSendDrawer,
}: {
  props: ScopeQuickControlsProps;
  relay: ReturnType<typeof useScopeRelay>;
  isBound: boolean;
  stopTargetKey: string;
  onOpenSendDrawer: () => void;
}) {
  const { selectedScope, historyCount = 0, relayCandidates, busy } = props;
  const showRelayFeedback =
    relay.relayFeedback &&
    (relay.relayFeedback.fromScopeKey === selectedScope.scopeKey ||
      relay.relayFeedback.toScopeKey === selectedScope.scopeKey);

  return (
    <RuledSection
      title="即刻操作"
      level={2}
      info="无需绑定对话，直接对该空间执行主动动作（主动发消息、查历史、转群接力或停止当前轮），不受被动过滤脚本拦截。"
      actions={
        isBound ? (
          <TextAction
            disabled={busy || relay.relayBusy}
            onClick={() => relay.setRelayOpen((v) => !v)}
          >
            {relay.relayOpen ? "收起接力" : "转群接力"}
          </TextAction>
        ) : undefined
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy} onClick={onOpenSendDrawer}>
          <GlyphIcon d={ICONS.paperPlane} size={13} />
          <span>发消息</span>
        </Button>

        {props.onOpenHistoryDrawer && (
          <Button variant="secondary" size="sm" onClick={props.onOpenHistoryDrawer}>
            <GlyphIcon d={ICONS.history} size={13} />
            <span>{historyCount > 0 ? `看历史 (${historyCount})` : "看历史"}</span>
          </Button>
        )}

        {isBound && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || props.stoppingKey === stopTargetKey}
            onClick={() =>
              void props.onStopTurn(selectedScope.scopeKey, selectedScope.boundSessionIds[0])
            }
          >
            <GlyphIcon d={ICONS.pause} size={13} />
            <span>{props.stoppingKey === stopTargetKey ? "停止中…" : "停止"}</span>
          </Button>
        )}
      </div>

      {props.stopFeedback && props.stopFeedback.scopeKey === selectedScope.scopeKey && (
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line-muted pt-2 text-xs">
          <span className="flex min-w-0 items-center gap-1.5 text-fg">
            <Dot tone="neutral" />
            <span className="truncate">{props.stopFeedback.summary}</span>
          </span>
          <TextAction onClick={props.onDismissStopFeedback}>关闭</TextAction>
        </div>
      )}

      {showRelayFeedback && relay.relayFeedback && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line-muted pt-2 text-xs">
          <span className="flex min-w-0 items-center gap-1.5 text-fg">
            <Dot tone="success" />
            <span className="truncate">{relay.relayFeedback.summary}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {relay.relayFeedback.sessionId && props.onOpenSession && (
              <TextAction onClick={() => props.onOpenSession!(relay.relayFeedback!.sessionId!)}>
                打开对话
              </TextAction>
            )}
            <TextAction onClick={() => relay.setRelayFeedback(null)}>关闭</TextAction>
          </span>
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
    </RuledSection>
  );
}

export function ScopeQuickControls(props: ScopeQuickControlsProps) {
  const {
    selectedScope,
    primaryBinding,
    attachedFilters,
    isolation,
    sessionLabel,
    relayCandidates,
    busy,
  } = props;
  const [sendDrawerOpen, setSendDrawerOpen] = useState(false);
  const relay = useScopeRelay(selectedScope.scopeKey, relayCandidates, props.onRefresh);
  const isBound = selectedScope.boundSessionIds.length > 0;
  const stopTargetKey = `${selectedScope.scopeKey}:${selectedScope.boundSessionIds[0] ?? ""}`;

  return (
    <div className="space-y-6">
      {selectedScope.discovered && (
        <DiscoveredScopeBanner
          selectedScope={selectedScope}
          currentSessionId={props.currentSessionId}
          busy={busy}
          onCreateSessionAndBind={props.onCreateSessionAndBind}
          onAttachExisting={props.onAttachExisting}
        />
      )}

      <ScopeInstantActionsSection
        props={props}
        relay={relay}
        isBound={isBound}
        stopTargetKey={stopTargetKey}
        onOpenSendDrawer={() => setSendDrawerOpen(true)}
      />

      <RuledSection
        title="自动接发"
        level={2}
        info="被动接收与被动发送规则，绑定对话后生效。进 AI 前与发回前均可挂载过滤脚本。"
      >
        {primaryBinding && props.onPatchBinding ? (
          <QuickBindingTogglesBar
            binding={primaryBinding}
            attachedFilters={attachedFilters}
            isolation={isolation}
            sessionLabel={sessionLabel}
            busy={busy}
            onPatchBinding={props.onPatchBinding}
            onOpenFilterDrawer={props.onOpenFilterDrawer}
            onSplitIndependent={props.onSplitIndependent}
            onOpenSessionsDrawer={props.onOpenSessionsDrawer}
          />
        ) : (
          <SettingRow
            title="尚未绑定对话"
            description="绑定后按此处规则自动收发消息"
          >
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void props.onCreateSessionAndBind(selectedScope)}
            >
              新建专属对话
            </Button>
            {props.onOpenSessionsDrawer && (
              <Button variant="secondary" size="sm" onClick={props.onOpenSessionsDrawer}>
                关联已有对话
              </Button>
            )}
          </SettingRow>
        )}
      </RuledSection>

      <ProactiveSendDrawer
        open={sendDrawerOpen}
        scope={selectedScope}
        onClose={() => setSendDrawerOpen(false)}
        onSent={props.onRefresh}
      />
    </div>
  );
}
