/**
 * Localized CLI messages for `penguin world`, the standalone World plugin's CLI module (`./cli`).
 * Handed to the CLI host via `worldCliModule.messages` so both English and Chinese locales work.
 */
import type { CliCommandMessages } from "@prismshadow/penguin-core/cli";

/** The message bundle the World CLI reads: the CLI host's locale plus the world group. */
export type WorldMessages = CliCommandMessages & WorldText;

/** Localized user-facing strings owned by `penguin world`. */
export interface WorldText {
  world: {
    desc: string;
    localServerNotFound(probedUrls: readonly string[]): string;
    unsupportedServerSubcommand(cmd: string): string;
  };
}

/** English locale message table for `penguin world`. */
export const worldEn: WorldText = {
  world: {
    desc: "Manage World IM/GitHub bots, bindings, filters, history, and actions",
    localServerNotFound: (probedUrls) =>
      [
        `No running local Penguin Server was found${probedUrls.length > 0 ? ` (probed: ${probedUrls.join(", ")})` : ""}.`,
        "Start Penguin Server first, or point the CLI to a running instance:",
        "  1. CLI flag: penguin world --server http://127.0.0.1:7364 <subcommand>",
        "  2. Environment: PENGUIN_SERVER_URL=http://127.0.0.1:7364",
        "Tip: run `penguin world --help` to view all subcommands offline.",
      ].join("\n"),
    unsupportedServerSubcommand: (cmd) =>
      `Unsupported subcommand "${cmd}" (supported: status, ls, history, cursor, auth, filter, ext, guide, recipes, handover, workers, stop, relay, ask, sessions, binding, hook, explain, call, controllers, security, approvals).`,
  },
};

/** Chinese locale message table for `penguin world`. */
export const worldZh: WorldText = {
  world: {
    desc: "管理 World 多平台机器人、绑定规则、双向过滤脚本、历史记录与平台动作",
    localServerNotFound: (probedUrls) =>
      [
        `未检测到运行中的本地 Penguin Server${probedUrls.length > 0 ? `（已探测：${probedUrls.join("、")}）` : ""}。`,
        "请先启动 Penguin Server，或通过以下方式显式指定服务端地址：",
        "  1. 命令行参数：penguin world --server http://127.0.0.1:7364 <子命令>",
        "  2. 环境变量：设置 PENGUIN_SERVER_URL=http://127.0.0.1:7364",
        "提示：运行 `penguin world --help` 可离线查看全部子命令用法。",
      ].join("\n"),
    unsupportedServerSubcommand: (cmd) =>
      `不支持子命令「${cmd}」（支持：status、ls、history、cursor、auth、filter、ext、guide、recipes、handover、workers、stop、relay、ask、sessions、binding、hook、explain、call、controllers、security、approvals）。`,
  },
};
