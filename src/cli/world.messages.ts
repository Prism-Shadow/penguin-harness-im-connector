/**
 * Messages for `penguin world`, the World plugin's CLI module (`./cli`).
 * Handed to the CLI host via `worldCliModule.messages` so both locales are available.
 */
import type { CliCommandMessages } from "@prismshadow/penguin-core/cli";

/** The message bundle the World CLI reads: the CLI host's locale plus the world group. */
export type WorldMessages = CliCommandMessages & WorldText;

export interface WorldText {
  world: {
    desc: string;
    missingStandaloneCli: string;
    launchFailed(message: string): string;
    unsupportedServerSubcommand(cmd: string): string;
  };
}

export const worldEn: WorldText = {
  world: {
    desc: "Manage World IM/GitHub bots, bindings, filters, history, and actions",
    missingStandaloneCli:
      "Could not locate world-im CLI (world-im/src/cli.mjs). Set WORLD_CLI_PATH or place world-im beside this repository.",
    launchFailed: (message) => `Failed to launch world-im CLI: ${message}`,
    unsupportedServerSubcommand: (cmd) =>
      `服务端同步模式下不支持子命令「${cmd}」（支持：status、ls、history、cursor、auth、filter、guide、handover、workers、stop、relay、ask、sessions、binding、hook、explain、call、controllers、security、approvals）。`,
  },
};

export const worldZh: WorldText = {
  world: {
    desc: "管理 World 多平台机器人、绑定规则、双向过滤脚本、历史记录与平台动作",
    missingStandaloneCli:
      "Could not locate world-im CLI (world-im/src/cli.mjs). Set WORLD_CLI_PATH or place world-im beside this repository.",
    launchFailed: (message) => `Failed to launch world-im CLI: ${message}`,
    unsupportedServerSubcommand: (cmd) =>
      `服务端同步模式下不支持子命令「${cmd}」（支持：status、ls、history、cursor、auth、filter、guide、handover、workers、stop、relay、ask、sessions、binding、hook、explain、call、controllers、security、approvals）。`,
  },
};
