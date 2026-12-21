/**
 * Dock panel entry for `@penguinharness/world`:
 * Reads the active session from `scope?.sessionId` or `currentDockScope()` from
 * `@prismshadow/penguin-web-plugin` and mounts `WorldWorkspacePanel`.
 */
import { ICONS } from "@prismshadow/penguin-ui";
import {
  currentDockScope,
  webLocale,
  type DockPanelBody,
  type DockPanelDefinition,
} from "@prismshadow/penguin-web-plugin";
import { WorldWorkspacePanel } from "./components/WorldWorkspacePanel";

function resolveActiveSessionId(explicitSessionId?: string): string {
  if (explicitSessionId && explicitSessionId.trim()) {
    return explicitSessionId.trim();
  }
  try {
    const scope = currentDockScope();
    if (!scope || scope === "~none" || scope.includes(":")) return "";
    return scope;
  } catch {
    return "";
  }
}

export const WorldDockPanelBody: DockPanelBody = ({ active, scope }) => {
  const sessionId = resolveActiveSessionId(scope?.sessionId);
  return (
    <WorldWorkspacePanel
      sessionId={sessionId}
      active={active}
      projectId={scope?.projectId}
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
