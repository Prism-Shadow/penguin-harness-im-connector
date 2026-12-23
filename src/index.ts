/**
 * `@penguinharness/world` plugin entry (server half, `.`): declares the plugin card &
 * bundled `world-collaboration` Skill for `PluginLibraryModule` (`WorldPlugin`), and
 * boots `WorldPluginModule` to mount `/api/world` + `/api/world/webhooks`, manage its
 * independent `world-plugin.db` SQLite store, run 6-platform live transports, and register
 * the 18 World Agent Tools + 3-tier member sandbox guard.
 */
import { Component } from "@prismshadow/penguin-core/plugin";
import type { Plugin } from "@prismshadow/penguin-core/plugin";
import { WorldPluginModule } from "./server/module.js";

/**
 * Data-only plugin metadata read from `ifaces.json` by the Penguin plugin library.
 */
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "world.card",
        title: "World",
        titleZh: "World 跨平台智能体接入",
        descriptionZh:
          "将 Penguin 智能体安全接入 Discord、Telegram、GitHub、QQ、飞书与微信，提供独立 SQLite 持久化、双向过滤脚本、本地可视化审批队列、18 个可控 Agent 工具以及 3 级群友安全沙箱。",
        shortDescription:
          "Connect Penguin agents across Discord, Telegram, GitHub, QQ, Feishu, and WeChat.",
        shortDescriptionZh: "跨平台连接 Discord、Telegram、GitHub、QQ、飞书与微信智能体协作。",
        category: "office-productivity",
        icon: "icon.svg",
        preinstall: true,
        quickStart: {
          prompt:
            "Check my World multi-platform bot status and help me connect a Discord, Telegram, GitHub, or IM bot safely.",
          promptZh:
            "帮我查看当前 World 跨平台机器人状态，并引导我安全接入一个 Discord / Telegram / GitHub / IM 机器人。",
          skills: ["world-collaboration"],
        },
      },
    ],
    "PluginLibraryModule.skills": [
      {
        id: "world.skill.collaboration",
        name: "world-collaboration",
        path: "skills/world-collaboration",
      },
    ],
  },
})
export class WorldPlugin {}

export default { modules: [WorldPlugin, WorldPluginModule] } satisfies Plugin;
