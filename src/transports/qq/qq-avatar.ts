/**
 * QQ Open Platform v2 avatar resolver (L2):
 * - `user`: official QQ Open Platform OpenID avatar URL `https://q.qlogo.cn/qqapp/{appId}/{openid}/100`
 * - `bot`: `GET /users/@me` `avatar` field (falling back to q.qlogo.cn bot app avatar)
 * - `chat`: returns `null` honestly (QQ Open Platform v2 does not expose a group_openid avatar API)
 */

import { fetchSafeAvatarImage } from "../avatar-cache.js";
import type { WorldAvatarPayload, WorldTransportAvatarRequest } from "../types.js";

export interface QQAvatarHost {
  readonly appId: string;
  readonly botId: string;
  fetchBotAvatarUrl(): Promise<string | null>;
}

const SAFE_QQ_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;

export async function resolveQQAvatar(
  host: QQAvatarHost,
  req: WorldTransportAvatarRequest,
): Promise<WorldAvatarPayload | null> {
  if (req.kind === "chat") {
    // QQ Open Platform v2 has no public group avatar API for group_openid.
    return null;
  }

  if (req.kind === "bot") {
    const botUrl = await host.fetchBotAvatarUrl().catch(() => null);
    if (botUrl) {
      const fromApi = await fetchSafeAvatarImage(botUrl, { source: "qq.bot" });
      if (fromApi) return fromApi;
    }
    if (SAFE_QQ_ID_RE.test(host.appId)) {
      return fetchSafeAvatarImage(
        `https://q.qlogo.cn/qqapp/${encodeURIComponent(host.appId)}/${encodeURIComponent(host.appId)}/100`,
        { source: "qq.qlogo.bot" },
      );
    }
    return null;
  }

  // kind === "user"
  const openid = req.targetId.trim();
  if (!openid || !SAFE_QQ_ID_RE.test(openid) || !SAFE_QQ_ID_RE.test(host.appId)) {
    return null;
  }
  return fetchSafeAvatarImage(
    `https://q.qlogo.cn/qqapp/${encodeURIComponent(host.appId)}/${encodeURIComponent(openid)}/100`,
    { source: "qq.qlogo.user" },
  );
}
