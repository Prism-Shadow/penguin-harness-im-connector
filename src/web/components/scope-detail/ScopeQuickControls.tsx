/**
 * Scope Quick Controls Subcomponent:
 * - Attached inbound/outbound script badges
 * - Quick binding toggles (on / back / retainHistory / allowProactiveTool / syncDesktopOutput)
 * - Stop current turn & inline session relay mini-form
 * - Auto-discovered unbound group action card
 */
import { useEffect, useState } from "react";
import { Badge, Button, Switch, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBackMode,
  WorldBindingRecord,
  WorldOnMode,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { relayWorldSession, type PatchWorldBindingPayload } from "../../api";
import { friendlyWorldError } from "../../api-meta";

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

export function ScopeQuickControls({
  selectedScope,
  primaryBinding,
  attachedFilters,
  relayCandidates,
  currentSessionId,
  busy,
  stoppingKey,
  stopFeedback,
  onDismissStopFeedback,
  onStopTurn,
  onPatchBinding,
  onCreateSessionAndBind,
  onAttachExisting,
  onOpenSession,
  onRefresh,
}: ScopeQuickControlsProps) {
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
  }, [selectedScope.scopeKey]);

  const handleConfirmRelay = async () => {
    const toScopeKey = (relayCustomKey.trim() || relayTargetKey.trim()).trim();
    if (!toScopeKey) {
      toastError("请先选择或输入要接力的目标群。");
      return;
    }
    setRelayBusy(true);
    try {
      const res = await relayWorldSession(selectedScope.scopeKey, toScopeKey);
      if (!res.ok) {
        toastError(res.summary || "接力到其他群失败，请稍后重试。");
        return;
      }
      const noticeText = res.summary?.includes("原聊天记录留在源群")
        ? res.summary
        : `原聊天记录留在源群，AI 记忆已无缝衔接。${res.summary ? ` ${res.summary}` : ""}`;
      setRelayFeedback({
        fromScopeKey: selectedScope.scopeKey,
        toScopeKey,
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        summary: noticeText,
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

  const stopTargetKey = `${selectedScope.scopeKey}:${selectedScope.boundSessionIds[0] ?? ""}`;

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
                disabled={busy || stoppingKey === stopTargetKey}
                onClick={() =>
                  void onStopTurn(selectedScope.scopeKey, selectedScope.boundSessionIds[0])
                }
              >
                {stoppingKey === stopTargetKey ? "停止中…" : "⏹ 停止当前轮"}
              </Button>
              <Button
                variant={relayOpen ? "primary" : "secondary"}
                size="sm"
                aria-expanded={relayOpen}
                disabled={busy || relayBusy}
                onClick={() => setRelayOpen((v) => !v)}
              >
                ↗ 接力到其他群
              </Button>
            </div>
          </div>

          {primaryBinding && onPatchBinding && (
            <div className="flex flex-wrap items-center gap-2 border-t border-line/50 pt-1.5 text-[11px]">
              <label className="inline-flex items-center gap-1 text-fg-subtle">
                <span>唤醒</span>
                <select
                  aria-label="快捷切换唤醒模式"
                  value={primaryBinding.on}
                  disabled={busy}
                  onChange={(e) =>
                    void onPatchBinding(primaryBinding.name, {
                      on: e.target.value as WorldOnMode,
                    })
                  }
                  className="h-6 rounded border border-line bg-surface px-1.5 text-[11px] text-fg"
                >
                  <option value="off">仅旁听</option>
                  <option value="mention">被 @ 回复</option>
                  <option value="all">每句回复</option>
                </select>
              </label>
              <label className="inline-flex items-center gap-1 text-fg-subtle">
                <span>回发</span>
                <select
                  aria-label="快捷切换回发模式"
                  value={primaryBinding.back}
                  disabled={busy}
                  onChange={(e) =>
                    void onPatchBinding(primaryBinding.name, {
                      back: e.target.value as WorldBackMode,
                    })
                  }
                  className="h-6 rounded border border-line bg-surface px-1.5 text-[11px] text-fg"
                >
                  <option value="off">不自动发</option>
                  <option value="reply">回复原消息</option>
                  <option value="send">直接发群里</option>
                </select>
              </label>
              <span className="inline-flex items-center gap-1 text-fg-subtle">
                <span>本机记录</span>
                <Switch
                  checked={primaryBinding.retainHistory}
                  disabled={busy}
                  onChange={(retainHistory) =>
                    void onPatchBinding(primaryBinding.name, { retainHistory })
                  }
                />
              </span>
              <span className="inline-flex items-center gap-1 text-fg-subtle">
                <span>主动发群</span>
                <Switch
                  checked={primaryBinding.allowProactiveTool !== false}
                  disabled={busy}
                  onChange={(allowProactiveTool) =>
                    void onPatchBinding(primaryBinding.name, { allowProactiveTool })
                  }
                />
              </span>
              <span className="inline-flex items-center gap-1 text-fg-subtle">
                <span>播报同步</span>
                <Switch
                  checked={primaryBinding.syncDesktopOutput === true}
                  disabled={busy}
                  onChange={(syncDesktopOutput) =>
                    void onPatchBinding(primaryBinding.name, { syncDesktopOutput })
                  }
                />
              </span>
            </div>
          )}

          {stopFeedback && stopFeedback.scopeKey === selectedScope.scopeKey && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5 text-[11px] text-fg">
              <span>{stopFeedback.summary}</span>
              <button
                type="button"
                onClick={onDismissStopFeedback}
                className="rounded px-1.5 py-0.5 text-[10px] text-fg-muted hover:bg-surface-subtle hover:text-fg"
              >
                知道了
              </button>
            </div>
          )}

          {relayFeedback &&
            (relayFeedback.fromScopeKey === selectedScope.scopeKey ||
              relayFeedback.toScopeKey === selectedScope.scopeKey) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-fg">
                <span className="min-w-0 flex-1">{relayFeedback.summary}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {relayFeedback.sessionId && onOpenSession && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => onOpenSession(relayFeedback.sessionId!)}
                    >
                      打开对话 →
                    </Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={() => setRelayFeedback(null)}>
                    知道了
                  </Button>
                </div>
              </div>
            )}

          {relayOpen && (
            <div className="space-y-2 rounded-lg border border-line/70 bg-surface p-2">
              <div className="text-[11px] leading-relaxed text-fg-muted">
                把当前 AI 对话无缝交接给另一个群：原聊天记录留在源群，AI 记忆已无缝衔接。
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {relayCandidates.length > 0 && (
                  <select
                    aria-label="选择接力目标群"
                    value={relayTargetKey}
                    onChange={(e) => {
                      setRelayTargetKey(e.target.value);
                      setRelayCustomKey("");
                    }}
                    className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                  >
                    {relayCandidates.map((cand) => (
                      <option key={cand.scopeKey} value={cand.scopeKey}>
                        {cand.label}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  aria-label="手动输入接力目标"
                  value={relayCustomKey}
                  onChange={(e) => setRelayCustomKey(e.target.value)}
                  placeholder={
                    relayCandidates.length > 0
                      ? "或手动输入目标 scopeKey"
                      : "输入目标群 scopeKey"
                  }
                  className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={relayBusy}
                  onClick={() => {
                    setRelayOpen(false);
                    setRelayCustomKey("");
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || relayBusy || !(relayCustomKey.trim() || relayTargetKey.trim())}
                  onClick={() => void handleConfirmRelay()}
                >
                  {relayBusy ? "接力中…" : "确认接力"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {selectedScope.discovered && (
        <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-semibold text-fg">发现新的真实群聊，等你分配 AI 对话</span>
            {selectedScope.lastSeenAt && (
              <span className="text-[11px] text-fg-muted">
                最近发言：{new Date(selectedScope.lastSeenAt).toLocaleTimeString()}
              </span>
            )}
          </div>
          {selectedScope.firstMessagePreview && (
            <div className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs text-fg">
              <span className="text-fg-muted">收到的消息：</span>「{selectedScope.firstMessagePreview}」
            </div>
          )}
          <div className="text-[11px] leading-relaxed text-fg-subtle">
            {selectedScope.whitelistHint ||
              "出于安全默认未自动回复，绑定对话后就会开始工作。"}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void onCreateSessionAndBind(selectedScope)}
            >
              给这个群新建专属对话
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void onAttachExisting(selectedScope, currentSessionId)}
            >
              绑定到当前对话
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
