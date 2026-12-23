/**
 * Quiet progressive-disclosure row rendered ONLY when a single IM scope is bound to
 * 2+ Penguin conversations (`boundSessionIds.length > 1`). Lets users see every linked
 * conversation at a glance, clarifies which rules are per-session vs shared across the scope,
 * and lets them jump directly to peer conversations.
 */
import { useState } from "react";
import { Button, Chevron, Dot, InfoPopover, ListRow } from "@prismshadow/penguin-ui";
import type { WorldBindingRecord, WorldScopeNode } from "../../shared/vocabulary.js";

export interface MultiSessionBindingRowProps {
  scope: WorldScopeNode;
  bindings: readonly WorldBindingRecord[];
  currentSessionId?: string;
  availableSessions?: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  onOpenSession?: (sessionId: string) => void;
}

function bindingStateLabel(b?: WorldBindingRecord): { label: string; active: boolean } {
  if (!b || !b.enabled || b.on === "off") return { label: "已暂停", active: false };
  return { label: b.on === "all" ? "自动回复" : "仅 @ 回复", active: true };
}

export function MultiSessionBindingRow({
  scope,
  bindings,
  currentSessionId,
  availableSessions,
  onOpenSession,
}: MultiSessionBindingRowProps) {
  const [open, setOpen] = useState(false);

  const uniqueSessionIds = Array.from(new Set(scope.boundSessionIds));
  if (uniqueSessionIds.length <= 1) return null;

  const titleById = new Map((availableSessions ?? []).map((s) => [s.sessionId, s.title?.trim()]));
  const scopeBindings = bindings.filter((b) => b.scopeKey === scope.scopeKey);
  const activeCount = uniqueSessionIds.filter((sid) => {
    const b = scopeBindings.find((item) => item.sessionId === sid);
    return b ? b.enabled && b.on !== "off" : false;
  }).length;

  return (
    <div className="border-b border-line-muted pb-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="inline-flex min-w-0 items-center gap-1.5 text-left text-fg-muted hover:text-fg"
        >
          <Chevron open={open} size={12} />
          <span>
            同时绑定了 {uniqueSessionIds.length} 个对话
            {activeCount > 1 ? ` · ${activeCount} 个正在回复` : ""}
          </span>
        </button>
        <InfoPopover label="多对话绑定说明">
          每个对话的「暂停 / 触发方式」互相独立；挂载在该群的过滤脚本对该群全部绑定对话生效。多个对话同时开启回复时，同一条群消息可能触发多次回复。
        </InfoPopover>
      </div>

      {open && (
        <div className="-mx-3 mt-2 divide-y divide-line-muted border-t border-line-muted">
          {uniqueSessionIds.map((sid) => {
            const binding = scopeBindings.find((b) => b.sessionId === sid);
            const state = bindingStateLabel(binding);
            const isCurrent = Boolean(currentSessionId && sid === currentSessionId);
            const label = titleById.get(sid) || `${sid.slice(0, 18)}…`;
            return (
              <ListRow
                key={sid}
                leading={<Dot tone={state.active ? "success" : "neutral"} size="xs" />}
                title={isCurrent ? `${label}（当前）` : label}
                meta={state.label}
                trailing={
                  !isCurrent && onOpenSession ? (
                    <Button variant="ghost" size="sm" onClick={() => onOpenSession(sid)}>
                      切换
                    </Button>
                  ) : undefined
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
