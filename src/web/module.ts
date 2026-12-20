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
import { mainPanelDefinition } from "./main-dock-panel";
import { worldSettingsPage } from "./settings-page";

@Module({
  contributes: {
    "WebAppModule.serverModules": [
      { id: "world.server", module: "WorldPluginModule" },
    ],
    "DockModule.panels": [
      {
        id: "world.panel",
        kind: "world",
        title: "World",
        titleZh: "World 远程控制",
        icon: "paperPlane",
        order: 48,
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
  @Bind("world.panel") panel = { mainDefinitions: [mainPanelDefinition] };
  @Bind("world.settings") settingsPage = worldSettingsPage;

  setup(ctx: ClassCtx): void {
    const unregister = registerWorldOnboardInlineCard();
    ctx.effect(unregister);
  }
}
