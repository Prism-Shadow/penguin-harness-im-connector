/**
 * Single Binding Row Card rendered inside `WorldBindingsView`:
 * Composes `BindingRowHeader`, isolation/compatibility/delivery banners,
 * `BindingBehaviorControls`, and collapsible technical details.
 */
import { useState } from "react";
import { Badge, Button, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldScopeIsolationInfo,
} from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";
import { DELIVERY_BADGE_META } from "../../api-meta";
import {
  BINDING_PLATFORM_LABELS,
  BindingBehaviorControls,
  BindingRowHeader,
  type InboundTriggerChoice,
} from "./BindingRowControls";

export { BINDING_PLATFORM_LABELS };

/** Maps binding `on` and `observe` flags to the 3-way wakeup selector choice. */
function triggerChoiceOf(b: WorldBindingRecord): InboundTriggerChoice {
  if (b.observe && b.on === "off") return "observe";
  if (b.on === "all") return "all";
  return "mention";
}

/** Computes whether a binding shares its host session with peer scopes or runs independently. */
function resolveBindingIsolation(
  b: WorldBindingRecord,
  allBindings: readonly WorldBindingRecord[],
): WorldScopeIsolationInfo {
  if (b.isolation) return b.isolation;
  const peers = allBindings.filter(
    (other) => other.scopeKey !== b.scopeKey && other.sessionId === b.sessionId,
  );
  if (peers.length > 0) {
    const seen = new Set<string>();
    const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
    for (const p of peers) {
      if (seen.has(p.scopeKey)) continue;
      seen.add(p.scopeKey);
      sharedWith.push({
        scopeKey: p.scopeKey,
        chatLabel: p.chatLabel,
        ...(p.topicLabel ? { topicLabel: p.topicLabel } : {}),
        platformLabel: BINDING_PLATFORM_LABELS[p.platform] ?? p.platform,
      });
    }
    return {
      mode: "shared",
      label: `与 ${sharedWith.length} 个群共享上下文`,
      summary: "共享后两边互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立对话（不串群）",
    summary: "这个群拥有独立 AI 记忆，不与其他群串台。",
    sharedWith: [],
  };
}

/** Props for `BindingRowCard`. */
export interface BindingRowCardProps {
  binding: WorldBindingRecord;
  allBindings: readonly WorldBindingRecord[];
  latestDelivery?: WorldDeliveryRecord;
  boundTitle: string;
  busy: boolean;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onOpenSession?: (sessionId: string) => void;
}

/** Card representing one scope-to-session binding rule with live patch controls. */
export function BindingRowCard({
  binding: b,
  allBindings,
  latestDelivery,
  boundTitle,
  busy,
  onPatchBinding,
  onDeleteBinding,
  onSplitIndependent,
  onOpenSession,
}: BindingRowCardProps) {
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(b.chatLabel);

  const triggerChoice = triggerChoiceOf(b);
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = b.compatibility;
  const isolation = resolveBindingIsolation(b, allBindings);

  const handleSaveRename = async () => {
    const nextLabel = renameDraft.trim();
    if (!nextLabel) {
      setRenaming(false);
      return;
    }
    await onPatchBinding(b.name, { chatLabel: nextLabel });
    setRenaming(false);
  };

  const handleTriggerChange = (choice: InboundTriggerChoice) => {
    if (choice === "observe") {
      void onPatchBinding(b.name, { on: "off", observe: true });
    } else if (choice === "mention") {
      void onPatchBinding(b.name, { on: "mention", observe: false });
    } else {
      void onPatchBinding(b.name, { on: "all", observe: true });
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <BindingRowHeader
        binding={b}
        isolation={isolation}
        latestDelivery={latestDelivery}
        renaming={renaming}
        renameDraft={renameDraft}
        busy={busy}
        onChangeRenameDraft={setRenameDraft}
        onStartRename={() => {
          setRenameDraft(b.chatLabel);
          setRenaming(true);
        }}
        onCancelRename={() => setRenaming(false)}
        onSaveRename={() => void handleSaveRename()}
        onPatchBinding={onPatchBinding}
        onDeleteBinding={onDeleteBinding}
        onOpenSession={onOpenSession}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
        <span>
          绑定对话：<span className="font-medium text-fg-subtle">{boundTitle}</span>
        </span>
        {isolation.mode === "shared" && onSplitIndependent && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void onSplitIndependent(b.scopeKey)}
          >
            拆成独立对话
          </Button>
        )}
      </div>

      {isolation.mode === "shared" && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          {isolation.summary || "共享后这些群互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。"}
        </div>
      )}

      {b.isPassThrough && (
        <div className="rounded-lg border border-accent/30 bg-accent/6 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          🎯 精确直通：精确绑定优先于账号级 Router 默认会话，摘绑后自动回落。
        </div>
      )}

      {compat && compat.status !== "compatible" && (
        <Notice tone={compat.status === "incompatible" ? "danger" : "attention"}>
          <span className="text-xs">{compat.reason}</span>
        </Notice>
      )}

      {latestDelivery && deliveryMeta && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-1.5 text-[11px] text-fg-subtle">
          <Badge tone={deliveryMeta.tone} size="sm">
            {deliveryMeta.label}
          </Badge>
          <span>{latestDelivery.reason || deliveryMeta.hint}</span>
        </div>
      )}

      <BindingBehaviorControls
        binding={b}
        triggerChoice={triggerChoice}
        busy={busy}
        onTriggerChange={handleTriggerChange}
        onPatchBinding={onPatchBinding}
      />

      <details className="rounded-lg border border-line/50 bg-surface-subtle/30 px-2.5 py-1 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none">技术详情</summary>
        <div className="mt-1 space-y-0.5 font-mono">
          <div>binding: {b.name}</div>
          <div>scopeKey: {b.scopeKey}</div>
          <div>sessionId: {b.sessionId}</div>
        </div>
      </details>
    </div>
  );
}
