import { describe, expect, it, vi } from "vitest";
import {
  evaluateExplain,
  platformSupportsMessageEdit,
  platformSupportsMessageRecall,
} from "../src/capabilities/index.js";
import { normalizeNonMessageFrame } from "../src/engine/normalizers/non-message-normalizer.js";
import type { WorldPlatform } from "../src/shared/vocabulary.js";
import {
  DiscordGatewayClient,
  type DiscordGatewayHost,
} from "../src/transports/discord/discord-gateway.js";
import { FeishuWorldTransport } from "../src/transports/feishu/feishu-transport.js";
import { GitHubAuthClient } from "../src/transports/github/github-auth.js";
import {
  pollRepoOnce,
  seedBaselineForRepo,
  type GitHubPollerContext,
} from "../src/transports/github/github-poller.js";
import {
  TELEGRAM_ALLOWED_UPDATES,
  TelegramPollingController,
  type TelegramPollingHost,
} from "../src/transports/telegram/telegram-polling.js";
import type { WorldTransportInboundPayload } from "../src/transports/types.js";

describe("Round 41 C47 Part 1: L0/L2/L3 Message Edit & Recall Standardization", () => {
  describe("L3 honest capability matrix", () => {
    const allPlatforms: WorldPlatform[] = [
      "feishu",
      "discord",
      "qq",
      "telegram",
      "github",
      "wechat",
    ];

    it("reports honest platformSupportsMessageRecall across all 6 platforms", () => {
      const result = Object.fromEntries(
        allPlatforms.map((p) => [p, platformSupportsMessageRecall(p)]),
      );
      expect(result).toEqual({
        feishu: true,
        discord: true,
        qq: true,
        telegram: false,
        github: false,
        wechat: false,
      });
    });

    it("reports honest platformSupportsMessageEdit across all 6 platforms", () => {
      const result = Object.fromEntries(
        allPlatforms.map((p) => [p, platformSupportsMessageEdit(p)]),
      );
      expect(result).toEqual({
        feishu: true,
        discord: true,
        telegram: true,
        github: true,
        qq: false,
        wechat: false,
      });
    });

    it("labels notice/message_edit cleanly in explain pipeline", () => {
      const res = evaluateExplain(
        {
          platform: "discord",
          chatKind: "group",
          eventKind: "notice",
          eventSubType: "message_edit",
        },
        {
          bindings: [],
          accounts: [],
          isHistoryRetained: () => false,
        },
      );
      expect(res.pipelineSteps?.[0]?.fact).toContain("消息编辑 (notice/message_edit)");
    });
  });

  describe("L4 normalizeNonMessageFrame for message_edit across 4 platforms", () => {
    const fixedNow = "2026-12-23T08:00:00.000Z";

    it("normalizes Feishu im.message.updated_v1 with JSON content and raw string content", () => {
      const jsonEvt = normalizeNonMessageFrame(
        "feishu",
        "fs_bot",
        {
          header: { event_id: "evt_fs_edit_1", event_type: "im.message.updated_v1" },
          event: {
            message_id: "om_msg_100",
            chat_id: "oc_group_1",
            chat_type: "group",
            content: JSON.stringify({ text: "修改后的飞书消息" }),
            operator_id: { open_id: "ou_alice" },
            sender: { sender_id: { open_id: "ou_alice" }, name: "Alice" },
          },
        },
        fixedNow,
      );
      expect(jsonEvt).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        eventId: "evt_fs_edit_1",
        platform: "feishu",
        botId: "fs_bot",
        scopeKey: "feishu/fs_bot/group/oc_group_1",
        chatId: "oc_group_1",
        chatKind: "group",
        targetMessageId: "om_msg_100",
        text: "修改后的飞书消息",
        senderId: "ou_alice",
        senderLabel: "Alice",
        timestamp: fixedNow,
      });

      const rawEvt = normalizeNonMessageFrame(
        "feishu",
        "fs_bot",
        {
          header: { event_type: "im.message.updated_v1" },
          event: {
            message_id: "om_msg_101",
            chat_id: "oc_dm_1",
            chat_type: "p2p",
            content: "plain text fallback",
            operator_id: "ou_bob",
          },
        },
        fixedNow,
      );
      expect(rawEvt).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        scopeKey: "feishu/fs_bot/private/oc_dm_1",
        targetMessageId: "om_msg_101",
        text: "plain text fallback",
        senderId: "ou_bob",
      });
    });

    it("normalizes Discord MESSAGE_UPDATE for genuine edits and rejects embed unfurls", () => {
      const realEdit = normalizeNonMessageFrame(
        "discord",
        "dc_bot",
        {
          t: "MESSAGE_UPDATE",
          d: {
            id: "1234567890",
            channel_id: "ch_parent",
            thread_id: "th_sub_42",
            guild_id: "g_1",
            channel_name: "general",
            content: "edited discord content",
            edited_timestamp: "2026-12-23T08:01:00.000Z",
            author: { id: "u_99", username: "bob", global_name: "Bob" },
          },
        },
        fixedNow,
      );
      expect(realEdit).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        platform: "discord",
        botId: "dc_bot",
        scopeKey: "discord/dc_bot/group/ch_parent/thread/th_sub_42",
        chatId: "ch_parent",
        threadId: "th_sub_42",
        targetMessageId: "1234567890",
        text: "edited discord content",
        senderId: "u_99",
        senderLabel: "Bob",
      });

      // Embed unfurl: edited_timestamp is null/absent -> must return null
      const unfurl = normalizeNonMessageFrame(
        "discord",
        "dc_bot",
        {
          t: "MESSAGE_UPDATE",
          d: {
            id: "1234567890",
            channel_id: "ch_parent",
            guild_id: "g_1",
            content: "https://example.com",
            edited_timestamp: null,
            embeds: [{ title: "Example" }],
            author: { id: "u_99", username: "bob" },
          },
        },
        fixedNow,
      );
      expect(unfurl).toBeNull();

      // Missing content string -> must return null
      const noContent = normalizeNonMessageFrame(
        "discord",
        "dc_bot",
        {
          t: "MESSAGE_UPDATE",
          d: {
            id: "1234567890",
            channel_id: "ch_parent",
            guild_id: "g_1",
            edited_timestamp: "2026-12-23T08:01:00.000Z",
            author: { id: "u_99", username: "bob" },
          },
        },
        fixedNow,
      );
      expect(noContent).toBeNull();
    });

    it("normalizes Telegram edited_message (with topic scopeKey) and edited_channel_post", () => {
      const editedTopic = normalizeNonMessageFrame(
        "telegram",
        "tg_bot",
        {
          update_id: 9001,
          edited_message: {
            message_id: 555,
            message_thread_id: 77,
            edit_date: 1766476860,
            chat: { id: -100123456, type: "supergroup", title: "Dev Forum" },
            from: { id: 42, first_name: "Ada", last_name: "Lovelace" },
            text: "updated telegram text",
          },
        },
        fixedNow,
      );
      expect(editedTopic).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        eventId: "tg_edit_9001_1766476860",
        platform: "telegram",
        botId: "tg_bot",
        scopeKey: "telegram/tg_bot/group/-100123456/topic/77",
        chatId: "-100123456",
        threadId: "77",
        targetMessageId: "555",
        text: "updated telegram text",
        senderId: "42",
        senderLabel: "Ada Lovelace",
      });

      const editedChannel = normalizeNonMessageFrame(
        "telegram",
        "tg_bot",
        {
          update_id: 9002,
          edited_channel_post: {
            message_id: 888,
            edit_date: 1766476900,
            chat: { id: -100999, type: "channel", title: "Release Notes" },
            caption: "updated caption",
          },
        },
        fixedNow,
      );
      expect(editedChannel).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        eventId: "tg_edit_9002_1766476900",
        scopeKey: "telegram/tg_bot/group/-100999",
        targetMessageId: "888",
        text: "updated caption",
      });
    });

    it("normalizes GitHub issue_comment edited frames for Issues and PRs", () => {
      const issueEdit = normalizeNonMessageFrame(
        "github",
        "gh_bot",
        {
          event: "issue_comment",
          action: "edited",
          repository: { full_name: "acme/penguin" },
          issue: { number: 42 },
          comment: {
            id: 777001,
            body: "fixed typo in comment",
            updated_at: "2026-12-23T08:05:00Z",
            user: { id: 101, login: "octocat" },
          },
        },
        fixedNow,
      );
      expect(issueEdit).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        eventId: "gh_edit_777001_2026-12-23T08:05:00Z",
        platform: "github",
        botId: "gh_bot",
        scopeKey: "github/gh_bot/repo/acme/penguin/issue/42",
        chatId: "acme/penguin",
        threadId: "42",
        targetMessageId: "777001",
        text: "fixed typo in comment",
        senderId: "101",
        senderLabel: "octocat",
      });

      const prEdit = normalizeNonMessageFrame(
        "github",
        "gh_bot",
        {
          event: "issue_comment",
          action: "edited",
          repository: { full_name: "acme/penguin" },
          issue: { number: 99, pull_request: {} },
          comment: {
            id: 888002,
            body: "updated PR comment",
            updated_at: "2026-12-23T08:06:00Z",
            user: { id: 202, login: "reviewer" },
          },
        },
        fixedNow,
      );
      expect(prEdit?.scopeKey).toBe("github/gh_bot/repo/acme/penguin/pr/99");
      expect(prEdit?.eventId).toBe("gh_edit_888002_2026-12-23T08:06:00Z");
    });
  });

  describe("L2 Transports: Discord, Telegram, Feishu, and GitHub edit forwarding", () => {
    it("Discord gateway filters embed unfurls, bot self-edits, and duplicate MESSAGE_UPDATEs", async () => {
      const inbound: WorldTransportInboundPayload[] = [];
      const host: DiscordGatewayHost = {
        botId: "dc_bot_1",
        botToken: "",
        apiBaseUrl: "http://127.0.0.1:1",
        secrets: [],
        reconnectBaseMs: 100,
        reconnectMaxMs: 1000,
        callbacks: {
          onInbound: (p) => {
            inbound.push(p);
          },
        },
        authHeaders: () => ({}),
        getStatus: () => ({
          platform: "discord",
          botId: "dc_bot_1",
          mode: "live",
          state: "connected",
          stateLabel: "已连接",
          reconnectAttempts: 0,
        }),
        setStatus: () => {},
        getSelfId: () => "bot_self_999",
        setSelfId: () => {},
        getApplicationId: () => "bot_self_999",
        setApplicationId: () => {},
        downloadAttachment: async () => null,
      };

      const gw = new DiscordGatewayClient(host);
      gw.cacheChannelRecord({ id: "ch_10", name: "dev", type: 0, guild_id: "g_10" });
      const dispatch = (payload: Record<string, unknown>) =>
        (
          gw as unknown as {
            handleDispatchEvent: (p: Record<string, unknown>) => Promise<void>;
          }
        ).handleDispatchEvent(payload);

      // 1. Embed unfurl (no edited_timestamp) -> ignored
      await dispatch({
        t: "MESSAGE_UPDATE",
        d: {
          id: "m_1",
          channel_id: "ch_10",
          guild_id: "g_10",
          content: "check https://example.com",
          edited_timestamp: null,
          embeds: [{ url: "https://example.com" }],
          author: { id: "u_1", username: "alice" },
        },
      });
      expect(inbound).toHaveLength(0);

      // 2. Bot self-edit -> ignored
      await dispatch({
        t: "MESSAGE_UPDATE",
        d: {
          id: "m_2",
          channel_id: "ch_10",
          guild_id: "g_10",
          content: "bot updated",
          edited_timestamp: "2026-12-23T08:10:00Z",
          author: { id: "bot_self_999", username: "mybot", bot: true },
        },
      });
      expect(inbound).toHaveLength(0);

      // 3. Genuine edit -> forwarded
      const genuinePayload = {
        t: "MESSAGE_UPDATE",
        s: 11,
        d: {
          id: "m_3",
          channel_id: "ch_10",
          guild_id: "g_10",
          content: "real edited text",
          edited_timestamp: "2026-12-23T08:11:00Z",
          author: { id: "u_1", username: "alice" },
        },
      };
      await dispatch(genuinePayload);
      expect(inbound).toHaveLength(1);
      expect(inbound[0]?.scopeKey).toBe("discord/dc_bot_1/group/ch_10");
      expect(inbound[0]?.frame.t).toBe("MESSAGE_UPDATE");

      // 4. Duplicate with identical edited_timestamp + content -> dropped
      await dispatch(genuinePayload);
      expect(inbound).toHaveLength(1);

      // 5. Subsequent edit with new edited_timestamp + content -> forwarded
      await dispatch({
        t: "MESSAGE_UPDATE",
        s: 12,
        d: {
          id: "m_3",
          channel_id: "ch_10",
          guild_id: "g_10",
          content: "real edited text v2",
          edited_timestamp: "2026-12-23T08:12:00Z",
          author: { id: "u_1", username: "alice" },
        },
      });
      expect(inbound).toHaveLength(2);
    });

    it("Telegram polling requests edited_message / edited_channel_post and forwards edits cleanly", async () => {
      expect(TELEGRAM_ALLOWED_UPDATES).toContain("edited_message");
      expect(TELEGRAM_ALLOWED_UPDATES).toContain("edited_channel_post");

      const inbound: WorldTransportInboundPayload[] = [];
      const capturedAllowed: unknown[] = [];

      const host: TelegramPollingHost = {
        botId: "tg_bot_1",
        secrets: [],
        pollIntervalMs: 50,
        isOfficialApi: false,
        explicitPollInterval: true,
        reconnectBaseMs: 100,
        reconnectMaxMs: 1000,
        mediaGroupDebounceMs: 100,
        callbacks: {
          onInbound: (p) => {
            inbound.push(p);
          },
        },
        topicNameCache: new Map(),
        getSelfId: () => "777",
        getStatus: () => ({
          platform: "telegram",
          botId: "tg_bot_1",
          mode: "live",
          state: "connected",
          stateLabel: "已连接",
          reconnectAttempts: 0,
        }),
        setStatus: () => {},
        callMethod: async <T>(method: string, payload?: Record<string, unknown>) => {
          if (method === "getUpdates") {
            capturedAllowed.push(payload?.allowed_updates);
            return { ok: true, status: 200, result: [] as unknown as T };
          }
          return { ok: true, status: 200 };
        },
        downloadAttachment: async () => null,
      };

      const poller = new TelegramPollingController(host);
      await poller.drainPendingUpdates({ maxUpdates: 10 });
      expect(capturedAllowed[0]).toEqual(
        expect.arrayContaining(["message", "edited_message", "edited_channel_post"]),
      );

      const processItem = (item: unknown) =>
        (poller as unknown as { processUpdateItem: (i: unknown) => Promise<void> }).processUpdateItem(
          item,
        );

      // Bot self-edit -> skipped
      await processItem({
        update_id: 100,
        edited_message: {
          message_id: 1,
          chat: { id: -1001, type: "supergroup" },
          from: { id: 777, is_bot: true },
          text: "bot edit",
        },
      });
      expect(inbound).toHaveLength(0);

      // Human topic edit -> forwarded preserving edited_message frame
      await processItem({
        update_id: 101,
        edited_message: {
          message_id: 2,
          message_thread_id: 33,
          edit_date: 1766477000,
          chat: { id: -1001, type: "supergroup", title: "Forum" },
          from: { id: 42, first_name: "Alice" },
          text: "edited text",
        },
      });
      expect(inbound).toHaveLength(1);
      expect(inbound[0]?.scopeKey).toBe("telegram/tg_bot_1/group/-1001/topic/33");
      expect(inbound[0]?.frame.edited_message).toBeDefined();
      expect(inbound[0]?.frame.message).toBeUndefined();

      // Channel post edit -> forwarded preserving edited_channel_post frame
      await processItem({
        update_id: 102,
        edited_channel_post: {
          message_id: 3,
          edit_date: 1766477010,
          chat: { id: -1002, type: "channel", title: "News" },
          text: "edited announcement",
        },
      });
      expect(inbound).toHaveLength(2);
      expect(inbound[1]?.frame.edited_channel_post).toBeDefined();
    });

    it("Feishu transport routes im.message.updated_v1 through non-message dispatch to onInbound", async () => {
      const inbound: WorldTransportInboundPayload[] = [];
      const transport = new FeishuWorldTransport({
        botId: "fs_bot_1",
        credentials: { appId: "cli_test", appSecret: "sec_test" },
        callbacks: {
          onInbound: (p) => {
            inbound.push(p);
          },
        },
      });

      await (
        transport as unknown as {
          dispatchFeishuPayload: (frame: Record<string, unknown>) => Promise<void>;
        }
      ).dispatchFeishuPayload({
        header: { event_id: "ev_fs_1", event_type: "im.message.updated_v1", app_id: "cli_test" },
        event: {
          message_id: "om_edit_1",
          chat_id: "oc_group_9",
          chat_type: "group",
          chat_name: "Ops",
          content: JSON.stringify({ text: "更新后内容" }),
          operator_id: { open_id: "ou_1" },
        },
      });

      expect(inbound).toHaveLength(1);
      expect(inbound[0]?.scopeKey).toBe("feishu/fs_bot_1/group/oc_group_9");
      const normalized = normalizeNonMessageFrame("feishu", "fs_bot_1", inbound[0]?.frame);
      expect(normalized).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        targetMessageId: "om_edit_1",
        text: "更新后内容",
      });
    });

    it("GitHub poller detects updated_at edit on previously seen comment with zero extra API calls", async () => {
      const inbound: WorldTransportInboundPayload[] = [];
      let currentComments: Array<Record<string, unknown>> = [
        {
          id: 5001,
          body: "initial comment",
          created_at: "2026-12-23T07:00:00Z",
          updated_at: "2026-12-23T07:00:00Z",
          issue_url: "https://api.github.com/repos/acme/penguin/issues/12",
          html_url: "https://github.com/acme/penguin/issues/12#issuecomment-5001",
          user: { id: 9, login: "alice", type: "User" },
        },
        {
          id: 5002,
          body: "bot comment",
          created_at: "2026-12-23T07:00:00Z",
          updated_at: "2026-12-23T07:00:00Z",
          issue_url: "https://api.github.com/repos/acme/penguin/issues/12",
          html_url: "https://github.com/acme/penguin/issues/12#issuecomment-5002",
          user: { id: 1, login: "penguin[bot]", type: "Bot" },
        },
      ];

      const requestedUrls: string[] = [];
      const auth = new GitHubAuthClient({
        credentials: { token: "ghp_test_token" },
        apiBaseUrl: "https://api.github.test",
      });
      vi.spyOn(auth, "fetchWithAuth").mockImplementation(async (url: string) => {
        requestedUrls.push(url);
        if (url.includes("/issues/comments")) {
          return new Response(JSON.stringify(currentComments), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const seenCommentUpdatedAt = new Map<string, string>();
      const ctx: GitHubPollerContext = {
        botId: "gh_bot_1",
        apiBaseUrl: "https://api.github.test",
        auth,
        seenCommentIds: new Set(),
        seenCommentUpdatedAt,
        seenIssueIds: new Set(),
        seenReviewCommentIds: new Set(),
        commentEtagByRepo: new Map(),
        issueEtagByRepo: new Map(),
        reviewCommentEtagByRepo: new Map(),
        lastPollSinceByRepo: new Map(),
        issueMetaCache: new Map([
          ["acme/penguin#12", { title: "Bug report", isPullRequest: false }],
        ]),
        isStopped: () => false,
        onInbound: (p) => {
          inbound.push(p);
        },
        getDiscussionsContext: () => ({
          botId: "gh_bot_1",
          auth,
          seenDiscussionIds: new Set(),
          seenDiscussionCommentIds: new Set(),
          discussionNodeIdCache: new Map(),
          discussionsUnavailableByRepo: new Map([["acme/penguin", "disabled"]]),
          isStopped: () => false,
          onInbound: () => {},
        }),
      };

      const ac = new AbortController();

      // Baseline seed records comment IDs and updated_at without emitting
      await seedBaselineForRepo(ctx, "acme/penguin", ac.signal);
      expect(inbound).toHaveLength(0);
      expect(seenCommentUpdatedAt.get("acme/penguin:5001")).toBe("2026-12-23T07:00:00Z");

      // Poll 1: unchanged updated_at -> zero emissions
      await pollRepoOnce(ctx, "acme/penguin", ac.signal);
      expect(inbound).toHaveLength(0);

      // Poll 2: human comment 5001 edited + bot comment 5002 edited -> only 5001 emitted, zero extra /issues/12 calls
      requestedUrls.length = 0;
      currentComments = [
        {
          ...currentComments[0],
          body: "edited comment body",
          updated_at: "2026-12-23T07:05:00Z",
        },
        {
          ...currentComments[1],
          body: "bot edited body",
          updated_at: "2026-12-23T07:05:00Z",
        },
      ];
      await pollRepoOnce(ctx, "acme/penguin", ac.signal);
      expect(inbound).toHaveLength(1);
      expect(inbound[0]?.scopeKey).toBe("github/gh_bot_1/repo/acme/penguin/issue/12");
      expect(inbound[0]?.frame).toMatchObject({
        event: "issue_comment",
        action: "edited",
      });
      // Verify zero extra per-issue REST calls were made during edit handling
      expect(requestedUrls.some((u) => /\/issues\/12(?:\?|$)/.test(u))).toBe(false);

      // Normalizer round-trip on the emitted poller frame
      const normalized = normalizeNonMessageFrame("github", "gh_bot_1", inbound[0]?.frame);
      expect(normalized).toMatchObject({
        kind: "notice",
        subType: "message_edit",
        targetMessageId: "5001",
        text: "edited comment body",
        scopeKey: "github/gh_bot_1/repo/acme/penguin/issue/12",
        eventId: "gh_edit_5001_2026-12-23T07:05:00Z",
      });

      // Poll 3: same updated_at again -> no duplicate edit event
      await pollRepoOnce(ctx, "acme/penguin", ac.signal);
      expect(inbound).toHaveLength(1);
    });
  });
});
