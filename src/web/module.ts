/**
 * `@penguinharness/world` web half module:
 * - Gated on `WorldPluginModule` running on the server (`WebAppModule.serverModules`) so the UI
 *   automatically hides when the server plugin is disabled.
 * - Contributes the "World 远程控制" dock panel (`DockModule.panels`).
 * - Registers the `world_onboard` chat-inline Day 0 onboarding card in `setup()` via
 *   `@prismshadow/penguin-web-plugin`'s `registerToolInlineCard` (zero host hardcoding).
 */
import { Bind, Module, type ClassCtx } from "@prismshadow/penguin-core/kernel";
import { registerWorldOnboardInlineCard } from "./components/WorldOnboardCard";
import { mainPanelDefinition, worldDockScopeListener } from "./main-dock-panel";
import { worldSettingsPage } from "./settings-page";
import { worldRowAction } from "./world-row-action";

@Module({
  contributes: {
    "WebAppModule.serverModules": [
      { id: "world.server", module: "WorldPluginModule" },
    ],
    "SessionListModule.rowActions": [
      { id: "world.binding", order: 10 },
    ],
    "DockModule.scopeListeners": [
      { id: "world.scope", order: 50 },
    ],
    "DockModule.panels": [
      {
        id: "world.panel",
        kind: "world",
        title: "Remote control",
        titleZh: "远程控制",
        icon: "paperPlane",
        order: 50,
      },
    ],
    "SettingsModule.sections": [
      {
        id: "world.settings",
        key: "world",
        group: "plugin",
        plugin: "@penguinharness/world",
        visibility: "admin",
        icon: "paperPlane",
        order: 10,
      },
    ],
  },
})
export class WorldWebModule {
  @Bind("world.binding") binding = worldRowAction;
  @Bind("world.scope") scopeListener = worldDockScopeListener;
  @Bind("world.panel") panel = { mainDefinitions: [mainPanelDefinition] };
  @Bind("world.settings") settingsPage = worldSettingsPage;

  setup(ctx: ClassCtx): void {
    const unregister = registerWorldOnboardInlineCard();
    ctx.effect(unregister);
  }
}
