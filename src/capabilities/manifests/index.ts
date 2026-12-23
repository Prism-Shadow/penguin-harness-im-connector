/**
 * Registry aggregating all built-in platform manifests, setup guides, and
 * consumer manifests without any external runtime delegation.
 */

import type {
  WorldPlatform,
  WorldPlatformManifest,
  WorldPlatformSetupGuide,
  WorldPromptExample,
} from "../../shared/vocabulary.js";
import { BOARD_PLATFORM_MANIFEST, WORLD_PLATFORMS } from "./shared.js";
import { QQ_PLATFORM_MANIFEST, QQ_SETUP_GUIDE } from "./qq.js";
import { FEISHU_PLATFORM_MANIFEST, FEISHU_SETUP_GUIDE } from "./feishu.js";
import { TELEGRAM_PLATFORM_MANIFEST, TELEGRAM_SETUP_GUIDE } from "./telegram.js";
import { DISCORD_PLATFORM_MANIFEST, DISCORD_SETUP_GUIDE } from "./discord.js";
import { WECHAT_PLATFORM_MANIFEST, WECHAT_SETUP_GUIDE } from "./wechat.js";
import { GITHUB_PLATFORM_MANIFEST, GITHUB_SETUP_GUIDE } from "./github.js";

export {
  WORLD_PLATFORMS,
  PLATFORM_DISPLAY_LABELS,
  DELIVERY_STATE_LABELS,
  BOARD_PLATFORM_MANIFEST,
  PENGUIN_IM_CONSUMER_MANIFEST,
  PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST,
  BOARD_AUDIT_CONSUMER_MANIFEST,
  getConsumerManifest,
} from "./shared.js";

export const PLATFORM_SETUP_GUIDES: Readonly<Record<WorldPlatform, WorldPlatformSetupGuide>> = {
  qq: QQ_SETUP_GUIDE,
  feishu: FEISHU_SETUP_GUIDE,
  telegram: TELEGRAM_SETUP_GUIDE,
  discord: DISCORD_SETUP_GUIDE,
  wechat: WECHAT_SETUP_GUIDE,
  github: GITHUB_SETUP_GUIDE,
};

export const BUILTIN_PLATFORM_MANIFESTS: Readonly<Record<string, WorldPlatformManifest>> = {
  qq: QQ_PLATFORM_MANIFEST,
  feishu: FEISHU_PLATFORM_MANIFEST,
  telegram: TELEGRAM_PLATFORM_MANIFEST,
  discord: DISCORD_PLATFORM_MANIFEST,
  wechat: WECHAT_PLATFORM_MANIFEST,
  github: GITHUB_PLATFORM_MANIFEST,
  board: BOARD_PLATFORM_MANIFEST,
};

/** Returns the built-in manifest for a platform, or a safe generic custom manifest. */
export function getPlatformManifest(platform: string): WorldPlatformManifest {
  return (
    BUILTIN_PLATFORM_MANIFESTS[platform] ?? {
      platform,
      adapter: `${platform}-custom`,
      readOnly: false,
      supportedResources: [
        { kind: "private", maxDepth: 1 },
        { kind: "group", maxDepth: 1 },
      ],
      supportedEvents: [{ type: "message.created", versions: [1] }],
      requiredActions: ["reply"],
      optionalActions: [],
      platformSpecificActions: [],
    }
  );
}

/** Returns plain-Chinese setup guides for all built-in IM platforms. */
export function getSetupGuides(): Record<WorldPlatform, WorldPlatformSetupGuide> {
  const result = {} as Record<WorldPlatform, WorldPlatformSetupGuide>;
  for (const platform of WORLD_PLATFORMS) {
    result[platform] = { ...PLATFORM_SETUP_GUIDES[platform] };
  }
  return result;
}

/**
 * Returns 4–6 natural-language prompt examples tailored to the platform and
 * optional human-readable `chatLabel`.
 */
export function getScopePromptExamples(
  platform: WorldPlatform,
  chatLabel?: string,
): WorldPromptExample[] {
  const base = PLATFORM_SETUP_GUIDES[platform].promptExamples ?? [];
  const trimmed = chatLabel?.trim();
  const shouldPersonalize =
    Boolean(trimmed) &&
    trimmed !== "群聊" &&
    trimmed !== "私聊" &&
    trimmed !== "这个群";

  return base.map((item) => ({
    ...item,
    prompt: shouldPersonalize
      ? item.prompt.replace(/这个群/g, `「${trimmed}」`)
      : item.prompt,
  }));
}
