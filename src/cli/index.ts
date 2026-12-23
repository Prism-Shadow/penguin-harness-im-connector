/**
 * `penguin world` — the World plugin's CLI half (`./cli`), the CLI module the CLI's build
 * compiles in (rfcs/PRFC-0024-cli-modules.md, "Shipped plugins' CLI modules"). One `@Component`
 * contributes the command to the CLI's `ShippedCommandsModule.commands`: the entry is its data
 * half (its key and one-line summary), the `@Bind(entry.id)` field its code half. The default
 * export hands the CLI the class, the table it boots against (`cli-ifaces.json`, generated over
 * src/cli alone, so the server table never carries this module) and the command's own message
 * group.
 *
 * The code reaches the host only through the core contract (`@prismshadow/penguin-core/plugin`,
 * `@prismshadow/penguin-core/cli`) and the plugin's own shared vocabulary (`../shared/vocabulary.js`).
 */
import { Bind, Component } from "@prismshadow/penguin-core/plugin";
import type {
  CliCommandCode,
  CliCommandProgram,
  CliCommandSummary,
  CliModule,
} from "@prismshadow/penguin-core/cli";
import type { Command } from "commander";
import table from "../../cli-ifaces.json" with { type: "json" };
import { registerWorldCliCommand } from "./world-entry.js";
import { worldEn, worldZh, type WorldMessages } from "./world.messages.js";

/** The node the host located for a key, typed with this package's commander. */
const node = (command: CliCommandProgram): Command => command as Command;

/** `penguin world`. */
@Component({
  contributes: {
    "ShippedCommandsModule.commands": [
      {
        id: "world.cli",
        key: "world",
        summary: {
          en: "Manage World IM/GitHub bots, bindings, filters, history, and actions",
          zh: "管理 World 多平台机器人、绑定规则、双向过滤脚本、历史记录与平台动作",
        } satisfies CliCommandSummary,
      },
    ],
  },
})
export class WorldCommand {
  @Bind("world.cli") command!: CliCommandCode<WorldMessages>;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerWorldCliCommand(node(command), ctx.messages, ctx);
      },
    };
  }
}

/** The World CLI module: the command class, the table it is booted against, its messages. */
const worldCliModule = {
  modules: [WorldCommand],
  ifaces: table,
  messages: { en: worldEn, zh: worldZh },
} satisfies CliModule;

export default worldCliModule;

export { worldEn, worldZh, type WorldMessages } from "./world.messages.js";
export {
  deriveScopeParts,
  discoverLocalPenguinServer,
  registerWorldCliCommand,
  resolveLocalServerCandidates,
  runWorldCli,
  type DerivedScopeParts,
  type DiscoverLocalServerOptions,
  type LocalServerDiscoveryResult,
  type WorldCliIo,
} from "./world-entry.js";
