/**
 * `Settings › Plugins › World` settings section registration (`SettingsModule.sections`).
 */
import type { SettingsSectionCode } from "@prismshadow/penguin-web-plugin";
import { WorldSettingsPage } from "./components/WorldSettingsPage";

export const worldSettingsPage: SettingsSectionCode = {
  label: () => "World 跨平台设置",
  info: () => "全局群友安全档位、Worker 并发上限与 GitHub Webhook 密钥管理",
  Body: WorldSettingsPage,
};
