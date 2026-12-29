import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import {
  detectRasterImageMime,
  fetchSafeAvatarImage,
  WorldAvatarCache,
} from "../src/transports/avatar-cache.js";
import { resolveDiscordAvatar } from "../src/transports/discord/discord-avatar.js";
import { resolveFeishuAvatar } from "../src/transports/feishu/feishu-enrichment.js";
import { resolveQQAvatar } from "../src/transports/qq/qq-avatar.js";
import { GitHubWorldTransport } from "../src/transports/github/github-transport.js";
import { TelegramWorldTransport } from "../src/transports/telegram/telegram-transport.js";
import { registerOverviewRoutes } from "../src/server/routes/overview-routes.js";
import { createRouteFallbackState } from "../src/server/routes/shared.js";

// Valid 1x1 PNG header + minimal payload (>= 12 bytes)
const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const SAMPLE_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("World reusable avatar resolver & cache", () => {
  it("verifies raster magic bytes and rejects SVG/HTML/JSON payloads", () => {
    assert.equal(detectRasterImageMime(SAMPLE_PNG), "image/png");
    assert.equal(detectRasterImageMime(SAMPLE_JPEG), "image/jpeg");
    assert.equal(detectRasterImageMime(SAMPLE_SVG), null);
    assert.equal(detectRasterImageMime(Buffer.from('{"error":"not found"}')), null);
    assert.equal(detectRasterImageMime(Buffer.from("short")), null);
  });

  it("caches avatars in memory and disk, deduplicates concurrent fetches, and supports refresh", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "world-avatar-cache-"));
    try {
      let calls = 0;
      const cache = new WorldAvatarCache({ cacheDir: tmpDir, positiveTtlMs: 60_000, negativeTtlMs: 5_000 });
      const req = { platform: "qq" as const, botId: "1906706705", kind: "user" as const, targetId: "OPENID_ABC123" };

      const fetcher = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return { data: SAMPLE_PNG, mimeType: "image/png", etag: "etag123", source: "test" };
      };

      // Concurrent calls share a single in-flight fetch
      const [a, b] = await Promise.all([cache.resolve(req, fetcher), cache.resolve(req, fetcher)]);
      assert.equal(calls, 1);
      assert.equal(a?.mimeType, "image/png");
      assert.equal(b?.etag, "etag123");

      // Second cold instance reads from disk without calling fetcher
      const coldCache = new WorldAvatarCache({ cacheDir: tmpDir, positiveTtlMs: 60_000 });
      const fromDisk = await coldCache.resolve(req, fetcher);
      assert.equal(calls, 1);
      assert.equal(fromDisk?.etag, "etag123");

      // Refresh bypasses cache
      await coldCache.resolve(req, fetcher, { refresh: true });
      assert.equal(calls, 2);

      // Negative cache prevents repeated misses
      let missCalls = 0;
      const missReq = { platform: "qq" as const, botId: "1906706705", kind: "chat" as const, targetId: "GROUP1" };
      assert.equal(await cache.resolve(missReq, async () => { missCalls++; return null; }), null);
      assert.equal(await cache.resolve(missReq, async () => { missCalls++; return null; }), null);
      assert.equal(missCalls, 1);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects non-raster responses in fetchSafeAvatarImage", async () => {
    await withMockFetch(
      () => new Response(SAMPLE_SVG, { status: 200, headers: { "content-type": "image/svg+xml" } }),
      async () => {
        const res = await fetchSafeAvatarImage("https://example.test/evil.svg");
        assert.equal(res, null);
      },
    );
  });

  it("resolves QQ user & bot avatars and honestly returns null for QQ group chat", async () => {
    await withMockFetch(
      (url) => {
        if (url.startsWith("https://q.qlogo.cn/qqapp/1906706705/USEROPENID99/100")) {
          return new Response(SAMPLE_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const host = { appId: "1906706705", botId: "1906706705", fetchBotAvatarUrl: async () => null };
        const userImg = await resolveQQAvatar(host, { kind: "user", targetId: "USEROPENID99" });
        assert.equal(userImg?.mimeType, "image/jpeg");
        assert.equal(userImg?.source, "qq.qlogo.user");

        const chatImg = await resolveQQAvatar(host, { kind: "chat", targetId: "GROUPOPENID" });
        assert.equal(chatImg, null);
      },
    );
  });

  it("resolves Feishu bot, chat, and user avatars with graceful null on 403", async () => {
    await withMockFetch(
      (url) => {
        if (url === "https://img.feishu.test/chat.png") {
          return new Response(SAMPLE_PNG, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const fakeHost = {
          apiBaseUrl: "https://open.feishu.cn",
          secrets: [],
          getBotOpenId: () => "ou_bot",
          getTenantAccessToken: async () => "t-token",
          apiJson: async (_m: string, pathStr: string) => {
            if (pathStr.includes("/im/v1/chats/oc_123")) {
              return { ok: true, status: 200, data: { avatar: "https://img.feishu.test/chat.png" } };
            }
            return { ok: false, status: 403, code: 99991672 };
          },
        };
        const chatImg = await resolveFeishuAvatar(fakeHost as never, { kind: "chat", targetId: "oc_123" });
        assert.equal(chatImg?.mimeType, "image/png");

        const deniedUser = await resolveFeishuAvatar(fakeHost as never, { kind: "user", targetId: "ou_denied" });
        assert.equal(deniedUser, null);
      },
    );
  });

  it("resolves Discord user & guild icon via CDN", async () => {
    await withMockFetch(
      (url) => {
        if (url.endsWith("/guilds/999888777")) {
          return new Response(JSON.stringify({ id: "999888777", icon: "a_iconhash" }), { status: 200 });
        }
        if (url.startsWith("https://cdn.discordapp.com/icons/999888777/a_iconhash.png")) {
          return new Response(SAMPLE_PNG, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const img = await resolveDiscordAvatar(
          {
            apiBaseUrl: "https://discord.com/api/v10",
            authHeaders: () => ({ authorization: "Bot test" }),
            fetchChannelMeta: async () => ({ id: "12345678", guildId: "999888777" }),
          },
          { kind: "chat", targetId: "12345678" },
        );
        assert.equal(img?.mimeType, "image/png");
        assert.equal(img?.source, "discord.guild");
      },
    );
  });

  it("proxies Telegram avatar bytes server-side without exposing bot token", async () => {
    const secretToken = "123456:SUPER_SECRET_TG_TOKEN";
    await withMockFetch(
      (url) => {
        if (url.includes("/getChat")) {
          return new Response(JSON.stringify({ ok: true, result: { photo: { small_file_id: "file_abc" } } }), { status: 200 });
        }
        if (url.includes("/getFile")) {
          return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/small.jpg" } }), { status: 200 });
        }
        if (url.includes(`/file/bot${secretToken}/photos/small.jpg`)) {
          return new Response(SAMPLE_JPEG, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const transport = new TelegramWorldTransport({
          botId: "123456",
          credentials: { botToken: secretToken },
          callbacks: { onInbound: () => {} },
        });
        const img = await transport.resolveAvatar({ kind: "chat", targetId: "-1009999" });
        assert.equal(img?.mimeType, "image/jpeg");
        assert.ok(!JSON.stringify({ source: img?.source, etag: img?.etag }).includes(secretToken));
      },
    );
  });

  it("serves GET /api/world/avatar with ETag/304, nosniff, and 404 fallback", async () => {
    const app = new Hono<AppEnv>();
    const fakeController = {
      resolveAvatar: async (req: { targetId: string }) =>
        req.targetId === "hit"
          ? { data: SAMPLE_PNG, mimeType: "image/png", etag: "abc123etag", source: "test" }
          : null,
    };
    registerOverviewRoutes(
      app,
      {
        worldState: { listAccounts: () => [], getGlobalSettings: () => ({}) } as never,
        messagingHistory: {} as never,
        controller: fakeController as never,
      },
      createRouteFallbackState(),
    );

    const hit = await app.request("/avatar?platform=qq&botId=123&kind=user&targetId=hit");
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get("content-type"), "image/png");
    assert.equal(hit.headers.get("etag"), '"abc123etag"');
    assert.equal(hit.headers.get("x-content-type-options"), "nosniff");

    const notModified = await app.request("/avatar?platform=qq&botId=123&kind=user&targetId=hit", {
      headers: { "if-none-match": '"abc123etag"' },
    });
    assert.equal(notModified.status, 304);

    const miss = await app.request("/avatar?platform=qq&botId=123&kind=chat&targetId=miss");
    assert.equal(miss.status, 404);
  });

  it("resolves GitHub numeric user/bot IDs via /user/:id canonical avatar_url (App /in/:appId)", async () => {
    await withMockFetch(
      (url) => {
        if (url === "https://api.github.com/user/58596630") {
          return new Response(
            JSON.stringify({
              id: 58596630,
              login: "sourcery-ai[bot]",
              type: "Bot",
              avatar_url: "https://avatars.githubusercontent.com/in/48477?v=4",
            }),
            { status: 200 },
          );
        }
        if (url === "https://avatars.githubusercontent.com/in/48477?v=4") {
          return new Response(SAMPLE_PNG, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const gh = new GitHubWorldTransport({
          botId: "6296498",
          credentials: { token: "ghp_test_token_12345" },
          callbacks: { onInbound: () => {} },
        });
        const img = await gh.resolveAvatar({ kind: "user", targetId: "58596630" });
        assert.equal(img?.mimeType, "image/png");
        assert.equal(img?.source, "github.user");
      },
    );
  });
});
