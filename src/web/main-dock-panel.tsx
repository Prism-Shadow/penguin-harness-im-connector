/**
 * Dock panel entry for `@penguinharness/world`:
 * Tracks the active chat session via `DockModule.scopeListeners` and `currentDockScope()`
 * so switching conversations in the sidebar immediately updates `WorldWorkspacePanel`,
 * and fulfills deferred cross-session `openPanel("world")` requests cleanly after `setDockScope`.
 */
import { useEffect, useState } from "react";
import { ICONS } from "@prismshadow/penguin-ui";
import {
  currentDockScope,
  isTabShown,
  openPanel,
  webLocale,
  type DockPanelBody,
  type DockPanelDefinition,
  type DockScopeListener,
} from "@prismshadow/penguin-web-plugin";
import { WorldWorkspacePanel } from "./components/WorldWorkspacePanel";
import {
  consumePendingDockOpenForSession,
  focusWorldPanelScope,
} from "./hooks/workspace-helpers";

function normalizeDockSessionId(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === "~none" || trimmed.includes(":")) return "";
  return trimmed;
}

let liveDockSessionId = "";
let liveDockProjectId: string | undefined;
const scopeSubscribers = new Set<() => void>();

function openWorldPanelOnActiveScope(expectedSessionId: string): void {
  try {
    if (normalizeDockSessionId(currentDockScope()) !== expectedSessionId) return;
    openPanel("world");
  } catch {
    // Non-fatal in isolated test environments.
  }
}

/** `DockModule.scopeListeners` handler keeping `WorldDockPanelBody` in sync with sidebar clicks. */
export const worldDockScopeListener: DockScopeListener = (change) => {
  const nextSessionId = normalizeDockSessionId(change.scope);
  liveDockSessionId = nextSessionId;
  liveDockProjectId = change.projectId ?? undefined;
  for (const fn of scopeSubscribers) fn();

  if (!nextSessionId) return;
  const pending = consumePendingDockOpenForSession(nextSessionId);
  if (!pending) return;

  focusWorldPanelScope(pending.scopeKey);
  // `announceDockScope` runs one line before `setDockScope` inside `DockScope`'s layout effect.
  // Opening in a microtask ensures `setDockScope(nextSessionId)` has already landed.
  queueMicrotask(() => {
    openWorldPanelOnActiveScope(nextSessionId);
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        try {
          if (
            normalizeDockSessionId(currentDockScope()) === nextSessionId &&
            !isTabShown("world")
          ) {
            openPanel("world");
          }
        } catch {
          // Non-fatal.
        }
      }, 60);
    }
  });
};

function readActiveDockSession(explicitSessionId?: string): string {
  if (explicitSessionId && explicitSessionId.trim()) {
    return explicitSessionId.trim();
  }
  if (liveDockSessionId) return liveDockSessionId;
  try {
    return normalizeDockSessionId(currentDockScope());
  } catch {
    return "";
  }
}

export const WorldDockPanelBody: DockPanelBody = ({ active, scope }) => {
  const [, setTick] = useState(0);

  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    scopeSubscribers.add(bump);
    return () => {
      scopeSubscribers.delete(bump);
    };
  }, []);

  const sessionId = readActiveDockSession(scope?.sessionId);
  const projectId = scope?.projectId ?? liveDockProjectId;

  return (
    <WorldWorkspacePanel
      sessionId={sessionId}
      active={active}
      projectId={projectId}
      agentId={scope?.agentId}
    />
  );
};

export const mainPanelDefinition: DockPanelDefinition = {
  id: "world",
  label: () => (webLocale() === "en" ? "Remote control" : "远程控制"),
  glyph: ICONS.paperPlane,
  order: 50,
  Body: WorldDockPanelBody,
};
