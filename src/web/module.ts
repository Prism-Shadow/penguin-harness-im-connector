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
  },
})
export class WorldWebModule {
  @Bind("world.panel") panel = { mainDefinitions: [mainPanelDefinition] };

  setup(ctx: ClassCtx): void {
    const unregister = registerWorldOnboardInlineCard();
    ctx.effect(unregister);
  }
}
