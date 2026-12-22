/**
 * Platform Frame Normalizers barrel and typed dispatcher map.
 */
import type { WorldPlatform } from "../../shared/vocabulary.js";
import { normalizeDiscordFrame } from "./discord.js";
import { normalizeFeishuFrame } from "./feishu.js";
import { normalizeGitHubFrame } from "./github.js";
import { normalizeQqFrame } from "./qq.js";
import type {
  KnownBotSelfIdentity,
  NormalizedFrame,
  PlatformFrameNormalizer,
  WorldIngestRequest,
} from "./shared.js";
import { normalizeTelegramFrame } from "./telegram.js";
import { normalizeWechatFrame } from "./wechat.js";

export * from "./shared.js";
export { normalizeQqFrame } from "./qq.js";
export { normalizeFeishuFrame } from "./feishu.js";
export { normalizeTelegramFrame } from "./telegram.js";
export { normalizeDiscordFrame } from "./discord.js";
export { normalizeWechatFrame } from "./wechat.js";
export { normalizeGitHubFrame } from "./github.js";
export { normalizeNonMessageFrame } from "./non-message-normalizer.js";

export const PLATFORM_FRAME_NORMALIZERS: Readonly<Record<WorldPlatform, PlatformFrameNormalizer>> = {
  qq: normalizeQqFrame,
  feishu: normalizeFeishuFrame,
  telegram: normalizeTelegramFrame,
  discord: normalizeDiscordFrame,
  wechat: normalizeWechatFrame,
  github: normalizeGitHubFrame,
};

/** Normalizes any supported platform frame via `PLATFORM_FRAME_NORMALIZERS`. */
export function normalizePlatformFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const normalizer = PLATFORM_FRAME_NORMALIZERS[req.platform] ?? normalizeWechatFrame;
  return normalizer(req, nowMs, knownBotSelf);
}
