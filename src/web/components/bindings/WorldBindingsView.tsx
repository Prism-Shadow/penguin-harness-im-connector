/**
 * Plain-Chinese Reply Rules View ("回复规则") — thin composition shell (<= 150 lines):
 * Composes `BindingEditorModal`, `BindingRowCard`, and `AccountRulesSection`.
 */
import { useMemo, useState } from "react";
import { Button, EmptyState } from "@prismshadow/penguin-ui";
import type { WorldOverviewResponse } from "../../../shared/vocabulary.js";
import type {
  CreateWorldAccountPayload,
  CreateWorldBindingPayload,
  PatchWorldBindingPayload,
} from "../../api";
import { AccountRulesSection } from "./AccountRuleCard";
import { BindingEditorModal } from "./BindingEditorModal";
import { BindingRowCard } from "./BindingRowCard";

export interface WorldBindingsViewProps {
  overview: WorldOverviewResponse;
  sessionId: string;
  availableSessions?: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onOpenSession?: (sessionId: string) => void;
}

export function WorldBindingsView({
  overview,
  sessionId,
  availableSessions = [],
  agents,
  defaultAgentId,
  busy,
  onCreateBinding,
  onPatchBinding,
  onDeleteBinding,
  onCreateAccount,
  onDeleteAccount,
  onSplitIndependent,
  onOpenSession,
}: WorldBindingsViewProps) {
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [addingScope, setAddingScope] = useState(false);

  const sessionBindings = overview.bindings.filter((b) => b.sessionId === sessionId);
  const otherBindingsCount = overview.bindings.length - sessionBindings.length;
  const visibleBindings = showAllSessions ? overview.bindings : sessionBindings;

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  return (
    <div className="space-y-4">
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-fg">群聊与私聊的回复规则</div>
            <div className="text-[11px] text-fg-muted">
              决定被动收/发（通过绑定挂在对话两端，可挂脚本）；主动看/发（无需绑定，随时按需操作）不受此限制。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {otherBindingsCount > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowAllSessions((v) => !v)}
              >
                {showAllSessions
                  ? "只看当前对话"
                  : `查看全部规则（含其他对话 ${otherBindingsCount} 条）`}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setAddingScope((v) => !v)}>
              {addingScope ? "收起表单" : "+ 手动加一条规则"}
            </Button>
          </div>
        </div>

        {addingScope && (
          <BindingEditorModal
            overview={overview}
            sessionId={sessionId}
            busy={busy}
            onCreateBinding={onCreateBinding}
            onClose={() => setAddingScope(false)}
          />
        )}

        {visibleBindings.length === 0 ? (
          <EmptyState
            title="当前对话还没有绑定任何群聊"
            description="去「我的机器人与群」里点一下群聊即可一键绑定，或者点右上角手动加一条规则。"
          />
        ) : (
          <div className="space-y-2.5">
            {visibleBindings.map((b) => {
              const latestDelivery = (overview.deliveries ?? []).find(
                (d) => d.bindingName === b.name || d.scopeKey === b.scopeKey,
              );
              const boundTitle =
                sessionTitleById.get(b.sessionId) ??
                (b.sessionId === sessionId ? "当前对话" : `对话 ${b.sessionId.slice(0, 12)}`);
              return (
                <BindingRowCard
                  key={b.name}
                  binding={b}
                  allBindings={overview.bindings}
                  latestDelivery={latestDelivery}
                  boundTitle={boundTitle}
                  busy={busy}
                  onPatchBinding={onPatchBinding}
                  onDeleteBinding={onDeleteBinding}
                  onSplitIndependent={onSplitIndependent}
                  onOpenSession={onOpenSession}
                />
              );
            })}
          </div>
        )}
      </div>

      <AccountRulesSection
        accounts={overview.accounts}
        agents={agents}
        defaultAgentId={defaultAgentId}
        busy={busy}
        onCreateAccount={onCreateAccount}
        onDeleteAccount={onDeleteAccount}
      />
    </div>
  );
}
