/**
 * Presentational sub-components for `ScopeQuickControls`:
 * - `QuickBindingTogglesBar`: inline binding on/back/history/proactive/broadcast switches
 * - `InlineRelayForm`: target scope picker & confirmation bar for session relay
 * - `DiscoveredScopeBanner`: onboarding card for newly discovered unbound groups
 */
import { Button, Switch } from "@prismshadow/penguin-ui";
import type {
  WorldBackMode,
  WorldBindingRecord,
  WorldOnMode,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";

/** Inline quick toggles for primary binding wakeup, reply, history, proactive, and broadcast flags. */
export function QuickBindingTogglesBar({
  binding,
  busy,
  onPatchBinding,
}: {
  binding: WorldBindingRecord;
  busy: boolean;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-line/50 pt-1.5 text-[11px]">
      <label className="inline-flex items-center gap-1 text-fg-subtle">
        <span>唤醒</span>
        <select
          aria-label="快捷切换唤醒模式"
          value={binding.on}
          disabled={busy}
          onChange={(e) => void onPatchBinding(binding.name, { on: e.target.value as WorldOnMode })}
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
          value={binding.back}
          disabled={busy}
          onChange={(e) =>
            void onPatchBinding(binding.name, { back: e.target.value as WorldBackMode })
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
          checked={binding.retainHistory}
          disabled={busy}
          onChange={(retainHistory) => void onPatchBinding(binding.name, { retainHistory })}
        />
      </span>
      <span className="inline-flex items-center gap-1 text-fg-subtle">
        <span>主动发群</span>
        <Switch
          checked={binding.allowProactiveTool !== false}
          disabled={busy}
          onChange={(allowProactiveTool) =>
            void onPatchBinding(binding.name, { allowProactiveTool })
          }
        />
      </span>
      <span className="inline-flex items-center gap-1 text-fg-subtle">
        <span>播报同步</span>
        <Switch
          checked={binding.syncDesktopOutput === true}
          disabled={busy}
          onChange={(syncDesktopOutput) => void onPatchBinding(binding.name, { syncDesktopOutput })}
        />
      </span>
    </div>
  );
}

/** Collapsible inline form for handing over the active AI session to another chat scope. */
export function InlineRelayForm({
  relayCandidates,
  relayTargetKey,
  relayCustomKey,
  busy,
  relayBusy,
  onSelectTarget,
  onChangeCustomKey,
  onCancel,
  onConfirm,
}: {
  relayCandidates: ReadonlyArray<{ scopeKey: string; label: string }>;
  relayTargetKey: string;
  relayCustomKey: string;
  busy: boolean;
  relayBusy: boolean;
  onSelectTarget: (next: string) => void;
  onChangeCustomKey: (next: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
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
              onSelectTarget(e.target.value);
              onChangeCustomKey("");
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
          onChange={(e) => onChangeCustomKey(e.target.value)}
          placeholder={
            relayCandidates.length > 0 ? "或手动输入目标 scopeKey" : "输入目标群 scopeKey"
          }
          className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="secondary" size="sm" disabled={relayBusy} onClick={onCancel}>
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy || relayBusy || !(relayCustomKey.trim() || relayTargetKey.trim())}
          onClick={onConfirm}
        >
          {relayBusy ? "接力中…" : "确认接力"}
        </Button>
      </div>
    </div>
  );
}

/** Prompt card displayed for a newly auto-discovered group that has not been bound yet. */
export function DiscoveredScopeBanner({
  selectedScope,
  currentSessionId,
  busy,
  onCreateSessionAndBind,
  onAttachExisting,
}: {
  selectedScope: WorldScopeNode;
  currentSessionId: string;
  busy: boolean;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onAttachExisting: (scope: WorldScopeNode, explicitSessionId?: string) => Promise<void>;
}) {
  return (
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
        {selectedScope.whitelistHint || "出于安全默认未自动回复，绑定对话后就会开始工作。"}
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
  );
}
