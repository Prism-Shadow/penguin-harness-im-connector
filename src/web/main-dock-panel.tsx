/**
 * Dock panel entry for `@penguinharness/world`:
 * Tracks the active chat session via `DockModule.scopeListeners` and `currentDockScope()`
 * so switching conversations in the sidebar immediately updates `WorldWorkspacePanel`.
 */
import { useEffect, useState } from "react";
import { ICONS } from "@prismshadow/penguin-ui";
import {
  currentDockScope,
  webLocale,
  type DockPanelBody,
  type DockPanelDefinition,
  type DockScopeListener,
} from "@prismshadow/penguin-web-plugin";
import { WorldWorkspacePanel } from "./components/WorldWorkspacePanel";

function normalizeDockSessionId(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === "~none" || trimmed.includes(":")) return "";
  return trimmed;
}

let liveDockSessionId = "";
let liveDockProjectId: string | undefined;
const scopeSubscribers = new Set<() => void>();

/** `DockModule.scopeListeners` handler keeping `WorldDockPanelBody` in sync with sidebar clicks. */
export const worldDockScopeListener: DockScopeListener = (change) => {
  liveDockSessionId = normalizeDockSessionId(change.scope);
  liveDockProjectId = change.projectId ?? undefined;
  for (const fn of scopeSubscribers) fn();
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
