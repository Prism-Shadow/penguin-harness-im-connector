/**
 * Box-free standalone binding rule row component (backward-compatible export for `BindingRowCard`).
 * Uses Penguin native `ListRow`, `Dot`, and `TextAction` without nested card boxes.
 */
import { useState } from "react";
import { KeyValue, KeyValueRow, Notice, TextAction } from "@prismshadow/penguin-ui";
import type { WorldBindingRecord, WorldDeliveryRecord } from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";
import {
  BINDING_PLATFORM_LABELS,
  BindingBehaviorControls,
  BindingRowHeader,
  resolveBindingIsolation,
  triggerChoiceOf,
  type InboundTriggerChoice,
} from "./BindingRowControls";

export { BINDING_PLATFORM_LABELS };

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

/** Box-free ruled representation of one scope-to-session binding rule. */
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
  const [expanded, setExpanded] = useState(false);

  const triggerChoice = triggerChoiceOf(b);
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
    <div className="space-y-2 border-b border-line-muted py-2 last:border-b-0">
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

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
        <span>会话：{boundTitle}</span>
        <div className="flex items-center gap-2">
          {isolation.mode === "shared" && onSplitIndependent && (
            <TextAction disabled={busy} onClick={() => void onSplitIndependent(b.scopeKey)}>
              拆为独立会话
            </TextAction>
          )}
          <TextAction onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起详情" : "编辑选项"}
          </TextAction>
        </div>
      </div>

      {compat && compat.status !== "compatible" && (
        <Notice tone={compat.status === "incompatible" ? "danger" : "attention"}>
          {compat.reason}
        </Notice>
      )}

      {expanded && (
        <div className="space-y-3 pt-1">
          <BindingBehaviorControls
            binding={b}
            triggerChoice={triggerChoice}
            busy={busy}
            onTriggerChange={handleTriggerChange}
            onPatchBinding={onPatchBinding}
          />
          <KeyValue size="xs">
            <KeyValueRow label="规则名" mono>
              {b.name}
            </KeyValueRow>
            <KeyValueRow label="空间键" mono>
              {b.scopeKey}
            </KeyValueRow>
            <KeyValueRow label="会话 ID" mono>
              {b.sessionId}
            </KeyValueRow>
          </KeyValue>
        </div>
      )}
    </div>
  );
}
