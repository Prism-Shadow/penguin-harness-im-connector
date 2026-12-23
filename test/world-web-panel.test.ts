/**
 * Unit, rendering, plugin-contract, and modular-boundary tests for `@penguinharness/world` web half (`src/web/**`).
 * Runs in pure Node/Vitest using `react-dom/server` (`renderToStaticMarkup`) with mocked host plugin shims.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorldBindingRecord,
  WorldBotInfo,
  WorldHookFilterRule,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../src/shared/vocabulary.js";

// ---------------------------------------------------------------------------
// Hoisted host-package stand-ins (pure Node/Vitest without host workspace DOM)
// ---------------------------------------------------------------------------
const mocks = vi.hoisted(() => {
  const apiFetchCalls: Array<{ path: string; options?: Record<string, unknown> }> = [];
  const registeredInlineCards = new Map<string, (ctx: Record<string, unknown>) => unknown>();
  const moduleMetas = new WeakMap<object, Record<string, unknown>>();
  const navigatedTo: string[] = [];
  const renderedButtons: Array<{ label: string; disabled?: boolean; onClick?: () => unknown }> = [];
  let dockScopeValue = "sess-dock-active";

  const apiFetch = vi.fn(async (reqPath: string, options?: Record<string, unknown>) => {
    apiFetchCalls.push({ path: reqPath, options });
    if (reqPath === "/api/world/filters") {
      return { filters: [], count: 0 };
    }
    if (/^\/api\/world\/filters\/[^/]+\/test$/.test(reqPath)) {
      const ruleName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        ok: true,
        result: {
          ok: true,
          ruleName,
          direction: "outbound",
          decision: {
            action: "send",
            textOverride: "测试自动回复：内网节点 [REDACTED_IP] 构建已完成，请查收。",
            reason: "已脱敏 1 处内网 IP",
          },
          durationMs: 14,
          stderr: "",
        },
      };
    }
    if (/^\/api\/world\/filters\/[^/]+\/revisions$/.test(reqPath)) {
      const ruleName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        ruleName,
        revisions: [
          {
            id: 2,
            ruleName,
            revision: 2,
            direction: "outbound",
            contentSha256: "abcdef1234567890abcdef",
            sourceCode: "export default () => ({ action: 'send' });",
            status: "active",
            note: "脱敏规则 v2",
            createdAt: "2026-12-21T02:00:00Z",
          },
          {
            id: 1,
            ruleName,
            revision: 1,
            direction: "outbound",
            contentSha256: "99887766554433221100aa",
            sourceCode: "export default () => ({ action: 'drop' });",
            status: "history",
            note: "初始版本 v1",
            createdAt: "2026-12-20T01:00:00Z",
          },
        ],
      };
    }
    if (/^\/api\/world\/filters\/[^/]+\/rollback$/.test(reqPath)) {
      const ruleName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        ruleName,
        restoredRevision: Number(body.revision ?? 1),
        detail: "restored",
      };
    }
    if (reqPath === "/api/world/filters/presets") {
      return {
        ok: true,
        presets: [
          {
            id: "sample-30pct",
            direction: "inbound",
            title: "30% 概率群内插嘴",
            description: "按 30% 概率随机唤醒 AI 参与群聊",
            defaultName: "sample-30pct",
            sampleBehavior: "随机 30% 放行",
            kind: "command",
          },
        ],
      };
    }
    if (reqPath === "/api/world/filters/from-preset") {
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        filter: {
          name: String(body.name ?? body.presetId ?? "sample-30pct"),
          scopeKey: String(body.scopeKey ?? "*"),
          direction: "inbound",
          kind: "command",
          config: { command: "node", args: ["/tmp/world-filters/sample-30pct.mjs"] },
          onError: "drop",
          enabled: body.enabled !== false,
          createdAt: "2026-12-20T00:00:00Z",
          updatedAt: "2026-12-20T00:00:00Z",
        },
        scriptPath: "/tmp/world-filters/sample-30pct.mjs",
      };
    }
    if (reqPath === "/api/world/settings") {
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        settings: {
          defaultMemberToolPolicy: body.defaultMemberToolPolicy ?? "chat_only",
          maxConcurrentWorkers: body.maxConcurrentWorkers ?? 3,
          defaultOfflineCatchUp: body.defaultOfflineCatchUp ?? "skip_to_now",
          catchUpGraceMs: body.catchUpGraceMs ?? 60_000,
          webhookCallbackTemplate: "/api/world/webhooks/github/<accountName>",
          githubAccounts: [
            {
              accountName: "gh-main",
              botId: "gh-app-101",
              hasWebhookSecret: true,
              callbackPath: "/api/world/webhooks/github/gh-main",
            },
          ],
        },
      };
    }
    if (reqPath === "/api/world/settings/webhook-secret/rotate") {
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        accountName: String(body.accountName ?? "gh-main"),
        hasWebhookSecret: true,
        maskedPreview: "whsec_••••9f2a",
        rotatedAt: "2026-12-20T14:00:00Z",
      };
    }
    if (reqPath === "/api/projects") {
      return { projects: [{ projectId: "proj-default", name: "默认项目" }] };
    }
    if (/^\/api\/projects\/[^/]+\/agents$/.test(reqPath)) {
      return { agents: [{ agentId: "agent-default", name: "默认助手" }] };
    }
    if (/^\/api\/projects\/[^/]+\/agents\/[^/]+\/sessions$/.test(reqPath) && options?.method === "POST") {
      return { session: { sessionId: "sess-auto-created" } };
    }
    if (/^\/api\/sessions\/[^/]+\/tasks$/.test(reqPath) && options?.method === "POST") {
      return { taskId: "task-r28-1", queued: false };
    }
    if (reqPath === "/api/world/extensions") {
      if (options?.method === "POST") {
        const body = (options?.body ?? {}) as Record<string, unknown>;
        const extName = String(body.name ?? "group-checkin");
        return {
          extension: {
            name: extName,
            title: String(body.title ?? "签到积分指令"),
            description: String(body.description ?? "群签到与积分榜"),
            filePath: `/tmp/world-extensions/${extName}.mjs`,
            scopeKey: String(body.scopeKey ?? "*"),
            enabled: body.enabled !== false,
            mode: (body.mode as string) ?? "standard",
            status: "active",
            consecutiveFailures: 0,
            activeRevision: 1,
            manifest: {
              name: extName,
              title: String(body.title ?? "签到积分指令"),
              version: "1.0.0",
              description: "群签到与积分榜",
              hooks: ["onCommand"],
              commands: [{ name: "签到", description: "每日签到领积分", permission: "anyone" }],
            },
            createdAt: "2026-12-22T01:00:00Z",
            updatedAt: "2026-12-22T01:00:00Z",
          },
          revision: {
            id: 1,
            extName,
            revision: 1,
            contentSha256: "abc1234567890def",
            sourceCode: "export const manifest = {};",
            source: "template",
            status: "active",
            createdAt: "2026-12-22T01:00:00Z",
          },
        };
      }
      return { extensions: [], commands: [], templates: [] };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/source$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      if (options?.method === "PUT") {
        const body = (options?.body ?? {}) as Record<string, unknown>;
        const content = String(body.content ?? "");
        return {
          extension: { name: extName, activeRevision: 2 },
          revision: { id: 2, extName, revision: 2, contentSha256: "fedcba0987654321", sourceCode: content, source: "local", status: "active", createdAt: "2026-12-22T02:00:00Z" },
          source: { name: extName, filePath: `/tmp/world-extensions/${extName}.mjs`, content, sha256: "fedcba0987654321", activeRevision: 2, updatedAt: "2026-12-22T02:00:00Z" },
        };
      }
      return {
        name: extName,
        filePath: `/tmp/world-extensions/${extName}.mjs`,
        content: "export async function onCommand() { return { action: 'reply', text: '签到成功' }; }",
        sha256: "abc1234567890def",
        activeRevision: 1,
        updatedAt: "2026-12-22T01:00:00Z",
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/revisions$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        revisions: [
          { id: 2, extName, revision: 2, contentSha256: "1122334455667788", sourceCode: "export const v = 2;", source: "local", status: "active", note: "修复连签计数", createdAt: "2026-12-22T02:00:00Z" },
          { id: 1, extName, revision: 1, contentSha256: "9988776655443322", sourceCode: "export const v = 1;", source: "template", status: "history", note: "模板初始化", createdAt: "2026-12-22T01:00:00Z" },
        ],
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/rollback$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        extension: { name: extName, activeRevision: Number(body.revision ?? 1) },
        revision: { id: 3, extName, revision: Number(body.revision ?? 1), contentSha256: "9988776655443322", sourceCode: "export const v = 1;", source: "rollback", status: "active", createdAt: "2026-12-22T03:00:00Z" },
      };
    }
    if (reqPath === "/api/world/extensions/packs") {
      return {
        ok: true,
        packs: [
          {
            id: "group-digest-pro",
            name: "group-digest-pro",
            title: "群聊梳理 Pro",
            description: "一键总结群聊重点、决策与待办，并生成本地日报文档。",
            packageKind: "directory",
            category: "productivity",
            tags: ["摘要", "日报"],
            commands: ["梳理", "日报"],
            hooks: ["onCommand", "onSchedule"],
            highlights: ["支持隔离 Agent 摘要", "生成本地 HTML/MD 日报"],
            installed: false,
            enabled: false,
          },
          {
            id: "group-checkin",
            name: "group-checkin",
            title: "每日签到",
            description: "免 @ 秒回签到领积分、记录连签天数与群内排行榜。",
            packageKind: "single_file",
            category: "engagement",
            tags: ["签到", "积分"],
            commands: ["签到", "积分"],
            hooks: ["onCommand"],
            highlights: ["0 Token 秒回"],
            installed: true,
            enabled: true,
          },
        ],
      };
    }
    if (/^\/api\/world\/extensions\/packs\/[^/]+\/install$/.test(reqPath)) {
      const packId = decodeURIComponent(reqPath.split("/")[5] ?? "");
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        alreadyInstalled: false,
        extension: {
          name: packId,
          title: packId === "group-digest-pro" ? "群聊梳理 Pro" : packId,
          description: "精选扩展包",
          filePath: `/tmp/world-extensions/${packId}/index.mjs`,
          packageKind: "directory",
          scopeKey: String(body.scopeKey ?? "*"),
          enabled: true,
          mode: "standard",
          status: "active",
          consecutiveFailures: 0,
          activeRevision: 1,
          manifest: {
            name: packId,
            title: packId === "group-digest-pro" ? "群聊梳理 Pro" : packId,
            version: "1.0.0",
            description: "精选扩展包",
            hooks: ["onCommand"],
            commands: [{ name: "梳理", description: "梳理群聊重点", permission: "anyone" }],
          },
          createdAt: "2026-12-22T05:00:00Z",
          updatedAt: "2026-12-22T05:00:00Z",
        },
        pack: {
          id: packId,
          name: packId,
          title: packId === "group-digest-pro" ? "群聊梳理 Pro" : packId,
          description: "一键总结群聊重点、决策与待办",
          packageKind: "directory",
          category: "productivity",
          tags: ["摘要"],
          commands: ["梳理"],
          hooks: ["onCommand"],
          highlights: ["开箱即用"],
          installed: true,
          enabled: true,
        },
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/logs$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        ok: true,
        name: extName,
        logs: [
          {
            id: "log-1",
            extName,
            hook: "onCommand",
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            action: "reply",
            durationMs: 12,
            sessionRuns: 2,
            ok: true,
            timestamp: "2026-12-22T05:10:00Z",
            logs: ["[digest] loaded 18 messages", "[digest] rendered report.html"],
            detail: "响应 /梳理 指令",
          },
          {
            id: "log-2",
            extName,
            hook: "onSchedule",
            scopeKey: "*",
            action: "error",
            durationMs: 45,
            ok: false,
            timestamp: "2026-12-22T05:15:00Z",
            error: "TypeError: Cannot read properties of undefined",
          },
        ],
        stats: {
          totalRuns: 18,
          totalSessionRuns: 6,
          errorRuns: 2,
          avgDurationMs: 24,
          lastRunAt: "2026-12-22T05:15:00Z",
        },
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/dry-run$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      const body = (options?.body ?? {}) as Record<string, unknown>;
      const hasSteps = Array.isArray(body.steps) && body.steps.length > 0;
      return {
        ok: true,
        result: {
          ok: true,
          extName,
          hook: body.kind === "interaction" ? "onEvent" : "onCommand",
          decision: { action: "reply", text: "签到成功！获得 +18 积分，已连续签到 3 天。" },
          durationMs: 6,
          logs: ["[checkin] user=试跑用户 streak=3"],
          repliedText: "签到成功！获得 +18 积分，已连续签到 3 天。",
          ...(hasSteps
            ? {
                steps: [
                  {
                    index: 0,
                    hook: "onEvent",
                    decision: { action: "next" },
                    durationMs: 2,
                    logs: ["[step1] pass"],
                  },
                  {
                    index: 1,
                    hook: "onCommand",
                    decision: { action: "reply", text: "步骤二完成" },
                    durationMs: 4,
                    logs: ["[step2] replied"],
                    repliedText: "步骤二完成",
                  },
                ],
              }
            : {}),
          sideEffects: false,
        },
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/files-source$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      const query = (options?.query ?? {}) as Record<string, unknown>;
      if (options?.method === "PUT") {
        const body = (options?.body ?? {}) as Record<string, unknown>;
        return {
          extension: { name: extName, packageKind: "directory", activeRevision: 3 },
          relPath: String(body.relPath ?? "index.mjs"),
          sha256: "deadbeef12345678",
          revision: { id: 3, extName, revision: 3, contentSha256: "deadbeef12345678", sourceCode: String(body.content ?? ""), source: "local", status: "active", createdAt: "2026-12-22T04:00:00Z" },
        };
      }
      if (query.relPath) {
        return {
          name: extName,
          packageKind: "directory",
          relPath: String(query.relPath),
          content: "// package file content\nexport const ok = true;\n",
          sha256: "1234567890abcdef",
          updatedAt: "2026-12-22T03:00:00Z",
        };
      }
      return {
        name: extName,
        packageKind: "directory",
        files: [
          { relPath: "manifest.json", size: 420, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "index.mjs", size: 1280, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "lib/helper.mjs", size: 640, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "SKILL.md", size: 512, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
        ],
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/config$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      if (options?.method === "PATCH") {
        const body = (options?.body ?? {}) as Record<string, unknown>;
        const cfg = (body.config ?? {}) as Record<string, unknown>;
        return {
          name: extName,
          scopeKey: String(body.scopeKey ?? "*"),
          effective: cfg,
          persisted: cfg,
        };
      }
      const query = (options?.query ?? {}) as Record<string, unknown>;
      return {
        name: extName,
        scopeKey: String(query.scopeKey ?? "*"),
        schema: [
          { key: "enabledDigest", label: "启用每日摘要", type: "boolean", default: true },
          { key: "maxItems", label: "最大条数", type: "number", default: 10, min: 1, max: 50 },
          { key: "style", label: "输出风格", type: "select", default: "concise", options: ["concise", "detailed"] },
          { key: "prefix", label: "标题前缀", type: "string", default: "[日报]" },
        ],
        effective: { enabledDigest: true, maxItems: 10, style: "concise", prefix: "[日报]" },
        persisted: { maxItems: 10 },
        scopes: [{ scopeKey: "*", config: { maxItems: 10 }, updatedAt: "2026-12-22T03:00:00Z" }],
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/data-files$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        name: extName,
        files: [
          { relPath: "reports/daily.md", size: 2048, mimeType: "text/markdown", url: `/api/world/extensions/${extName}/data-files/reports/daily.md`, updatedAt: "2026-12-22T03:30:00Z" },
          { relPath: "charts/trend.svg", size: 4096, mimeType: "image/svg+xml", url: `/api/world/extensions/${extName}/data-files/charts/trend.svg`, updatedAt: "2026-12-22T03:31:00Z" },
        ],
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/kv$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return {
        entries: [
          { extName, scopeKey: "telegram/bot42/group/-10088/topic/7", key: "points:u1", value: { score: 88, streak: 3 }, updatedAt: "2026-12-22T02:30:00Z" },
        ],
      };
    }
    if (reqPath === "/api/world/extensions/import/inspect") {
      const body = (options?.body ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        inspection: {
          ok: true,
          blocked: false,
          name: "community-poll",
          title: "群内投票助手",
          version: "1.2.0",
          description: "社区分享的轻量群聊投票插件",
          packageKind: "directory",
          ...(typeof body.url === "string" ? { sourceUrl: body.url } : {}),
          sha256: "aabbccddeeff00112233",
          hooks: ["onCommand"],
          commands: ["投票"],
          schedules: [],
          conflictingExtension: false,
          conflictingCommands: [],
          capabilities: {
            usesFetch: true,
            usesAction: true,
            usesSessionRun: false,
            usesFs: false,
            usesNetworkModules: false,
            usesProcessModules: false,
          },
          findings: [],
          files: [
            { relPath: "manifest.json", size: 220, content: '{"name":"community-poll"}' },
            { relPath: "index.mjs", size: 480, content: "export async function onCommand() { return { action: 'reply', text: 'ok' }; }" },
          ],
          bundle: {
            format: "world-ext-bundle@1",
            exportedAt: "2026-12-22T09:00:00Z",
            name: "community-poll",
            packageKind: "directory",
            manifest: {
              name: "community-poll",
              title: "群内投票助手",
              version: "1.2.0",
              description: "社区分享的轻量群聊投票插件",
              hooks: ["onCommand"],
              commands: [{ name: "投票", description: "发起投票", permission: "anyone" }],
            },
            files: { "manifest.json": '{"name":"community-poll"}' },
            sha256: "aabbccddeeff00112233",
          },
        },
      };
    }
    if (reqPath === "/api/world/extensions/import/confirm") {
      const body = (options?.body ?? {}) as Record<string, unknown>;
      const initialScopes = Array.isArray(body.initialScopes) ? (body.initialScopes as string[]) : [];
      return {
        ok: true,
        extension: {
          name: "community-poll",
          title: "群内投票助手",
          description: "社区分享的轻量群聊投票插件",
          filePath: "/tmp/world-extensions/community-poll/index.mjs",
          packageKind: "directory",
          scopeKey: "*",
          scopePolicy: { mode: "only", scopes: initialScopes },
          enabled: true,
          mode: "restricted",
          status: "active",
          consecutiveFailures: 0,
          activeRevision: 1,
          manifest: {
            name: "community-poll",
            title: "群内投票助手",
            version: "1.2.0",
            description: "社区分享的轻量群聊投票插件",
            hooks: ["onCommand"],
            commands: [{ name: "投票", description: "发起投票", permission: "anyone" }],
          },
          createdAt: "2026-12-22T09:05:00Z",
          updatedAt: "2026-12-22T09:05:00Z",
        },
        inspection: {
          ok: true,
          blocked: false,
          name: "community-poll",
          title: "群内投票助手",
          version: "1.2.0",
          description: "社区分享的轻量群聊投票插件",
          packageKind: "directory",
          sha256: "aabbccddeeff00112233",
          hooks: ["onCommand"],
          commands: ["投票"],
          schedules: [],
          conflictingExtension: false,
          conflictingCommands: [],
          capabilities: {
            usesFetch: true,
            usesAction: true,
            usesSessionRun: false,
            usesFs: false,
            usesNetworkModules: false,
            usesProcessModules: false,
          },
          findings: [],
          files: [],
          bundle: {
            format: "world-ext-bundle@1",
            exportedAt: "2026-12-22T09:00:00Z",
            name: "community-poll",
            packageKind: "directory",
            manifest: {
              name: "community-poll",
              title: "群内投票助手",
              version: "1.2.0",
              description: "社区分享的轻量群聊投票插件",
              hooks: ["onCommand"],
            },
            files: {},
            sha256: "aabbccddeeff00112233",
          },
        },
      };
    }
    if (/^\/api\/world\/extensions\/[^/]+\/reload$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      return { ok: true, extension: { name: extName, status: "active" } };
    }
    if (/^\/api\/world\/extensions\/[^/]+$/.test(reqPath)) {
      const extName = decodeURIComponent(reqPath.split("/")[4] ?? "");
      if (options?.method === "DELETE") return { ok: true, deleted: true };
      return { extension: { name: extName, ...(options?.body as Record<string, unknown>) } };
    }
    if (reqPath === "/api/world/commands") {
      return { commands: [] };
    }
    if (reqPath === "/api/world/overview") {
      return { bots: [], scopes: [], bindings: [], accounts: [], approvals: [], recentActivity: [] };
    }
    return { ok: true };
  });

  const registerToolInlineCard = vi.fn(
    (toolName: string, renderer: (ctx: Record<string, unknown>) => unknown) => {
      registeredInlineCards.set(toolName, renderer);
      return () => {
        if (registeredInlineCards.get(toolName) === renderer) {
          registeredInlineCards.delete(toolName);
        }
      };
    },
  );

  const navigate = vi.fn((to: string) => {
    navigatedTo.push(to);
  });

  const currentDockScope = vi.fn(() => dockScopeValue);

  return {
    apiFetchCalls,
    registeredInlineCards,
    moduleMetas,
    navigatedTo,
    renderedButtons,
    setDockScope: (v: string) => {
      dockScopeValue = v;
    },
    apiFetch,
    registerToolInlineCard,
    navigate,
    currentDockScope,
  };
});

vi.mock("@prismshadow/penguin-core/kernel", () => ({
  Module: (meta: Record<string, unknown>) => (cls: object) => {
    mocks.moduleMetas.set(cls, meta);
  },
  Bind: () => () => undefined,
}));

vi.mock("@prismshadow/penguin-web-plugin", () => ({
  ApiError: class ApiError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
  apiFetch: mocks.apiFetch,
  currentDockScope: mocks.currentDockScope,
  isTabShown: vi.fn(() => true),
  navigate: mocks.navigate,
  openPanel: vi.fn(),
  subscribeUserEvents: vi.fn(() => () => undefined),
  toastApiError: vi.fn(),
  webLocale: vi.fn(() => "zh"),
  registerToolInlineCard: mocks.registerToolInlineCard,
}));

vi.mock("@prismshadow/penguin-ui", () => ({
  ICONS: {
    paperPlane: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
    users: "M16 21v-2",
    user: "M20 21v-2",
    hash: "M4 9h16",
    gitBranch: "M6 3v12",
    zap: "M13 2 3 14h9l-1 8 10-12h-9z",
    pause: "M6 4h4v16H6z",
    play: "M5 3l14 9-14 9z",
    eyeOff: "M2 12s3.5-6.5 10-6.5",
    sliders: "M4 21v-7",
    shieldCheck: "M20 13c0 5-3.5 7.5-7.66 8.95",
    helpCircle: "M12 22a10 10 0 1 0 0-20",
    history: "M3 12a9 9 0 1 0 9-9",
    bubbleLines: "M21 15a2 2 0 0 1-2 2H7l-4 4V5",
    robot: "M12 8V4H8",
    checkCircle: "M22 11.08V12",
    plug: "M12 22v-5",
    sparkles: "M12 3l1.5 4.5",
    clock: "M12 6v6l4 2",
    bell: "M18 8A6 6 0 0 0 6 8",
    plus: "M12 5v14M5 12h14",
    arrowLeft: "M19 12H5",
    ellipsis: "M12 12h.01",
    terminalWindow: "M3 5h18v14H3z",
    externalLink: "M18 13v6",
    image: "M3 3h18v18H3z",
    refresh: "M21 12a9 9 0 1 1-3-6.7",
  },
  GlyphIcon: ({ d }: { d?: string }) => h("svg", { "data-ui": "glyph-icon", "data-path": d ?? "" }),
  Dropdown: ({ button, open, children }: { button?: unknown; open?: boolean; children?: unknown }) =>
    h("div", { "data-ui": "dropdown" }, button as never, open ? h("div", { "data-ui": "dropdown-menu" }, children as never) : null),
  Menu: ({ label, children }: { label?: string; children?: unknown }) =>
    h("div", { role: "menu", "aria-label": label }, children as never),
  MenuItem: ({ label, onSelect }: { label?: unknown; onSelect?: () => void }) => {
    mocks.renderedButtons.push({ label: String(label ?? ""), onClick: onSelect });
    return h("button", { type: "button", role: "menuitem", onClick: onSelect }, label as never);
  },
  MenuSeparator: () => h("div", { role: "separator" }),
  Badge: ({ children }: { children?: unknown }) => h("span", { "data-ui": "badge" }, children as never),
  Button: ({
    children,
    disabled,
    onClick,
  }: {
    children?: unknown;
    disabled?: boolean;
    onClick?: () => unknown;
  }) => {
    const label = Array.isArray(children) ? children.join("") : String(children ?? "");
    mocks.renderedButtons.push({ label, disabled, onClick });
    return h("button", { type: "button", disabled }, children as never);
  },
  Checkbox: ({ checked }: { checked?: boolean }) =>
    h("input", { type: "checkbox", defaultChecked: checked }),
  Chevron: ({ open }: { open?: boolean }) => h("span", { "data-ui": "chevron", "data-open": String(Boolean(open)) }),
  ChoiceGroup: ({
    options,
    value,
    onChange,
  }: {
    options: ReadonlyArray<{ value: string; label: unknown }>;
    value?: string | null;
    onChange?: (val: string) => void;
  }) =>
    h(
      "div",
      { "data-ui": "choice-group" },
      options.map((o) => {
        const label = typeof o.label === "string" ? o.label : o.value;
        mocks.renderedButtons.push({ label, onClick: onChange ? () => onChange(o.value) : undefined });
        return h("button", { key: o.value, type: "button", "aria-pressed": o.value === value }, o.label as never);
      }),
    ),
  CollapsibleSection: ({
    title,
    meta,
    actions,
    children,
  }: {
    title?: unknown;
    meta?: unknown;
    actions?: unknown;
    children?: unknown;
  }) =>
    h("section", { "data-ui": "collapsible-section" }, h("div", null, title as never, meta as never, actions as never), children as never),
  ConfirmModal: ({ open, title, children }: { open?: boolean; title?: string; children?: unknown }) =>
    open ? h("div", { role: "dialog", "aria-label": title }, children as never) : null,
  CopyButton: ({ label }: { label?: string }) => h("button", { type: "button", "data-ui": "copy-button" }, label ?? "复制"),
  Count: ({ n }: { n: number }) => h("span", { "data-ui": "count" }, String(n)),
  DiffViewer: ({ before, after, label }: { before?: string; after?: string; label?: string }) =>
    h("div", { "data-ui": "diff-viewer", "aria-label": label }, h("pre", null, before ?? ""), h("pre", null, after ?? "")),
  Dot: ({ tone }: { tone?: string }) => h("span", { "data-ui": "dot", "data-tone": tone ?? "neutral" }),
  Drawer: ({ open, title, children }: { open?: boolean; title?: string; children?: unknown }) =>
    open ? h("div", { role: "dialog", "data-ui": "drawer", "aria-label": title }, h("div", null, title), children as never) : null,
  EmptyState: ({ title, description, action }: { title: string; description?: string; action?: unknown }) =>
    h("div", { "data-ui": "empty" }, h("div", null, title), description ? h("p", null, description) : null, action as never),
  EntityHeader: ({
    name,
    meta,
    description,
    actions,
    children,
  }: {
    name?: unknown;
    meta?: unknown;
    description?: unknown;
    actions?: unknown;
    children?: unknown;
  }) =>
    h("header", { "data-ui": "entity-header" }, h("h2", null, name as never), meta as never, description as never, actions as never, children as never),
  Field: ({ label, hint, children }: { label?: unknown; hint?: unknown; children?: unknown }) =>
    h("div", { "data-ui": "field" }, label ? h("label", null, label as never) : null, children as never, hint ? h("p", null, hint as never) : null),
  FieldLabel: ({ children }: { children?: unknown }) => h("label", null, children as never),
  InfoPopover: ({ label, children }: { label?: string; children?: unknown }) =>
    h("span", { "data-ui": "info-popover", "aria-label": label }, children as never),
  Input: (props: Record<string, unknown>) =>
    h("input", { type: props.type ?? "text", defaultValue: props.value, placeholder: props.placeholder, "aria-label": props["aria-label"] ?? props.label }),
  KeyValue: ({ children }: { children?: unknown }) => h("dl", { "data-ui": "key-value" }, children as never),
  KeyValueRow: ({ label, children }: { label?: unknown; children?: unknown }) =>
    h("div", null, h("dt", null, label as never), h("dd", null, children as never)),
  ListRow: ({
    leading,
    title,
    titleTrail,
    description,
    meta,
    trailing,
    onClick,
  }: {
    leading?: unknown;
    title?: unknown;
    titleTrail?: unknown;
    description?: unknown;
    meta?: unknown;
    trailing?: unknown;
    onClick?: () => unknown;
  }) => {
    if (onClick) {
      mocks.renderedButtons.push({ label: String(title ?? ""), onClick });
    }
    return h(
      "div",
      { "data-ui": "list-row" },
      leading as never,
      h("span", null, title as never),
      titleTrail as never,
      description ? h("span", null, description as never) : null,
      meta ? h("span", null, meta as never) : null,
      trailing as never,
    );
  },
  Modal: ({ open, title, children }: { open?: boolean; title?: string; children?: unknown }) =>
    open ? h("div", { role: "dialog", "aria-label": title }, children as never) : null,
  Notice: ({ children }: { children?: unknown }) => h("div", { "data-ui": "notice" }, children as never),
  PagedDialog: ({ open, title, children }: { open?: boolean; title?: string; children?: unknown }) =>
    open ? h("div", { role: "dialog", "data-ui": "paged-dialog", "aria-label": title }, children as never) : null,
  PagedDialogFoot: ({ children }: { children?: unknown }) => h("div", { "data-ui": "paged-dialog-foot" }, children as never),
  PasswordInput: (props: Record<string, unknown>) =>
    h("input", { type: "password", defaultValue: props.value, placeholder: props.placeholder, "aria-label": props["aria-label"] ?? props.label }),
  PrefRow: ({ label, hint, info, children }: { label?: string; hint?: unknown; info?: unknown; children?: unknown }) =>
    h("div", { "data-ui": "pref-row" }, h("p", null, label), hint ? h("p", null, hint as never) : null, info ? h("span", null, info as never) : null, children as never),
  RuledSection: ({ title, count, info, actions, children }: { title?: unknown; count?: number; info?: unknown; actions?: unknown; children?: unknown }) =>
    h("section", { "data-ui": "ruled-section" }, h("h2", null, title as never, count !== undefined ? h("span", null, String(count)) : null, info as never), actions as never, children as never),
  SearchInput: (props: Record<string, unknown>) =>
    h("input", { type: "search", defaultValue: props.value, placeholder: props.placeholder }),
  Segmented: ({
    options,
    value,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    value: string;
  }) =>
    h(
      "div",
      { role: "tablist" },
      options.map((o) =>
        h("button", { key: o.value, type: "button", "aria-selected": o.value === value }, o.label),
      ),
    ),
  Select: ({
    options,
    value,
    children,
  }: {
    options?: ReadonlyArray<{ value: string; label: string }>;
    value?: string;
    children?: unknown;
  }) =>
    h(
      "select",
      { defaultValue: value },
      options ? options.map((o) => h("option", { key: o.value, value: o.value }, o.label)) : (children as never),
    ),
  SettingRow: ({ title, description, info, children }: { title?: unknown; description?: unknown; info?: unknown; children?: unknown }) =>
    h("div", { "data-ui": "setting-row" }, h("p", null, title as never), description ? h("p", null, description as never) : null, info as never, children as never),
  SettingsGroup: ({ title, children }: { title?: string; children?: unknown }) =>
    h("section", { "data-ui": "settings-group" }, title ? h("h3", null, title) : null, children as never),
  SettingsSection: ({ actions, children }: { actions?: unknown; children?: unknown }) =>
    h("section", { "data-ui": "settings-section" }, children as never, actions as never),
  Skeleton: () => h("div", { "data-ui": "skeleton" }),
  SplitPane: ({ first, second }: { first?: unknown; second?: unknown }) =>
    h("div", { "data-ui": "split-pane" }, h("div", null, first as never), h("div", null, second as never)),
  StepLine: ({ steps }: { steps: ReadonlyArray<{ key: string; name: unknown; state: string; aside?: unknown; detail?: unknown }> }) =>
    h(
      "ol",
      { "data-ui": "step-line" },
      steps.map((s) =>
        h("li", { key: s.key, "data-state": s.state }, h("span", null, s.name as never), s.aside ? h("span", null, s.aside as never) : null, s.detail ? h("div", null, s.detail as never) : null),
      ),
    ),
  Switch: ({ checked, "aria-label": ariaLabel }: { checked?: boolean; "aria-label"?: string }) =>
    h("input", { type: "checkbox", role: "switch", "aria-label": ariaLabel, defaultChecked: checked }),
  Table: ({ children }: { children?: unknown }) => h("table", { "data-ui": "table" }, children as never),
  TableHead: ({ children }: { children?: unknown }) => h("thead", null, h("tr", null, children as never)),
  TableHeaderCell: ({ children }: { children?: unknown }) => h("th", null, children as never),
  TableBody: ({ children }: { children?: unknown }) => h("tbody", null, children as never),
  TableRow: ({ children }: { children?: unknown }) => h("tr", null, children as never),
  TableCell: ({ children }: { children?: unknown }) => h("td", null, children as never),
  Tabs: ({ items, active }: { items: ReadonlyArray<{ key: string; label: string }>; active: string }) =>
    h(
      "div",
      { role: "tablist", "data-ui": "tabs" },
      items.map((item) => h("button", { key: item.key, type: "button", role: "tab", "aria-selected": item.key === active }, item.label)),
    ),
  TextAction: ({ children, onClick }: { children?: unknown; onClick?: () => unknown }) => {
    const label = Array.isArray(children) ? children.join("") : String(children ?? "");
    mocks.renderedButtons.push({ label, onClick });
    return h("button", { type: "button", "data-ui": "text-action" }, children as never);
  },
  Textarea: (props: Record<string, unknown>) =>
    h("textarea", { defaultValue: props.value, placeholder: props.placeholder }),
  ToggleRow: ({ label, status, info, checked }: { label?: string; status?: string; info?: unknown; checked?: boolean }) =>
    h("div", { "data-ui": "toggle-row" }, h("span", null, label), status ? h("span", null, status) : null, info as never, h("input", { type: "checkbox", defaultChecked: checked })),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

// Load web modules dynamically via variable specifiers so Node-only server tsconfig
// does not pull DOM-typed `src/web/**` into `tsconfig.json`.
const importWeb = <T,>(relPath: string): Promise<T> => import(/* @vite-ignore */ relPath) as Promise<T>;

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(TEST_DIR, "../src/web");

// ---------------------------------------------------------------------------
// Shared Fixtures
// ---------------------------------------------------------------------------
function makeSampleOverview(): WorldOverviewResponse {
  const bot: WorldBotInfo = {
    botId: "bot42",
    accountName: "acc-tg-42",
    platform: "telegram",
    platformLabel: "Telegram",
    label: "研发通知机器人",
    state: "connected",
    statusLabel: "已就绪",
    hint: "已开启自动按群建会话",
    autoSession: true,
    agentId: "agent-ops",
    scopeCount: 1,
    hasCredentials: true,
    transportState: "connected",
    identityLabel: "@dev_bot (42)",
    memberToolPolicy: "chat_only",
    turnProgressMode: "reaction",
    controllers: [
      {
        senderId: "tg_owner_1",
        label: "Simon",
        sourceChatLabel: "核心研发群",
        grantedAt: "2026-12-19T08:00:00Z",
      },
    ],
    recentSpeakers: [
      {
        senderId: "tg_member_9",
        senderLabel: "Alice",
        platform: "telegram",
        botId: "bot42",
        scopeKey: "telegram/bot42/group/-10088/topic/7",
        chatLabel: "核心研发群",
        messageCount: 3,
        lastSeenAt: "2026-12-19T09:00:00Z",
        isTrusted: false,
      },
    ],
  };

  const scope: WorldScopeNode = {
    scopeKey: "telegram/bot42/group/-10088/topic/7",
    botId: "bot42",
    platform: "telegram",
    platformLabel: "Telegram",
    chatKind: "group",
    chatLabel: "核心研发群",
    topicLabel: "发布频道",
    statusLabel: "已挂载",
    hint: "已开启本机局部历史",
    capabilities: {
      mentionOnly: false,
      observeAll: true,
      proactiveSend: true,
      localHistoryEnabled: true,
      localHistoryCount: 2,
    },
    capabilityMatrix: [
      {
        key: "reply",
        label: "回复原消息",
        category: "core",
        status: "allowed",
        statusLabel: "✅ 可用",
        reason: "可以在原消息回复窗口内直接回应群成员。",
        ttlMs: 300_000,
      },
      {
        key: "proactive_send",
        label: "主动发群消息",
        category: "optional",
        status: "locked",
        statusLabel: "🔒 未开通",
        reason: "当前规则仅允许被动回复。",
        unlockHint: "在回复规则里切到发新消息即可。",
      },
    ],
    boundSessionIds: ["s1"],
    bindingNames: ["tg-release-s1"],
  };

  const binding: WorldBindingRecord = {
    name: "tg-release-s1",
    scopeKey: scope.scopeKey,
    sessionId: "s1",
    botId: "bot42",
    platform: "telegram",
    chatKind: "group",
    chatLabel: "核心研发群",
    topicLabel: "发布频道",
    on: "all",
    observe: true,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: true,
    allowProactiveTool: true,
    syncDesktopOutput: false,
    inboundFilter: "sample-30pct",
    outboundFilter: "mask-internal-ip",
    enabled: true,
    createdAt: "2026-12-18T10:00:00Z",
    updatedAt: "2026-12-18T10:00:00Z",
  };

  const filters: WorldHookFilterRule[] = [
    {
      name: "default-debounce",
      scopeKey: "*",
      direction: "inbound",
      kind: "debounce",
      config: { windowMs: 4000 },
      onError: "drop",
      enabled: true,
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-19T10:00:00Z",
    },
    {
      name: "mask-internal-ip",
      scopeKey: scope.scopeKey,
      direction: "outbound",
      bindingName: "tg-release-s1",
      kind: "command",
      config: { command: "node", args: ["./scripts/mask-ip.mjs"], timeoutMs: 3000 },
      onError: "drop",
      enabled: true,
      createdAt: "2026-12-19T10:05:00Z",
      updatedAt: "2026-12-19T10:05:00Z",
    },
  ];

  return {
    bots: [bot],
    scopes: [scope],
    bindings: [binding],
    accounts: [
      {
        name: "acc-tg-42",
        platform: "telegram",
        botId: "bot42",
        botLabel: "研发通知机器人",
        agentId: "agent-ops",
        autoSession: true,
        defaultOn: "mention",
        defaultBack: "send",
        retainHistory: false,
        enabled: true,
        config: {},
        createdAt: "2026-12-18T10:00:00Z",
        updatedAt: "2026-12-18T10:00:00Z",
      },
    ],
    approvals: [],
    filters,
    recentActivity: [],
  };
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------
describe("@penguinharness/world web plugin contract & modular components", () => {
  beforeEach(() => {
    mocks.apiFetchCalls.length = 0;
    mocks.registeredInlineCards.clear();
    mocks.navigatedTo.length = 0;
    mocks.renderedButtons.length = 0;
    mocks.apiFetch.mockClear();
    mocks.registerToolInlineCard.mockClear();
    mocks.currentDockScope.mockClear();
    mocks.setDockScope("sess-dock-active");
  });

  it("exports WorldWebModule with server-module gating, dock panel contribution, and setup() Day 0 inline card registration", async () => {
    const api = await importWeb<Record<string, unknown>>("../src/web/api.ts");
    const mainDockPanel = await importWeb<{
      mainPanelDefinition: {
        id: string;
        label(): string;
        glyph: string;
        order: number;
        Body: (props: { active: boolean }) => unknown;
      };
      WorldDockPanelBody: (props: { active: boolean }) => unknown;
    }>("../src/web/main-dock-panel.tsx");
    const onboardCardMod = await importWeb<{
      WorldOnboardCard: unknown;
      parseWorldOnboardResult: unknown;
      registerWorldOnboardInlineCard: () => () => void;
    }>("../src/web/components/WorldOnboardCard.tsx");
    const settingsPageMod = await importWeb<{
      worldSettingsPage: {
        label(): string;
        info?: () => string;
        Body: (props: Record<string, unknown>) => unknown;
      };
    }>("../src/web/settings-page.ts");
    const worldRowActionMod = await importWeb<{
      worldRowAction: {
        sessionEntry: { id: string; label(): string; icon: string; Dialog: unknown };
        sessionMark: { kind: string; useLabel(): unknown };
      };
    }>("../src/web/world-row-action.tsx");

    // Transpile Stage 3 `@Module` / `@Bind` decorators via TypeScript (Vite 8 Oxc does not lower
    // TC39 decorators in raw Node test runners) and evaluate against our kernel & plugin stand-ins.
    const evalDecoratedTs = (filePath: string, resolver: Record<string, unknown>) => {
      const source = fs.readFileSync(filePath, "utf8");
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          useDefineForClassFields: true,
        },
      });
      const mod = { exports: {} as Record<string, unknown> };
      const req = (id: string) => {
        if (id in resolver) return resolver[id];
        throw new Error(`Unexpected require in decorated web module test: ${id}`);
      };
      new Function("exports", "require", "module", outputText)(mod.exports, req, mod);
      return mod.exports;
    };

    const recordedBinds: Array<{ id: string; field: string }> = [];
    const kernelStub = {
      Module: (meta: Record<string, unknown>) => (cls: object) => {
        mocks.moduleMetas.set(cls, meta);
      },
      Bind:
        (id: string) =>
        (_val: unknown, ctx: { name?: string | symbol }) => {
          recordedBinds.push({ id, field: String(ctx?.name ?? "") });
        },
    };

    const moduleExports = evalDecoratedTs(path.join(WEB_ROOT, "module.ts"), {
      "@prismshadow/penguin-core/kernel": kernelStub,
      "./components/WorldOnboardCard": onboardCardMod,
      "./main-dock-panel": mainDockPanel,
      "./settings-page": settingsPageMod,
      "./world-row-action": worldRowActionMod,
    }) as {
      WorldWebModule: new () => {
        binding: typeof worldRowActionMod.worldRowAction;
        panel: { mainDefinitions: Array<{ id: string; label(): string; glyph: string; order: number }> };
        settingsPage: typeof settingsPageMod.worldSettingsPage;
        setup(ctx: { effect(fn: () => void): void }): void;
      };
    };

    const indexExports = evalDecoratedTs(path.join(WEB_ROOT, "index.ts"), {
      "./api": api,
      "./module": moduleExports,
      "./main-dock-panel": mainDockPanel,
      "./components/WorldOnboardCard": onboardCardMod,
    }) as {
      default: { modules: unknown[]; api: Record<string, unknown> };
      WorldWebModule: unknown;
      mainPanelDefinition: typeof mainDockPanel.mainPanelDefinition;
    };

    expect(indexExports.default.modules).toEqual([moduleExports.WorldWebModule]);
    expect(typeof indexExports.default.api.getWorldOverview).toBe("function");
    expect(typeof indexExports.default.api.listWorldFilters).toBe("function");
    expect(typeof indexExports.default.api.testWorldFilter).toBe("function");
    expect(typeof indexExports.default.api.listWorldFilterRevisions).toBe("function");
    expect(typeof indexExports.default.api.rollbackWorldFilterRevision).toBe("function");
    expect(typeof indexExports.default.api.listWorldFilterPresets).toBe("function");
    expect(typeof indexExports.default.api.createWorldFilterFromPreset).toBe("function");
    expect(typeof indexExports.default.api.getWorldGlobalSettings).toBe("function");
    expect(typeof indexExports.default.api.patchWorldGlobalSettings).toBe("function");
    expect(typeof indexExports.default.api.rotateWorldWebhookSecret).toBe("function");
    expect(recordedBinds).toContainEqual({ id: "world.binding", field: "binding" });
    expect(recordedBinds).toContainEqual({ id: "world.scope", field: "scopeListener" });
    expect(recordedBinds).toContainEqual({ id: "world.panel", field: "panel" });
    expect(recordedBinds).toContainEqual({ id: "world.settings", field: "settingsPage" });

    // Verify @Module metadata contributions
    const meta = mocks.moduleMetas.get(moduleExports.WorldWebModule) as {
      contributes: Record<string, Array<Record<string, unknown>>>;
    };
    expect(meta?.contributes["WebAppModule.serverModules"]).toEqual([
      { id: "world.server", module: "WorldPluginModule" },
    ]);
    expect(meta?.contributes["SessionListModule.rowActions"]).toEqual([
      { id: "world.binding", order: 10 },
    ]);
    expect(meta?.contributes["DockModule.scopeListeners"]).toEqual([
      { id: "world.scope", order: 50 },
    ]);
    expect(meta?.contributes["DockModule.panels"]).toEqual([
      {
        id: "world.panel",
        kind: "world",
        title: "Remote control",
        titleZh: "远程控制",
        icon: "paperPlane",
        order: 50,
      },
    ]);
    expect(meta?.contributes["SettingsModule.sections"]).toEqual([
      {
        id: "world.settings",
        key: "world",
        group: "plugin",
        plugin: "@penguinharness/world",
        visibility: "admin",
        icon: "paperPlane",
        order: 10,
      },
    ]);

    // Verify mainPanelDefinition & DockPanelBody currentDockScope() wiring
    expect(mainDockPanel.mainPanelDefinition.id).toBe("world");
    expect(mainDockPanel.mainPanelDefinition.label()).toBe("远程控制");
    expect(mainDockPanel.mainPanelDefinition.order).toBe(50);
    expect(mainDockPanel.mainPanelDefinition.glyph).toContain("M22 2");

    const dockHtml = renderToStaticMarkup(
      h(mainDockPanel.mainPanelDefinition.Body as never, { active: true }),
    );
    expect(mocks.currentDockScope).toHaveBeenCalled();
    expect(dockHtml).toContain("min-h-0");
    expect(dockHtml).toContain("h-full");
    expect(dockHtml).toContain("待处理");
    expect(dockHtml).toContain("接入");
    expect(dockHtml).toContain("高级视图");
    expect(dockHtml).not.toContain(">脚本<");
    expect(dockHtml).not.toContain(">扩展<");
    expect(dockHtml).not.toContain(">链路<");
    expect(dockHtml).not.toContain(">规则<");

    // Verify setup() registers `world_onboard` inline card & cleans up via ctx.effect()
    const mod = new moduleExports.WorldWebModule();
    expect(mod.binding.sessionEntry.label()).toBe("远程控制");
    expect(mod.binding.sessionEntry.icon).toBe("paperPlane");
    expect(mod.binding.sessionMark.kind).toBe("relay");
    expect(mod.panel.mainDefinitions[0]?.id).toBe("world");
    expect(mod.settingsPage.label()).toBe("World 跨平台设置");
    expect(mod.settingsPage.info?.()).toContain("GitHub Webhook");
    expect(typeof mod.settingsPage.Body).toBe("function");
    const disposers: Array<() => void> = [];
    mod.setup({ effect: (fn) => disposers.push(fn) });

    expect(mocks.registerToolInlineCard).toHaveBeenCalledWith("world_onboard", expect.any(Function));
    expect(mocks.registeredInlineCards.has("world_onboard")).toBe(true);
    expect(disposers).toHaveLength(1);

    const renderer = mocks.registeredInlineCards.get("world_onboard")!;
    const renderedNode = renderer({
      toolCallId: "tc-1",
      toolName: "world_onboard",
      argumentsText: "{}",
      outputComplete: true,
      output: JSON.stringify({
        worldOnboardCard: true,
        platform: "telegram",
        title: "接入 Telegram 机器人",
        summary: "粘贴 Bot Token 即可上线",
        oneTimeUrl: "http://127.0.0.1:7378/api/world/auth/onetime/tok123",
        steps: ["找 @BotFather 获取 Token", "点开下方安全录入表提交"],
      }),
    });
    const cardHtml = renderToStaticMarkup(renderedNode as never);
    expect(cardHtml).toContain("接入 Telegram 机器人");
    expect(cardHtml).toContain('type="password"');
    expect(cardHtml).toContain("密钥直写本机保险库，绝不进入聊天记录和大模型上下文");

    // Non-card output returns null
    expect(renderer({ output: JSON.stringify({ action: "status", ok: true }) })).toBeNull();

    // Disposer unregisters cleanly
    disposers[0]!();
    expect(mocks.registeredInlineCards.has("world_onboard")).toBe(false);
  });

  it("extracts Discord snowflake Bot ID from botToken-only input without appId and renders modular WorldSetupWizard", async () => {
    const wizardGuides = await importWeb<{
      decodeDiscordBotIdFromToken(token: string): string;
      extractBotId(platform: string, values: Record<string, string>, probed?: string): string;
      buildCredentials(platform: string, values: Record<string, string>): Record<string, unknown> | undefined;
      resolveWizardGuide(platform: string): { displayName: string; fields: Array<{ key: string }> };
    }>("../src/web/components/wizard/wizard-guides.ts");

    const snowflake = "123456789012345678";
    const encodedId = Buffer.from(snowflake, "utf8").toString("base64").replace(/=+$/, "");
    const discordToken = `${encodedId}.X9aBcD.fakeSignatureSegment12345`;

    expect(wizardGuides.decodeDiscordBotIdFromToken(discordToken)).toBe(snowflake);
    expect(wizardGuides.decodeDiscordBotIdFromToken(`Bot ${discordToken}`)).toBe(snowflake);
    expect(wizardGuides.decodeDiscordBotIdFromToken("not-a-valid-token")).toBe("");

    // Bot-token-only ID extraction (no appId entered)
    expect(wizardGuides.extractBotId("discord", { botToken: discordToken })).toBe(snowflake);
    // Fallback to probedBotId when token prefix isn't a snowflake
    expect(wizardGuides.extractBotId("discord", { botToken: "opaque.token" }, "998877665544332211")).toBe(
      "998877665544332211",
    );
    // Telegram token prefix extraction
    expect(wizardGuides.extractBotId("telegram", { botToken: "7412345678:AAHxyz" })).toBe("7412345678");

    const creds = wizardGuides.buildCredentials("discord", { botToken: discordToken });
    expect(creds).toEqual({ botToken: discordToken, token: discordToken });

    // Render WorldSetupWizard and CredentialForm with Discord token auto-extracted ID hint
    const { WorldSetupWizard } = await importWeb<{
      WorldSetupWizard: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/wizard/WorldSetupWizard.tsx");
    const { CredentialForm } = await importWeb<{
      CredentialForm: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/wizard/CredentialForm.tsx");

    const wizardHtml = renderToStaticMarkup(
      h(WorldSetupWizard as never, {
        sessionId: "s1",
        agents: [{ agentId: "agent-ops", name: "运维助手" }],
        defaultAgentId: "agent-ops",
        busy: false,
        onCreateAccount: vi.fn(),
        onCreateInitialBinding: vi.fn(),
        onDone: vi.fn(),
      }),
    );
    expect(wizardHtml).toContain("选择平台");
    expect(wizardHtml).toContain("GitHub（代码仓）");
    expect(wizardHtml).toContain("先静默发现再通知我");
    expect(wizardHtml).toContain("wizard-sticky-action-bar");
    expect(wizardHtml).toContain("先测试连接");
    expect(wizardHtml).toContain("保存并启用机器人");

    const discordGuide = wizardGuides.resolveWizardGuide("discord");
    const credHtml = renderToStaticMarkup(
      h(CredentialForm as never, {
        platform: "discord",
        guide: discordGuide,
        qqAuthMode: "manual",
        onChangeQqAuthMode: vi.fn(),
        botLabel: "",
        onChangeBotLabel: vi.fn(),
        agentId: "agent-ops",
        onChangeAgentId: vi.fn(),
        agents: [{ agentId: "agent-ops", name: "运维助手" }],
        fieldValues: { botToken: discordToken },
        onChangeFieldValue: vi.fn(),
        liveTransport: true,
        onChangeLiveTransport: vi.fn(),
        apiBaseUrl: "",
        onChangeApiBaseUrl: vi.fn(),
        gatewayUrl: "",
        onChangeGatewayUrl: vi.fn(),
        isQrOnlyStep: false,
        resolvedBotId: snowflake,
      }),
    );
    expect(credHtml).toContain(snowflake);
  });

  it("supports dual-direction WorldFiltersPanel rendering and listWorldFilters API query params", async () => {
    const api = await importWeb<{
      listWorldFilters(q?: { direction?: string; scopeKey?: string; bindingName?: string }): Promise<unknown>;
    }>("../src/web/api.ts");
    const { WorldFiltersPanel } = await importWeb<{
      WorldFiltersPanel: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldFiltersPanel.tsx");

    await api.listWorldFilters({ direction: "outbound", bindingName: "tg-release-s1" });
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters", {
      query: { direction: "outbound", bindingName: "tg-release-s1" },
      server: null,
    });

    const overview = makeSampleOverview();
    const html = renderToStaticMarkup(
      h(WorldFiltersPanel as never, {
        filters: overview.filters ?? [],
        bindings: overview.bindings,
        selectedScopeKey: overview.scopes[0]!.scopeKey,
        busy: false,
        onRefresh: vi.fn(async () => undefined),
      }),
    );
    expect(html).toContain("过滤脚本");
    expect(html).toContain('data-ui="table"');
    expect(html).toContain("default-debounce");
    expect(html).toContain("mask-internal-ip");
    expect(html).toContain("入站");
    expect(html).toContain("出站");
    expect(html).toContain("编辑");
    expect(html).toContain("试跑");
  });

  it("supports FilterDryRunPanel and FilterRevisionsDrawer rendering & test/revisions/rollback API helpers", async () => {
    const api = await importWeb<{
      testWorldFilter(name: string, payload?: Record<string, unknown>): Promise<{ ok: boolean; result: { durationMs: number } }>;
      listWorldFilterRevisions(name: string, limit?: number): Promise<{ ruleName: string; revisions: Array<{ revision: number }> }>;
      rollbackWorldFilterRevision(name: string, revision: number): Promise<{ ok: boolean; restoredRevision?: number }>;
    }>("../src/web/api.ts");
    const { FilterDryRunPanel, FilterRevisionsDrawer } = await importWeb<{
      FilterDryRunPanel: (props: Record<string, unknown>) => unknown;
      FilterRevisionsDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/FilterRevisionsDrawer.tsx");

    const testRes = await api.testWorldFilter("mask-internal-ip", {
      scopeKey: "telegram/bot42/group/-10088/topic/7",
      sample: { text: "node 10.0.0.8" },
    });
    expect(testRes.ok).toBe(true);
    expect(testRes.result.durationMs).toBe(14);
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters/mask-internal-ip/test", {
      method: "POST",
      body: {
        scopeKey: "telegram/bot42/group/-10088/topic/7",
        sample: { text: "node 10.0.0.8" },
      },
      server: null,
    });

    const revRes = await api.listWorldFilterRevisions("mask-internal-ip", 20);
    expect(revRes.revisions).toHaveLength(2);
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters/mask-internal-ip/revisions", {
      query: { limit: 20 },
      server: null,
    });

    const overview = makeSampleOverview();
    const commandRule = overview.filters![1]!;
    mocks.renderedButtons.length = 0;

    const dryRunHtml = renderToStaticMarkup(
      h(FilterDryRunPanel as never, {
        rule: commandRule,
        defaultScopeKey: overview.scopes[0]!.scopeKey,
        initialResult: {
          ok: true,
          ruleName: "mask-internal-ip",
          direction: "outbound",
          decision: {
            action: "send",
            textOverride: "已替换内网 IP 为 [REDACTED]",
            reason: "命中内网脱敏规则",
          },
          durationMs: 11,
          stderr: "warn: sample trace",
        },
        onClose: vi.fn(),
      }),
    );
    expect(dryRunHtml).toContain("试跑结果");
    expect(dryRunHtml).toContain("11ms");
    expect(dryRunHtml).toContain("已替换内网 IP 为 [REDACTED]");
    expect(dryRunHtml).toContain("命中内网脱敏规则");
    expect(dryRunHtml).toContain("warn: sample trace");

    const runBtn = mocks.renderedButtons.find((b) => b.label === "运行试跑");
    expect(runBtn).toBeDefined();
    await runBtn!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/world/filters/mask-internal-ip/test",
      expect.objectContaining({ method: "POST" }),
    );

    mocks.renderedButtons.length = 0;
    const onRestored = vi.fn(async () => undefined);
    const revisionsHtml = renderToStaticMarkup(
      h(FilterRevisionsDrawer as never, {
        open: true,
        rule: commandRule,
        ruleName: "mask-internal-ip",
        initialTab: "revisions",
        initialRevisions: [
          {
            id: 3,
            ruleName: "mask-internal-ip",
            revision: 3,
            direction: "outbound",
            contentSha256: "11223344556677889900",
            sourceCode: "export default () => ({ action: 'send' });",
            status: "active",
            createdAt: "2026-12-21T02:00:00Z",
          },
          {
            id: 2,
            ruleName: "mask-internal-ip",
            revision: 2,
            direction: "outbound",
            contentSha256: "aabbccddeeff00112233",
            sourceCode: "throw new Error('boom');",
            status: "tripped",
            createdAt: "2026-12-21T01:00:00Z",
          },
          {
            id: 1,
            ruleName: "mask-internal-ip",
            revision: 1,
            direction: "outbound",
            contentSha256: "99887766554433221100",
            sourceCode: "export default () => ({ action: 'drop' });",
            status: "history",
            createdAt: "2026-12-20T01:00:00Z",
          },
        ],
        onRestored,
        onClose: vi.fn(),
      }),
    );
    expect(revisionsHtml).toContain('data-ui="drawer"');
    expect(revisionsHtml).toContain('data-ui="diff-viewer"');
    expect(revisionsHtml).toContain("v3");
    expect(revisionsHtml).toContain("v2");
    expect(revisionsHtml).toContain("v1");
    expect(revisionsHtml).toContain("当前");
    expect(revisionsHtml).toContain("已熔断");
    expect(revisionsHtml).toContain("历史");

    const rollbackBtns = mocks.renderedButtons.filter((b) => b.label === "回滚到此版本");
    expect(rollbackBtns.length).toBeGreaterThanOrEqual(1);
    await rollbackBtns[rollbackBtns.length - 1]!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters/mask-internal-ip/rollback", {
      method: "POST",
      body: { revision: 1 },
      server: null,
    });
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it("renders FilterRuleForm with 4 zero-code preset buttons and invokes POST /api/world/filters/from-preset", async () => {
    const api = await importWeb<{
      listWorldFilterPresets(): Promise<{ ok: true; presets: Array<{ id: string }> }>;
      createWorldFilterFromPreset(input: {
        presetId: string;
        scopeKey: string;
        enabled?: boolean;
      }): Promise<{ ok: true; scriptPath: string }>;
    }>("../src/web/api.ts");
    const { FilterRuleForm } = await importWeb<{
      FilterRuleForm: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/FilterRuleForm.tsx");

    const presetsRes = await api.listWorldFilterPresets();
    expect(presetsRes.ok).toBe(true);
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters/presets", { server: null });

    const overview = makeSampleOverview();
    const onRefresh = vi.fn(async () => undefined);
    mocks.renderedButtons.length = 0;

    const formHtml = renderToStaticMarkup(
      h(FilterRuleForm as never, {
        bindings: overview.bindings,
        defaultScopeKey: overview.scopes[0]!.scopeKey,
        busy: false,
        onSubmit: vi.fn(async () => undefined),
        onCancel: vi.fn(),
        onRefresh,
      }),
    );

    expect(formHtml).toContain("30%");
    expect(formHtml).toContain("3 秒");
    expect(formHtml).toContain("脱敏");
    expect(formHtml).toContain("草稿");

    const presetButtons = mocks.renderedButtons.filter(
      (b) => b.label.includes("使用") || b.label.includes("创建") || b.label.includes("30%"),
    );
    expect(presetButtons.length).toBeGreaterThanOrEqual(4);

    presetButtons[0]!.onClick?.();
    await vi.waitFor(() => {
      expect(onRefresh).toHaveBeenCalledTimes(1);
    });
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/filters/from-preset", {
      method: "POST",
      body: {
        presetId: "sample-30pct",
        scopeKey: overview.scopes[0]!.scopeKey,
        enabled: true,
      },
      server: null,
    });
  });

  it("renders WorldSettingsPage with global policy, concurrency input, offline watermarks table, and GitHub webhook callback/rotation", async () => {
    const api = await importWeb<{
      getWorldGlobalSettings(): Promise<{ ok: true; settings: { maxConcurrentWorkers: number } }>;
      patchWorldGlobalSettings(input: {
        defaultMemberToolPolicy?: string;
        maxConcurrentWorkers?: number;
      }): Promise<{ ok: true }>;
      rotateWorldWebhookSecret(input: {
        accountName: string;
        secret?: string;
      }): Promise<{ ok: true; maskedPreview: string }>;
    }>("../src/web/api.ts");
    const { WorldSettingsPage } = await importWeb<{
      WorldSettingsPage: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldSettingsPage.tsx");

    const loaded = await api.getWorldGlobalSettings();
    expect(loaded.ok).toBe(true);
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/settings", { server: null });

    mocks.renderedButtons.length = 0;
    const html = renderToStaticMarkup(
      h(WorldSettingsPage as never, {
        openPage: vi.fn(),
        initialSettings: {
          defaultMemberToolPolicy: "chat_only",
          maxConcurrentWorkers: 5,
          defaultOfflineCatchUp: "digest_batch",
          catchUpGraceMs: 90_000,
          webhookCallbackTemplate: "/api/world/webhooks/github/<accountName>",
          githubAccounts: [
            {
              accountName: "gh-main",
              botId: "gh-app-101",
              hasWebhookSecret: true,
              callbackPath: "/api/world/webhooks/github/gh-main",
            },
            {
              accountName: "gh-staging",
              botId: "gh-app-202",
              hasWebhookSecret: false,
              callbackPath: "/api/world/webhooks/github/gh-staging",
            },
          ],
        },
        initialWatermarks: [
          {
            accountName: "acc-tg-42",
            platform: "telegram",
            scopeKey: "*",
            cursorType: "telegram_update_id",
            cursorValue: "546265812",
            updatedAt: "2026-12-21T03:46:58Z",
          },
        ],
      }),
    );

    expect(html).toContain('data-ui="settings-section"');
    expect(html).toContain("全局群友安全档位");
    expect(html).toContain("Worker 最大并发");
    expect(html).toContain("离线同步水位");
    expect(html).toContain("546265812");
    expect(html).toContain("gh-main");
    expect(html).toContain("gh-staging");
    expect(html).toContain("/api/world/webhooks/github/");
  });

  it("renders split WorldScopeDetailCard sections, WorldBindingsView table, WorldOnboardingEmpty, and 8-step WorldExplainPanel", async () => {
    const overview = makeSampleOverview();
    const scope = overview.scopes[0]!;
    const bot = overview.bots[0]!;

    const { WorldScopeDetailCard } = await importWeb<{
      WorldScopeDetailCard: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/scope-detail/WorldScopeDetailCard.tsx");
    const { WorldBindingsView } = await importWeb<{
      WorldBindingsView: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/bindings/WorldBindingsView.tsx");
    const { WorldOnboardingEmpty } = await importWeb<{
      WorldOnboardingEmpty: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldOnboardingEmpty.tsx");
    const { WorldExplainPanel } = await importWeb<{
      WorldExplainPanel: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldExplainPanel.tsx");

    const detailHtml = renderToStaticMarkup(
      h(WorldScopeDetailCard as never, {
        selectedScope: scope,
        overview,
        activeBot: bot,
        activeDiagnostic: null,
        testingActiveBot: false,
        currentSessionId: "s1",
        availableSessions: [{ sessionId: "s1", title: "研发主对话" }],
        selectedDeliveries: [],
        busy: false,
        stoppingKey: null,
        stopFeedback: null,
        onDismissStopFeedback: vi.fn(),
        onStopTurn: vi.fn(async () => undefined),
        onTestBot: vi.fn(async () => undefined),
        onBindSession: vi.fn(async () => undefined),
        onPatchBinding: vi.fn(async () => undefined),
        onCreateSessionAndBind: vi.fn(async () => undefined),
        onRefresh: vi.fn(async () => undefined),
      }),
    );

    expect(detailHtml).toContain('data-ui="entity-header"');
    expect(detailHtml).toContain("即刻操作");
    expect(detailHtml).toContain("自动接发");
    expect(detailHtml).toContain("能力与安全");
    expect(detailHtml).toContain("sample-30pct");
    expect(detailHtml).toContain("mask-internal-ip");
    expect(detailHtml).toContain("回复原消息");
    expect(detailHtml).toContain("主动发群消息");
    expect(detailHtml).toContain("Simon");
    expect(detailHtml).toContain("Alice");

    const bindingsHtml = renderToStaticMarkup(
      h(WorldBindingsView as never, {
        overview,
        sessionId: "s1",
        availableSessions: [{ sessionId: "s1", title: "研发主对话" }],
        agents: [{ agentId: "agent-ops", name: "运维助手" }],
        defaultAgentId: "agent-ops",
        busy: false,
        onCreateBinding: vi.fn(async () => undefined),
        onPatchBinding: vi.fn(async () => undefined),
        onDeleteBinding: vi.fn(async () => undefined),
        onCreateAccount: vi.fn(async () => undefined),
        onDeleteAccount: vi.fn(async () => undefined),
      }),
    );
    expect(bindingsHtml).toContain("机器人默认规则");
    expect(bindingsHtml).toContain("空间绑定规则");
    expect(bindingsHtml).toContain('data-ui="table"');
    expect(bindingsHtml).toContain("核心研发群");

    const emptyHtml = renderToStaticMarkup(
      h(WorldOnboardingEmpty as never, {
        overview: { ...overview, bots: [], accounts: [], scopes: [], bindings: [] },
        onPrefillComposer: vi.fn(),
        onStartScenario: vi.fn(),
      }),
    );
    expect(emptyHtml).toContain("跟 AI 说一声");
    expect(emptyHtml).not.toContain("<textarea");
    expect(emptyHtml).not.toContain("发送给 AI");
    expect(emptyHtml).toContain("手机私聊随身助手");
    expect(emptyHtml).toContain("GitHub 仓库维护与 PR 审查");
    expect(emptyHtml).toContain("手动填写接入表单 →");

    const explainHtml = renderToStaticMarkup(
      h(WorldExplainPanel as never, {
        overview,
        onOpenFilterDrawer: vi.fn(),
      }),
    );
    expect(explainHtml).toContain("最近动态");
    expect(explainHtml).toContain("8 步消息链路");
    expect(explainHtml).toContain("模拟干跑");

    // Round 27: Unified Inbox Drawer + Markdown worker summary cleanup + zero raw path inputs in ProactiveSendDrawer
    const { WorldInboxDrawer } = await importWeb<{ WorldInboxDrawer: React.ComponentType<Record<string, unknown>> }>(
      "../src/web/components/WorldInboxDrawer.tsx",
    );
    const { formatWorkerHeadline } = await importWeb<{ formatWorkerHeadline: (w: Record<string, unknown>) => string }>(
      "../src/web/components/inbox-helpers.ts",
    );
    expect(formatWorkerHeadline({ summary: "1. **拉取与 Rebase**：执行 `git rebase` 完成" })).not.toContain("**");
    expect(formatWorkerHeadline({ summary: "1. **拉取与 Rebase**：执行 `git rebase` 完成" })).not.toContain("`");

    const inboxHtml = renderToStaticMarkup(
      h(WorldInboxDrawer as never, {
        open: true,
        overview,
        approvals: [],
        busyApprovalId: null,
        busy: false,
        stoppingTurnKey: null,
        onResolveApproval: vi.fn(),
        onClaimFirstOwner: vi.fn(),
        onStopTurn: vi.fn(),
        onRefresh: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(inboxHtml).toContain("待处理中心");
    expect(inboxHtml).toContain("待处理");
    expect(inboxHtml).toContain("历史");

    const { ProactiveSendDrawer } = await importWeb<{ ProactiveSendDrawer: React.ComponentType<Record<string, unknown>> }>(
      "../src/web/components/scope-detail/ProactiveSendDrawer.tsx",
    );
    const sendDrawerHtml = renderToStaticMarkup(
      h(ProactiveSendDrawer as never, {
        open: true,
        scope: overview.scopes[0],
        onClose: vi.fn(),
        onSent: vi.fn(),
      }),
    );
    expect(sendDrawerHtml).toContain("发消息");
    expect(sendDrawerHtml).not.toContain("C:/path/to/screenshot.png");
    expect(sendDrawerHtml).not.toContain("C:/path/to/report.pdf");
  });

  it("Round 28: renders chat-first WorldSimpleView, dual-mode WorldWorkspaceHeader, and sends editable prompts via api-chat", async () => {
    const overview = makeSampleOverview();
    const { WorldSimpleView } = await importWeb<{
      WorldSimpleView: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldSimpleView.tsx");
    const { WorldWorkspaceHeader } = await importWeb<{
      WorldWorkspaceHeader: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldWorkspaceHeader.tsx");
    const intentsMod = await importWeb<{
      buildOnboardDraft: (scenario?: string) => string;
      buildScopeIntents: (scope: WorldScopeNode) => Array<{ id: string; title: string; prompt: string }>;
      buildBotIntents: (bot: WorldBotInfo) => Array<{ id: string; title: string; prompt: string }>;
      formatPlainScopeStatus: (
        scope: WorldScopeNode,
        binding?: WorldBindingRecord,
      ) => { label: string; tone: string };
    }>("../src/web/components/WorldSimpleIntents.ts");
    const chatApi = await importWeb<{
      sendMessageToAiChat: (opts: {
        sessionId?: string;
        text: string;
        projectId?: string;
        agentId?: string;
        onNavigateSession?: (sessionId: string) => void;
      }) => Promise<{ sessionId: string; createdNewSession: boolean; queued?: boolean }>;
    }>("../src/web/api-chat.ts");

    // 1. Default Simple View header hides 4 engineering tabs; Advanced header exposes them + back button
    const simpleHeaderHtml = renderToStaticMarkup(
      h(WorldWorkspaceHeader as never, {
        overview,
        selectedScopeKey: overview.scopes[0]?.scopeKey ?? null,
        subView: "tree",
        viewMode: "simple",
        inboxPendingCount: 2,
        onChangeSubView: vi.fn(),
        onOpenInbox: vi.fn(),
        onOpenWizard: vi.fn(),
        onStartChatOnboard: vi.fn(),
        onEnterAdvanced: vi.fn(),
        onExitAdvanced: vi.fn(),
      }),
    );
    expect(simpleHeaderHtml).toContain("待处理");
    expect(simpleHeaderHtml).toContain("接入");
    expect(simpleHeaderHtml).toContain("高级视图");
    expect(simpleHeaderHtml).not.toContain("返回简洁视图");
    expect(simpleHeaderHtml).not.toContain('data-ui="tabs"');

    const advancedHeaderHtml = renderToStaticMarkup(
      h(WorldWorkspaceHeader as never, {
        overview,
        selectedScopeKey: overview.scopes[0]?.scopeKey ?? null,
        subView: "tree",
        viewMode: "advanced",
        inboxPendingCount: 0,
        onChangeSubView: vi.fn(),
        onOpenInbox: vi.fn(),
        onOpenWizard: vi.fn(),
        onEnterAdvanced: vi.fn(),
        onExitAdvanced: vi.fn(),
      }),
    );
    expect(advancedHeaderHtml).toContain("返回简洁视图");
    expect(advancedHeaderHtml).toContain('data-ui="dropdown"');
    expect(advancedHeaderHtml).toContain("空间");
    expect(advancedHeaderHtml).toContain("规则");
    expect(advancedHeaderHtml).toContain("扩展");
    expect(advancedHeaderHtml).toContain("链路");

    // 2. Simple View renders everyday-Chinese status, compact actions, editable composer, and on-demand advanced link
    const withDiscoveredOverview: WorldOverviewResponse = {
      ...overview,
      scopes: [
        ...overview.scopes,
        {
          ...overview.scopes[0]!,
          scopeKey: "feishu/bot-1/group/unbound-chat",
          chatLabel: "未启用发现群",
          discovered: true,
          boundSessionIds: [],
        },
      ],
    };
    const simpleHtml = renderToStaticMarkup(
      h(WorldSimpleView as never, {
        overview: withDiscoveredOverview,
        busy: false,
        chatSending: false,
        onSendChat: vi.fn(async () => true),
        onPatchBinding: vi.fn(async () => undefined),
        onOpenSession: vi.fn(),
        onOpenAdvanced: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
      }),
    );
    expect(simpleHtml).toContain("核心研发群");
    expect(simpleHtml).toContain('data-platform-icon="telegram"');
    expect(simpleHtml).toContain("#229ED9");
    expect(simpleHtml).toContain("自动回复");
    expect(simpleHtml).toContain("未启用的群聊");
    expect(simpleHtml).not.toContain("未启用发现群");
    expect(simpleHtml).toContain("打开对话");
    expect(simpleHtml).toContain("暂停回复");
    expect(simpleHtml).toContain("发消息 / 传图");
    expect(simpleHtml).toContain("跟 AI 说一声");
    expect(simpleHtml).not.toContain("<textarea");
    expect(simpleHtml).not.toContain("发送给 AI");
    expect(simpleHtml).toContain("控制 AI 什么时候说话");
    expect(simpleHtml).toContain("给消息加把关和过滤");
    expect(simpleHtml).toContain("查一下刚才为什么没回");
    expect(simpleHtml).toContain("交给独立助手或换群继续");
    expect(simpleHtml).toContain("查看底层配置与链路排查 →");
    expect(simpleHtml).not.toContain("Router-Worker");
    expect(simpleHtml).not.toContain("Pass-Through");
    expect(simpleHtml).not.toContain("30% 随机插嘴");

    // Round 29: Multi-color IM brand icons, inspiration chips in WorldChatComposer, and fixed full-height FilterSourceEditor
    const { WorldPlatformIcon } = await importWeb<{
      WorldPlatformIcon: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldPlatformIcon.tsx");
    const brandsHtml = renderToStaticMarkup(
      h(
        "div",
        null,
        h(WorldPlatformIcon as never, { platform: "feishu" }),
        h(WorldPlatformIcon as never, { platform: "telegram" }),
        h(WorldPlatformIcon as never, { platform: "discord" }),
        h(WorldPlatformIcon as never, { platform: "qq" }),
        h(WorldPlatformIcon as never, { platform: "wechat" }),
        h(WorldPlatformIcon as never, { platform: "github" }),
      ),
    );
    expect(brandsHtml).toContain("#3370FF");
    expect(brandsHtml).toContain("#00D6B9");
    expect(brandsHtml).toContain("#133C9A");
    expect(brandsHtml).toContain("#229ED9");
    expect(brandsHtml).toContain("#5865F2");
    expect(brandsHtml).toContain("#1EBAFC");
    expect(brandsHtml).toContain("#07C160");

    const { WorldChatComposer } = await importWeb<{
      WorldChatComposer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldChatComposer.tsx");
    const composerHtml = renderToStaticMarkup(
      h(WorldChatComposer as never, {
        draft: "测试草稿",
        onDraftChange: vi.fn(),
        onSend: vi.fn(),
        inspirations: [
          { label: "只在 @ 我时回复", prompt: "请帮我改成仅 @ 回复" },
          { label: "过滤水群只回重点", prompt: "请帮我建一条过滤规则" },
        ],
        onPickInspiration: vi.fn(),
      }),
    );
    expect(composerHtml).toContain("例如这样说：");
    expect(composerHtml).toContain("只在 @ 我时回复");
    expect(composerHtml).toContain("过滤水群只回重点");
    expect(composerHtml).not.toContain("<textarea");
    expect(composerHtml).not.toContain("发送给 AI");

    const { FilterSourceTab } = await importWeb<{
      FilterSourceTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/FilterSourceEditor.tsx");
    const commandRule =
      overview.filters?.find((f) => f.kind === "command") ?? {
        ...overview.filters![0]!,
        kind: "command" as const,
      };
    const sourceTabHtml = renderToStaticMarkup(
      h(FilterSourceTab as never, {
        rule: commandRule,
        onSaved: vi.fn(async () => undefined),
      }),
    );
    expect(sourceTabHtml).toContain("height:380px");
    expect(sourceTabHtml).toContain('rows="18"');
    expect(sourceTabHtml).toContain("自动换行");

    // 3. Intent & plain status helpers
    expect(intentsMod.buildOnboardDraft("general")).toContain("接入");
    const scopeIntents = intentsMod.buildScopeIntents(overview.scopes[0]!) as Array<{
      id: string;
      title: string;
      prompt: string;
      inspirations?: readonly unknown[];
    }>;
    expect(scopeIntents.length).toBeGreaterThanOrEqual(6);
    for (const item of scopeIntents) {
      expect(item.inspirations?.length ?? 0).toBeGreaterThanOrEqual(2);
    }
    expect(intentsMod.buildBotIntents(overview.bots[0]!).length).toBeGreaterThanOrEqual(5);
    expect(intentsMod.formatPlainScopeStatus(overview.scopes[0]!, overview.bindings[0]).label).toBe("自动回复");
    expect(
      intentsMod.formatPlainScopeStatus(overview.scopes[0]!, {
        ...overview.bindings[0]!,
        on: "mention",
      }).label,
    ).toBe("仅 @ 回复");
    expect(
      intentsMod.formatPlainScopeStatus(overview.scopes[0]!, {
        ...overview.bindings[0]!,
        enabled: false,
      }).label,
    ).toBe("已暂停");

    // 4. sendMessageToAiChat sends to existing session and auto-creates when absent
    mocks.apiFetchCalls.length = 0;
    const directRes = await chatApi.sendMessageToAiChat({
      sessionId: "sess-live-1",
      text: "  帮我把这个群改成仅 @ 回复  ",
    });
    expect(directRes.sessionId).toBe("sess-live-1");
    expect(directRes.createdNewSession).toBe(false);
    expect(mocks.apiFetchCalls.at(-1)?.path).toBe("/api/sessions/sess-live-1/tasks");
    expect(mocks.apiFetchCalls.at(-1)?.options?.body).toEqual({
      input: [{ type: "text", text: "帮我把这个群改成仅 @ 回复" }],
      queueIfBusy: true,
    });

    const autoRes = await chatApi.sendMessageToAiChat({ text: "帮我接入飞书机器人" });
    expect(autoRes.sessionId).toBe("sess-auto-created");
    expect(autoRes.createdNewSession).toBe(true);
    expect(mocks.navigatedTo).toContain("/chat/sess-auto-created");
    expect(mocks.apiFetchCalls.at(-1)?.path).toBe("/api/sessions/sess-auto-created/tasks");

    await expect(chatApi.sendMessageToAiChat({ sessionId: "sess-live-1", text: "   " })).rejects.toThrow();
  });

  it("enforces strict plugin import boundaries, zero circular imports, aesthetic gates, and modular line-count gates across src/web/**", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    walk(WEB_ROOT);
    expect(files.length).toBeGreaterThanOrEqual(20);

    const forbidden = [
      "@prismshadow/penguin-web/",
      '"@prismshadow/penguin-web"',
      "'@prismshadow/penguin-web'",
      "@prismshadow/penguin-library-messaging",
      "@prismshadow/penguin-library-session",
      "node:fs",
      "node:path",
    ];
    const forbiddenDecorRe = /border-l-[24]|border-l-(emerald|amber|red|sky|blue|rose|violet|indigo)|bg-gradient-/;

    const graph = new Map<string, string[]>();
    const importRe = /from\s+["']([^"']+)["']/g;

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/).length;
      const rel = path.relative(WEB_ROOT, file).replace(/\\/g, "/");

      for (const bad of forbidden) {
        expect(content, `${rel} must not import ${bad}`).not.toContain(bad);
      }
      if (rel.endsWith(".tsx")) {
        expect(content, `${rel} must not use decorative colored left stripes or gradients`).not.toMatch(forbiddenDecorRe);
      }
      expect(lines, `${rel} (${lines} lines) must stay <= 450`).toBeLessThanOrEqual(450);

      const deps: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = importRe.exec(content)) !== null) {
        const spec = m[1]!;
        if (!spec.startsWith(".")) continue;
        const base = path.resolve(path.dirname(file), spec);
        const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
        const hit = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
        if (hit && hit.startsWith(WEB_ROOT)) {
          deps.push(path.relative(WEB_ROOT, hit).replace(/\\/g, "/"));
        }
      }
      graph.set(rel, deps);
    }

    // Check split & new component gates specifically (<= 450 lines)
    for (const gated of [
      "components/WorldWorkspacePanel.tsx",
      "components/scope-detail/WorldScopeDetailCard.tsx",
      "components/bindings/WorldBindingsView.tsx",
      "components/wizard/WorldSetupWizard.tsx",
      "components/WorldFiltersPanel.tsx",
      "components/FilterRevisionsDrawer.tsx",
      "components/FilterRuleForm.tsx",
      "components/WorldSettingsPage.tsx",
      "components/WorldOfflineCatchUpSection.tsx",
      "api-chat.ts",
      "components/WorldChatComposer.tsx",
      "components/WorldPlatformIcon.tsx",
      "components/WorldSimpleIntents.ts",
      "components/WorldSimpleView.tsx",
      "api-extensions.ts",
      "api-extensions-pkg.ts",
      "components/extensions/ExtensionWorkbenchDrawer.tsx",
      "components/extensions/ExtensionSourceTab.tsx",
      "components/extensions/useExtensionSourceState.ts",
      "components/extensions/ExtensionConfigTab.tsx",
      "components/extensions/extension-config-helpers.ts",
      "components/extensions/ExtensionKvTab.tsx",
      "components/extensions/ExtensionDataFilesSection.tsx",
      "components/extensions/ExtensionLogsSection.tsx",
      "components/extensions/CuratedPacksSection.tsx",
      "components/extensions/ExtensionDryRunTab.tsx",
      "components/extensions/ExtensionDryRunResultPanel.tsx",
      "components/extensions/ExtensionCreateDrawer.tsx",
      "components/extensions/ExtensionRowActions.tsx",
      "components/extensions/ExtensionsSection.tsx",
    ]) {
      const full = path.join(WEB_ROOT, gated);
      const count = fs.readFileSync(full, "utf8").split(/\r?\n/).length;
      expect(count, `${gated} (${count} lines) must be <= 450`).toBeLessThanOrEqual(450);
    }

    // Cycle detection (DFS)
    const state = new Map<string, "visiting" | "done">();
    const visit = (node: string, trail: string[]) => {
      state.set(node, "visiting");
      for (const next of graph.get(node) ?? []) {
        if (state.get(next) === "visiting") {
          throw new Error(`Circular import detected: ${[...trail, node, next].join(" -> ")}`);
        }
        if (!state.has(next)) visit(next, [...trail, node]);
      }
      state.set(node, "done");
    };
    for (const node of graph.keys()) {
      if (!state.has(node)) visit(node, []);
    }
  });

  it("separates transport reconnect logs from default message pipeline view and avoids fake 8-step green checks", async () => {
    const overview = makeSampleOverview();
    overview.recentActivity = [
      {
        id: "act-tr-1",
        kind: "transport",
        status: "warning",
        platform: "telegram",
        summary: "Telegram 机器人 (@dev_bot) 正在自动重连（已重试 1 次）",
        detail: "fetch failed: TLS disconnected",
        at: "2026-12-21T13:46:00Z",
      },
      {
        id: "act-tr-2",
        kind: "transport",
        status: "ok",
        platform: "telegram",
        summary: "Telegram 机器人 (@dev_bot) 实时连接已就绪",
        at: "2026-12-21T13:46:21Z",
      },
    ];

    const helpers = await importWeb<{
      countActivityBuckets: (entries: unknown[]) => Record<string, number>;
      buildTransportEventDetail: (entry: unknown, ov: WorldOverviewResponse) => {
        liveStatusLabel: string;
        advice: string;
      };
    }>("../src/web/components/explain-pipeline-helpers.ts");
    const { WorldExplainPanel } = await importWeb<{
      WorldExplainPanel: React.ComponentType<Record<string, unknown>>;
    }>("../src/web/components/WorldExplainPanel.tsx");

    const counts = helpers.countActivityBuckets(overview.recentActivity);
    expect(counts.messages).toBe(0);
    expect(counts.transport).toBe(2);

    const transportInfo = helpers.buildTransportEventDetail(overview.recentActivity[0], overview);
    expect(transportInfo.advice).toContain("恢复在线");

    const html = renderToStaticMarkup(
      h(WorldExplainPanel, {
        overview,
        currentSessionId: "s1",
      }),
    );
    expect(html).toContain("data-ui=\"split-pane\"");
    expect(html).toContain("仅看当前对话");
    expect(html).toContain("消息动态 (0)");
    expect(html).toContain("连接日志 (2)");
    expect(html).toContain("暂无消息流转记录");
    expect(html).toContain("待模拟");
    expect(html).not.toContain("正在自动重连");
  });

  it("C6: supports api-extensions wrappers, Simple View extension guide & quick-commands row, Extensions Workbench, and Explain extension deep-link", async () => {
    const overview = makeSampleOverview();
    const scopeKey = overview.scopes[0]!.scopeKey;
    const sampleExtension = {
      name: "group-checkin",
      title: "签到积分指令",
      description: "每日签到领积分与连签排行",
      filePath: "/tmp/world-extensions/group-checkin.mjs",
      scopeKey,
      enabled: true,
      mode: "standard" as const,
      status: "active" as const,
      consecutiveFailures: 0,
      activeRevision: 2,
      manifest: {
        name: "group-checkin",
        title: "签到积分指令",
        version: "1.0.0",
        description: "每日签到领积分与连签排行",
        hooks: ["onCommand" as const],
        commands: [
          { name: "签到", description: "每日签到领积分", permission: "anyone" as const },
          { name: "积分", description: "查看个人积分", permission: "anyone" as const },
        ],
      },
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T02:00:00Z",
    };
    const sampleCommands = [
      {
        name: "stop",
        aliases: ["停止"],
        usage: "/stop",
        description: "中止当前正在进行的 AI 回复",
        permission: "trusted_owner" as const,
        source: "builtin" as const,
        scopeKey: "*",
        reserved: true,
      },
      {
        name: "签到",
        aliases: ["checkin"],
        usage: "/签到",
        description: "每日签到领积分",
        permission: "anyone" as const,
        source: "extension" as const,
        extensionName: "group-checkin",
        scopeKey,
      },
      {
        name: "积分",
        aliases: [],
        usage: "/积分",
        description: "查看当前积分与连签天数",
        permission: "anyone" as const,
        source: "extension" as const,
        extensionName: "group-checkin",
        scopeKey,
      },
    ];

    // 1. Typed API wrappers re-exported from src/web/api.ts
    const api = await importWeb<Record<string, (...args: unknown[]) => Promise<unknown>>>("../src/web/api.ts");
    await api.listWorldExtensions!();
    await api.createWorldExtension!({ name: "group-checkin", templateId: "checkin", scopeKey });
    await api.fetchWorldExtensionSource!("group-checkin");
    await api.saveWorldExtensionSource!("group-checkin", { content: "export const x = 1;", note: "v2" });
    await api.patchWorldExtension!("group-checkin", { enabled: false, mode: "restricted" });
    await api.reloadWorldExtension!("group-checkin");
    await api.listWorldExtensionRevisions!("group-checkin", 10);
    await api.rollbackWorldExtensionRevision!("group-checkin", 1);
    await api.dryRunWorldExtension!("group-checkin", { kind: "message", text: "/签到", scopeKey });
    await api.listWorldExtensionKv!("group-checkin", { scopeKey, prefix: "points:" });
    await api.listWorldCommands!(scopeKey);
    await api.deleteWorldExtension!("group-checkin");

    const paths = mocks.apiFetchCalls.map((c) => `${String(c.options?.method ?? "GET")} ${c.path}`);
    expect(paths).toContain("GET /api/world/extensions");
    expect(paths).toContain("POST /api/world/extensions");
    expect(paths).toContain("GET /api/world/extensions/group-checkin/source");
    expect(paths).toContain("PUT /api/world/extensions/group-checkin/source");
    expect(paths).toContain("PATCH /api/world/extensions/group-checkin");
    expect(paths).toContain("POST /api/world/extensions/group-checkin/reload");
    expect(paths).toContain("GET /api/world/extensions/group-checkin/revisions");
    expect(paths).toContain("POST /api/world/extensions/group-checkin/rollback");
    expect(paths).toContain("POST /api/world/extensions/group-checkin/dry-run");
    expect(paths).toContain("GET /api/world/extensions/group-checkin/kv");
    expect(paths).toContain("GET /api/world/commands");
    expect(paths).toContain("DELETE /api/world/extensions/group-checkin");

    // 2. Simple View: preset + inspirations + zero-noise quick-commands row
    const intentsMod = await importWeb<{
      buildScopeIntents: (scope: WorldScopeNode) => Array<{
        id: string;
        title: string;
        prompt: string;
        inspirations: ReadonlyArray<{ label: string; prompt: string }>;
      }>;
    }>("../src/web/components/WorldSimpleIntents.ts");
    const imIntents = intentsMod.buildScopeIntents(overview.scopes[0]!);
    const extIntent = imIntents.find((i) => i.id === "im-extension-play");
    expect(extIntent).toBeDefined();
    expect(extIntent!.title).toBe("给群加个小指令或自动玩法");
    expect(extIntent!.prompt).toContain("world_extension");
    expect(extIntent!.inspirations.map((i) => i.label)).toEqual([
      "加个 /签到 和积分榜",
      "新人进群自动发欢迎语",
      "每天定时总结群里聊了什么",
    ]);

    const { WorldSimpleView } = await importWeb<{
      WorldSimpleView: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldSimpleView.tsx");

    // Zero-noise when no extension commands match
    const simpleNoCmdHtml = renderToStaticMarkup(
      h(WorldSimpleView as never, {
        overview,
        busy: false,
        chatSending: false,
        onSendChat: vi.fn(async () => true),
        onOpenAdvanced: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
      }),
    );
    expect(simpleNoCmdHtml).toContain("给群加个小指令或自动玩法");
    expect(simpleNoCmdHtml).not.toContain("条快捷指令");

    // Quiet single ListRow when matching extension commands exist + "查看" jumps to scripts tab
    mocks.renderedButtons.length = 0;
    const onOpenAdvanced = vi.fn();
    const simpleWithCmdHtml = renderToStaticMarkup(
      h(WorldSimpleView as never, {
        overview: { ...overview, extensions: [sampleExtension], commands: sampleCommands },
        busy: false,
        chatSending: false,
        onSendChat: vi.fn(async () => true),
        onOpenAdvanced,
        onRefresh: vi.fn(async () => undefined),
      }),
    );
    expect(simpleWithCmdHtml).toContain("已启用 2 条快捷指令");
    expect(simpleWithCmdHtml).toContain("/签到 · /积分");
    const viewCmdBtn = mocks.renderedButtons.find((b) => b.label === "查看");
    expect(viewCmdBtn).toBeDefined();
    viewCmdBtn!.onClick?.();
    expect(onOpenAdvanced).toHaveBeenCalledWith("scripts", scopeKey);

    // 3. Advanced View: WorldFiltersPanel sub-tabs + Extensions table + Commands table + Drawers
    const { WorldFiltersPanel } = await importWeb<{
      WorldFiltersPanel: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldFiltersPanel.tsx");
    mocks.renderedButtons.length = 0;
    const onRefresh = vi.fn(async () => undefined);
    const extPanelHtml = renderToStaticMarkup(
      h(WorldFiltersPanel as never, {
        overview: { ...overview, extensions: [sampleExtension], commands: sampleCommands },
        filters: overview.filters ?? [],
        extensions: [sampleExtension],
        commands: sampleCommands,
        selectedScopeKey: scopeKey,
        busy: false,
        onRefresh,
      }),
    );
    expect(extPanelHtml).toContain("插件与指令 (1)");
    expect(extPanelHtml).toContain("收发过滤脚本 (2)");
    expect(extPanelHtml).toContain("已注册斜杠指令");
    expect(extPanelHtml).toContain("内置 1 · 扩展 2");
    expect(extPanelHtml).toContain("/stop");
    expect(extPanelHtml).toContain("/签到");
    expect(extPanelHtml).toContain("签到积分指令");
    expect(extPanelHtml).toContain("group-checkin");
    expect(extPanelHtml).toContain("编辑");
    expect(extPanelHtml).toContain("试跑");
    expect(extPanelHtml).toContain('data-ui="dropdown"');
    // Secondary actions stay tucked inside the narrow-dock overflow menu when closed
    expect(extPanelHtml).not.toContain('data-ui="dropdown-menu"');

    // Open row overflow menu exposes 重载 / 停用 / 删除 and triggers reload API
    const { ExtensionRowActions } = await importWeb<{
      ExtensionRowActions: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionRowActions.tsx");
    mocks.renderedButtons.length = 0;
    const openRowActionsHtml = renderToStaticMarkup(
      h(ExtensionRowActions as never, {
        extension: sampleExtension,
        disabled: false,
        defaultMenuOpen: true,
        onOpenWorkbench: vi.fn(),
        onReload: (name: string) => void api.reloadWorldExtension!(name),
        onToggleEnabled: vi.fn(),
        onRequestDelete: vi.fn(),
      }),
    );
    expect(openRowActionsHtml).toContain("重载");
    expect(openRowActionsHtml).toContain("停用");
    expect(openRowActionsHtml).toContain("删除");
    const reloadBtn = mocks.renderedButtons.find((b) => b.label === "重载");
    expect(reloadBtn).toBeDefined();
    reloadBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/world/extensions/group-checkin/reload",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // ExtensionCreateDrawer: 4 templates + custom form + template creation callback
    const { ExtensionCreateDrawer } = await importWeb<{
      ExtensionCreateDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionCreateDrawer.tsx");
    mocks.renderedButtons.length = 0;
    const onCreated = vi.fn();
    const createHtml = renderToStaticMarkup(
      h(ExtensionCreateDrawer as never, {
        open: true,
        bindings: overview.bindings,
        scopes: overview.scopes,
        defaultScopeKey: scopeKey,
        onCreated,
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(createHtml).toContain("签到积分指令");
    expect(createHtml).toContain("关键词秒回");
    expect(createHtml).toContain("新人入群欢迎");
    expect(createHtml).toContain("定时群聊摘要");
    expect(createHtml).toContain("高级选项");
    expect(createHtml).toContain("受限模式");
    const useTemplateBtn = mocks.renderedButtons.find((b) => b.label === "使用");
    expect(useTemplateBtn).toBeDefined();
    useTemplateBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ name: "group-checkin" }));
    });

    // ExtensionWorkbenchDrawer: 4 tabs (source, revisions, dryrun, kv)
    const { ExtensionWorkbenchDrawer } = await importWeb<{
      ExtensionWorkbenchDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionWorkbenchDrawer.tsx");

    const wbSourceHtml = renderToStaticMarkup(
      h(ExtensionWorkbenchDrawer as never, {
        open: true,
        extension: sampleExtension,
        initialTab: "source",
        initialSource: {
          name: "group-checkin",
          filePath: "/tmp/world-extensions/group-checkin.mjs",
          content: "export async function onCommand() {}",
          sha256: "abc1234567890def",
          activeRevision: 2,
          updatedAt: "2026-12-22T02:00:00Z",
        },
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(wbSourceHtml).toContain("源码编辑");
    expect(wbSourceHtml).toContain("配置");
    expect(wbSourceHtml).toContain("版本对比");
    expect(wbSourceHtml).toContain("模拟试跑");
    expect(wbSourceHtml).toContain("数据与文件");
    expect(wbSourceHtml).toContain("height:380px");
    expect(wbSourceHtml).toContain("热重载");
    expect(wbSourceHtml).toContain("保存快照");
    expect(wbSourceHtml).toContain("保存并试跑");
    expect(wbSourceHtml).toContain("运行模式");

    const wbRevsHtml = renderToStaticMarkup(
      h(ExtensionWorkbenchDrawer as never, {
        open: true,
        extension: sampleExtension,
        initialTab: "revisions",
        initialRevisions: [
          { id: 2, extName: "group-checkin", revision: 2, contentSha256: "11223344", sourceCode: "export const v = 2;", source: "local", status: "tripped", createdAt: "2026-12-22T02:00:00Z" },
          { id: 1, extName: "group-checkin", revision: 1, contentSha256: "55667788", sourceCode: "export const v = 1;", source: "template", status: "history", createdAt: "2026-12-22T01:00:00Z" },
        ],
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(wbRevsHtml).toContain('data-ui="diff-viewer"');
    expect(wbRevsHtml).toContain("已熔断");

    const wbDryRunHtml = renderToStaticMarkup(
      h(ExtensionWorkbenchDrawer as never, {
        open: true,
        extension: sampleExtension,
        initialTab: "dryrun",
        initialDryRunResult: {
          ok: true,
          extName: "group-checkin",
          hook: "onCommand",
          decision: { action: "reply", text: "签到成功！获得 +18 积分" },
          durationMs: 6,
          logs: ["[checkin] ok"],
          repliedText: "签到成功！获得 +18 积分",
          sideEffects: false,
        },
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(wbDryRunHtml).toContain("斜杠指令");
    expect(wbDryRunHtml).toContain("新人入群");
    expect(wbDryRunHtml).toContain("定时触发");
    expect(wbDryRunHtml).toContain("出站改写");
    expect(wbDryRunHtml).toContain("0 Token 秒回");
    expect(wbDryRunHtml).toContain("签到成功！获得 +18 积分");
    expect(wbDryRunHtml).toContain("6ms");

    const wbKvHtml = renderToStaticMarkup(
      h(ExtensionWorkbenchDrawer as never, {
        open: true,
        extension: sampleExtension,
        initialTab: "kv",
        initialKvEntries: [
          { extName: "group-checkin", scopeKey, key: "points:u1", value: { score: 88 }, updatedAt: "2026-12-22T02:30:00Z" },
        ],
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(wbKvHtml).toContain("points:u1");
    expect(wbKvHtml).toContain("88");

    // 4. Explain 8-Step Upgrade: extensionName jump action + extension activity bucket
    const { WorldExplainPanel, toStepLineItems } = await importWeb<{
      WorldExplainPanel: (props: Record<string, unknown>) => unknown;
      toStepLineItems: (
        steps: unknown[],
        onOpenFilter?: (n: string) => void,
        onOpenExt?: (n: string) => void,
      ) => Array<{ key: string; detail?: unknown }>;
    }>("../src/web/components/WorldExplainPanel.tsx");

    mocks.renderedButtons.length = 0;
    const onOpenExtensionDrawer = vi.fn();
    const stepItems = toStepLineItems(
      [
        {
          key: "fast_path",
          title: "控制指令与扩展快通道",
          state: "done",
          fact: "命中扩展 /签到（0 Token 秒回）",
          extensionName: "group-checkin",
        },
      ],
      undefined,
      onOpenExtensionDrawer,
    );
    const stepHtml = renderToStaticMarkup(h("div", null, stepItems[0]?.detail as never));
    expect(stepHtml).toContain("查看扩展 →");
    const jumpExtBtn = mocks.renderedButtons.find((b) => b.label === "查看扩展 →");
    expect(jumpExtBtn).toBeDefined();
    jumpExtBtn!.onClick?.();
    expect(onOpenExtensionDrawer).toHaveBeenCalledWith("group-checkin");

    const explainExtHtml = renderToStaticMarkup(
      h(WorldExplainPanel as never, {
        overview: {
          ...overview,
          extensions: [sampleExtension],
          recentActivity: [
            {
              id: "act-ext-1",
              kind: "extension",
              status: "ok",
              platform: "telegram",
              scopeKey,
              chatLabel: "核心研发群",
              summary: "扩展 group-checkin 响应 /签到（0 Token 秒回）",
              at: "2026-12-22T02:35:00Z",
            },
          ],
        },
        onOpenExtensionDrawer,
      }),
    );
    expect(explainExtHtml).toContain("扩展/指令 (1)");
    expect(explainExtHtml).toContain("查看扩展 →");
  });

  it("C10: upgrades ExtensionWorkbenchDrawer with multi-file package switcher, declarative Config tab, and Data & Files preview tab", async () => {
    const overview = makeSampleOverview();
    const scopeKey = overview.scopes[0]!.scopeKey;
    const dirExtension = {
      name: "daily-digest-pkg",
      title: "每日群聊日报包",
      description: "支持多文件、参数配置与产物报告生成的目录扩展包",
      filePath: "/tmp/world-extensions/daily-digest-pkg/index.mjs",
      packageKind: "directory" as const,
      packageDir: "/tmp/world-extensions/daily-digest-pkg",
      scopeKey,
      enabled: true,
      mode: "standard" as const,
      status: "active" as const,
      consecutiveFailures: 0,
      activeRevision: 3,
      manifest: {
        name: "daily-digest-pkg",
        title: "每日群聊日报包",
        version: "2.0.0",
        description: "支持多文件、参数配置与产物报告生成的目录扩展包",
        entry: "index.mjs",
        packageKind: "directory" as const,
        hooks: ["onCommand" as const, "onSchedule" as const],
        commands: [{ name: "日报", description: "生成今日群聊摘要", permission: "anyone" as const }],
        configSchema: [
          { key: "enabledDigest", label: "启用每日摘要", type: "boolean" as const, default: true, description: "定时发送群聊摘要" },
          { key: "maxItems", label: "最大条数", type: "number" as const, default: 10, min: 1, max: 50 },
          { key: "style", label: "输出风格", type: "select" as const, default: "concise", options: ["concise", "detailed"] },
          { key: "prefix", label: "标题前缀", type: "string" as const, default: "[日报]" },
          { key: "keywords", label: "重点关注词", type: "string_list" as const, default: ["发布", "告警"] },
        ],
      },
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T03:00:00Z",
    };

    // 1. Verify all 7 new API wrappers are exported from src/web/api.ts and hit exact REST routes
    const api = await importWeb<Record<string, (...args: unknown[]) => Promise<unknown>>>("../src/web/api.ts");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("# 今日群聊摘要\n一切正常。", { status: 200, headers: { "content-type": "text/markdown" } }),
    );
    try {
      await api.listWorldExtensionPackageFiles!("daily-digest-pkg");
      await api.fetchWorldExtensionPackageFile!("daily-digest-pkg", "lib/helper.mjs");
      await api.saveWorldExtensionPackageFile!("daily-digest-pkg", {
        relPath: "lib/helper.mjs",
        content: "export const v = 2;",
        note: "更新辅助模块",
      });
      await api.fetchWorldExtensionConfig!("daily-digest-pkg", "*");
      await api.patchWorldExtensionConfig!("daily-digest-pkg", {
        scopeKey,
        config: { enabledDigest: true, maxItems: 20, style: "detailed", prefix: "[核心日报]" },
      });
      await api.listWorldExtensionDataFiles!("daily-digest-pkg", "reports/");
      const previewText = await api.fetchWorldExtensionDataFileText!("daily-digest-pkg", "reports/daily.md");
      expect(previewText).toContain("今日群聊摘要");
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/world/extensions/daily-digest-pkg/data-files/reports/daily.md",
        expect.objectContaining({ credentials: "same-origin" }),
      );
    } finally {
      fetchSpy.mockRestore();
    }

    const calls = mocks.apiFetchCalls.map((c) => `${String(c.options?.method ?? "GET")} ${c.path}`);
    expect(calls).toContain("GET /api/world/extensions/daily-digest-pkg/files-source");
    expect(calls).toContain("PUT /api/world/extensions/daily-digest-pkg/files-source");
    expect(calls).toContain("GET /api/world/extensions/daily-digest-pkg/config");
    expect(calls).toContain("PATCH /api/world/extensions/daily-digest-pkg/config");
    expect(calls).toContain("GET /api/world/extensions/daily-digest-pkg/data-files");

    // 2. ExtensionWorkbenchDrawer renders all 5 tabs
    const { ExtensionWorkbenchDrawer } = await importWeb<{
      ExtensionWorkbenchDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionWorkbenchDrawer.tsx");
    const onRefresh = vi.fn(async () => undefined);

    const wbFiveTabsHtml = renderToStaticMarkup(
      h(ExtensionWorkbenchDrawer as never, {
        open: true,
        extension: dirExtension,
        overview,
        defaultScopeKey: scopeKey,
        initialTab: "source",
        initialPackageFiles: [
          { relPath: "manifest.json", size: 420, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "index.mjs", size: 1280, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "lib/helper.mjs", size: 640, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
          { relPath: "SKILL.md", size: 512, editable: true, updatedAt: "2026-12-22T03:00:00Z" },
        ],
        initialPackageFile: {
          name: "daily-digest-pkg",
          packageKind: "directory",
          relPath: "index.mjs",
          content: "export async function onCommand() { return { action: 'next' }; }",
          sha256: "abcdef0123456789",
          updatedAt: "2026-12-22T03:00:00Z",
        },
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(wbFiveTabsHtml).toContain("源码编辑");
    expect(wbFiveTabsHtml).toContain("配置");
    expect(wbFiveTabsHtml).toContain("版本对比");
    expect(wbFiveTabsHtml).toContain("模拟试跑");
    expect(wbFiveTabsHtml).toContain("数据与文件");

    // 3. ExtensionSourceTab renders multi-file switcher for directory packages & keeps single-file clean
    expect(wbFiveTabsHtml).toContain('data-testid="extension-package-file-switcher"');
    expect(wbFiveTabsHtml).toContain("manifest.json");
    expect(wbFiveTabsHtml).toContain("index.mjs");
    expect(wbFiveTabsHtml).toContain("lib/helper.mjs");
    expect(wbFiveTabsHtml).toContain("SKILL.md");

    const { ExtensionSourceTab } = await importWeb<{
      ExtensionSourceTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionSourceTab.tsx");
    const singleFileHtml = renderToStaticMarkup(
      h(ExtensionSourceTab as never, {
        extension: { ...dirExtension, packageKind: "single_file", packageDir: undefined },
        initialSource: {
          name: "daily-digest-pkg",
          filePath: "/tmp/world-extensions/daily-digest-pkg.mjs",
          content: "export const x = 1;",
          sha256: "1234567890abcdef",
          activeRevision: 1,
          updatedAt: "2026-12-22T01:00:00Z",
        },
        onSaved: onRefresh,
      }),
    );
    expect(singleFileHtml).not.toContain('data-testid="extension-package-file-switcher"');

    // 4. ExtensionConfigTab renders empty state when schema is empty & renders all field types when populated
    const { ExtensionConfigTab } = await importWeb<{
      ExtensionConfigTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionConfigTab.tsx");
    const emptyConfigHtml = renderToStaticMarkup(
      h(ExtensionConfigTab as never, {
        extension: { ...dirExtension, manifest: { ...dirExtension.manifest, configSchema: [] } },
        scopes: overview.scopes,
        bindings: overview.bindings,
        initialConfig: {
          name: "daily-digest-pkg",
          scopeKey: "*",
          schema: [],
          effective: {},
          persisted: {},
          scopes: [],
        },
      }),
    );
    expect(emptyConfigHtml).toContain("此扩展暂无可配置项");

    mocks.renderedButtons.length = 0;
    const populatedConfigHtml = renderToStaticMarkup(
      h(ExtensionConfigTab as never, {
        extension: dirExtension,
        scopes: overview.scopes,
        bindings: overview.bindings,
        defaultScopeKey: scopeKey,
        initialConfig: {
          name: "daily-digest-pkg",
          scopeKey: "*",
          schema: dirExtension.manifest.configSchema,
          effective: {
            enabledDigest: true,
            maxItems: 15,
            style: "detailed",
            prefix: "[核心日报]",
            keywords: ["发布", "告警"],
          },
          persisted: { maxItems: 15 },
          scopes: [{ scopeKey: "*", config: { maxItems: 15 }, updatedAt: "2026-12-22T03:00:00Z" }],
        },
        onSaved: onRefresh,
      }),
    );
    expect(populatedConfigHtml).toContain("全局默认 (*)");
    expect(populatedConfigHtml).toContain("核心研发群");
    expect(populatedConfigHtml).toContain("启用每日摘要");
    expect(populatedConfigHtml).toContain('role="switch"');
    expect(populatedConfigHtml).toContain("最大条数");
    expect(populatedConfigHtml).toContain('type="number"');
    expect(populatedConfigHtml).toContain("输出风格");
    expect(populatedConfigHtml).toContain("concise");
    expect(populatedConfigHtml).toContain("detailed");
    expect(populatedConfigHtml).toContain("标题前缀");
    expect(populatedConfigHtml).toContain("[核心日报]");
    expect(populatedConfigHtml).toContain("重点关注词");
    expect(populatedConfigHtml).toContain("保存配置");

    const saveConfigBtn = mocks.renderedButtons.find((b) => b.label === "保存配置");
    expect(saveConfigBtn).toBeDefined();
    saveConfigBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/world/extensions/daily-digest-pkg/config",
        expect.objectContaining({
          method: "PATCH",
          body: expect.objectContaining({
            scopeKey: "*",
            config: expect.objectContaining({
              enabledDigest: true,
              maxItems: 15,
              style: "detailed",
              prefix: "[核心日报]",
              keywords: ["发布", "告警"],
            }),
          }),
        }),
      );
    });

    // 5. ExtensionKvTab renders both ctx.kv and 产物文件 (ctx.files) with inline preview + new-tab link
    const { ExtensionKvTab } = await importWeb<{
      ExtensionKvTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionKvTab.tsx");
    const kvAndFilesHtml = renderToStaticMarkup(
      h(ExtensionKvTab as never, {
        extensionName: "daily-digest-pkg",
        initialEntries: [
          { extName: "daily-digest-pkg", scopeKey, key: "cursor:last", value: { msgId: "m42" }, updatedAt: "2026-12-22T03:00:00Z" },
        ],
        initialDataFiles: [
          {
            relPath: "reports/daily.md",
            size: 2048,
            mimeType: "text/markdown",
            url: "/api/world/extensions/daily-digest-pkg/data-files/reports/daily.md",
            updatedAt: "2026-12-22T03:30:00Z",
          },
          {
            relPath: "charts/trend.svg",
            size: 4096,
            mimeType: "image/svg+xml",
            url: "/api/world/extensions/daily-digest-pkg/data-files/charts/trend.svg",
            updatedAt: "2026-12-22T03:31:00Z",
          },
          {
            relPath: "dashboard.html",
            size: 8192,
            mimeType: "text/html",
            url: "/api/world/extensions/daily-digest-pkg/data-files/dashboard.html",
            updatedAt: "2026-12-22T03:32:00Z",
          },
        ],
        initialFilePreview: {
          relPath: "reports/daily.md",
          content: "# 今日群聊日报\n- 完成 C10 升级",
        },
      }),
    );
    expect(kvAndFilesHtml).toContain("隔离 KV 存储");
    expect(kvAndFilesHtml).toContain("cursor:last");
    expect(kvAndFilesHtml).toContain("产物文件");
    expect(kvAndFilesHtml).toContain("reports/daily.md");
    expect(kvAndFilesHtml).toContain("charts/trend.svg");
    expect(kvAndFilesHtml).toContain("dashboard.html");
    expect(kvAndFilesHtml).toContain("预览");
    expect(kvAndFilesHtml).toContain("新窗口打开");
    expect(kvAndFilesHtml).toContain('target="_blank"');
    expect(kvAndFilesHtml).toContain('rel="noopener noreferrer"');
    expect(kvAndFilesHtml).toContain("完成 C10 升级");

    // 6. ExtensionsSection shows package indicator badge for directory packages
    const { ExtensionsSection } = await importWeb<{
      ExtensionsSection: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionsSection.tsx");
    const sectionHtml = renderToStaticMarkup(
      h(ExtensionsSection as never, {
        extensions: [dirExtension],
        commands: [],
        bindings: overview.bindings,
        scopes: overview.scopes,
        defaultScopeKey: scopeKey,
        overview,
        busy: false,
        onRefresh,
      }),
    );
    expect(sectionHtml).toContain("扩展包");
    expect(sectionHtml).toContain('data-ui="dropdown"');
    const { ExtensionRowActions } = await importWeb<{
      ExtensionRowActions: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionRowActions.tsx");
    const dirRowMenuHtml = renderToStaticMarkup(
      h(ExtensionRowActions as never, {
        extension: dirExtension,
        disabled: false,
        defaultMenuOpen: true,
        onOpenWorkbench: vi.fn(),
        onReload: vi.fn(),
        onToggleEnabled: vi.fn(),
        onRequestDelete: vi.fn(),
      }),
    );
    expect(dirRowMenuHtml).toContain("配置");
    expect(dirRowMenuHtml).toContain("重载");
    expect(dirRowMenuHtml).toContain("停用");
    expect(dirRowMenuHtml).toContain("删除");
  });

  it("C16: supports curated pack APIs & drawer, mockSessionText/interaction/steps dry-run, runtime logs section, and Simple View preset refinement", async () => {
    const overview = makeSampleOverview();
    const scopeKey = overview.scopes[0]!.scopeKey;

    // 1. New API wrappers: fetchWorldExtensionPacks, installWorldExtensionPack, fetchWorldExtensionLogs, dryRunWorldExtension (mockSessionText/buttonId/steps)
    const api = await importWeb<Record<string, (...args: unknown[]) => Promise<unknown>>>("../src/web/api.ts");
    const packsRes = (await api.fetchWorldExtensionPacks!()) as { packs: Array<{ id: string }> };
    expect(packsRes.packs.map((p) => p.id)).toContain("group-digest-pro");

    const installRes = (await api.installWorldExtensionPack!("group-digest-pro", {
      scopeKey,
      overwrite: false,
    })) as { ok: boolean; extension: { name: string } };
    expect(installRes.ok).toBe(true);
    expect(installRes.extension.name).toBe("group-digest-pro");

    const logsRes = (await api.fetchWorldExtensionLogs!("group-digest-pro", 30)) as {
      logs: Array<{ id: string }>;
    };
    expect(logsRes.logs).toHaveLength(2);

    const dryRes = (await api.dryRunWorldExtension!("group-digest-pro", {
      kind: "interaction",
      subType: "button",
      buttonId: "confirm_digest",
      mockSessionText: '{"summary":"今日结论"}',
      steps: [{ kind: "message", text: "/梳理" }],
    })) as { ok: boolean; hook: string; steps?: Array<{ index: number }> };
    expect(dryRes.ok).toBe(true);
    expect(dryRes.hook).toBe("onEvent");
    expect(dryRes.steps).toHaveLength(2);

    const calls = mocks.apiFetchCalls.map((c) => `${String(c.options?.method ?? "GET")} ${c.path}`);
    expect(calls).toContain("GET /api/world/extensions/packs");
    expect(calls).toContain("POST /api/world/extensions/packs/group-digest-pro/install");
    expect(calls).toContain("GET /api/world/extensions/group-digest-pro/logs");
    expect(calls).toContain("POST /api/world/extensions/group-digest-pro/dry-run");
    const dryCall = mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/group-digest-pro/dry-run");
    expect(dryCall?.options?.body).toMatchObject({
      buttonId: "confirm_digest",
      mockSessionText: '{"summary":"今日结论"}',
    });

    // 2. Simple View preset gently guides Penguin AI to inspect curated packs first without adding any card wall
    const intentsMod = await importWeb<{
      buildScopeIntents: (scope: WorldScopeNode) => Array<{
        id: string;
        title: string;
        example: string;
        prompt: string;
      }>;
    }>("../src/web/components/WorldSimpleIntents.ts");
    const extIntent = intentsMod.buildScopeIntents(overview.scopes[0]!).find((i) => i.id === "im-extension-play");
    expect(extIntent?.prompt).toContain("群聊梳理");
    expect(extIntent?.prompt).toContain("多源链接捕手");
    expect(extIntent?.prompt).toContain("AI 读空气");
    expect(extIntent?.prompt).toContain("每日签到");
    expect(extIntent?.prompt).toContain("3 秒");

    // 3. ExtensionCreateDrawer: top curated packs RuledSection + one-click install
    const { ExtensionCreateDrawer } = await importWeb<{
      ExtensionCreateDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionCreateDrawer.tsx");
    mocks.renderedButtons.length = 0;
    const onCreated = vi.fn();
    const onRefresh = vi.fn(async () => undefined);
    const createPacksHtml = renderToStaticMarkup(
      h(ExtensionCreateDrawer as never, {
        open: true,
        bindings: overview.bindings,
        scopes: overview.scopes,
        defaultScopeKey: scopeKey,
        initialPacks: [
          {
            id: "group-digest-pro",
            name: "group-digest-pro",
            title: "群聊梳理 Pro",
            description: "一键总结群聊重点、决策与待办。",
            packageKind: "directory",
            category: "productivity",
            tags: ["摘要"],
            commands: ["梳理", "日报"],
            hooks: ["onCommand", "onSchedule"],
            highlights: [],
            installed: false,
          },
          {
            id: "group-checkin",
            name: "group-checkin",
            title: "每日签到",
            description: "免 @ 秒回签到领积分。",
            packageKind: "single_file",
            category: "engagement",
            tags: ["签到"],
            commands: ["签到"],
            hooks: ["onCommand"],
            highlights: [],
            installed: true,
            enabled: true,
          },
        ],
        onCreated,
        onRefresh,
        onClose: vi.fn(),
      }),
    );
    expect(createPacksHtml).toContain("精选扩展包（3 秒一键启用）");
    expect(createPacksHtml).toContain("群聊梳理 Pro");
    expect(createPacksHtml).toContain("/梳理 · /日报");
    expect(createPacksHtml).toContain("一键启用");
    expect(createPacksHtml).toContain("已启用");
    expect(createPacksHtml).toContain("模板快速创建");
    expect(createPacksHtml).toContain("自定义插件");

    const enablePackBtn = mocks.renderedButtons.find((b) => b.label === "一键启用");
    expect(enablePackBtn).toBeDefined();
    enablePackBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ name: "group-digest-pro" }));
    });

    // 4. ExtensionDryRunTab: interaction/buttonId + mockSessionText + multi-step result summary
    const { ExtensionDryRunTab } = await importWeb<{
      ExtensionDryRunTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionDryRunTab.tsx");
    const sampleExt = {
      name: "group-digest-pro",
      title: "群聊梳理 Pro",
      description: "群聊摘要",
      filePath: "/tmp/world-extensions/group-digest-pro/index.mjs",
      scopeKey,
      enabled: true,
      mode: "standard" as const,
      status: "active" as const,
      consecutiveFailures: 0,
      activeRevision: 1,
      manifest: {
        name: "group-digest-pro",
        title: "群聊梳理 Pro",
        version: "1.0.0",
        description: "群聊摘要",
        hooks: ["onCommand" as const, "onEvent" as const],
        commands: [{ name: "梳理", description: "梳理群聊", permission: "anyone" as const }],
      },
      createdAt: "2026-12-22T05:00:00Z",
      updatedAt: "2026-12-22T05:00:00Z",
    };
    mocks.renderedButtons.length = 0;
    const dryRunHtml = renderToStaticMarkup(
      h(ExtensionDryRunTab as never, {
        extension: sampleExt,
        defaultScopeKey: scopeKey,
        initialTriggerMode: "interaction",
        initialMockSessionText: '{"summary":"今日结论"}',
        initialResult: {
          ok: true,
          extName: "group-digest-pro",
          hook: "onEvent",
          decision: { action: "reply", text: "已确认生成日报" },
          durationMs: 11,
          logs: ["[digest] mock session hit"],
          repliedText: "已确认生成日报",
          steps: [
            {
              index: 0,
              hook: "onEvent",
              decision: { action: "next" },
              durationMs: 3,
              logs: ["[step1] button parsed"],
            },
            {
              index: 1,
              hook: "onCommand",
              decision: { action: "reply", text: "已确认生成日报" },
              durationMs: 8,
              logs: ["[step2] rendered"],
              repliedText: "已确认生成日报",
            },
          ],
          sideEffects: false,
        },
      }),
    );
    expect(dryRunHtml).toContain("按钮点击");
    expect(dryRunHtml).toContain("按钮 ID (buttonId)");
    expect(dryRunHtml).toContain("模拟隔离 Agent 返回（mockSessionText）");
    expect(dryRunHtml).toContain("分步执行结果 (2)");
    expect(dryRunHtml).toContain("步骤 1 · 事件监听");
    expect(dryRunHtml).toContain("步骤 2 · 斜杠指令");

    const runDryBtn = mocks.renderedButtons.find((b) => b.label === "运行试跑");
    expect(runDryBtn).toBeDefined();
    mocks.apiFetchCalls.length = 0;
    runDryBtn!.onClick?.();
    await vi.waitFor(() => {
      const hit = mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/group-digest-pro/dry-run");
      expect(hit?.options?.body).toMatchObject({
        kind: "interaction",
        subType: "button",
        buttonId: "action_1",
        mockSessionText: '{"summary":"今日结论"}',
      });
    });

    // 5. ExtensionLogsSection mounted inside ExtensionKvTab renders status, hook, duration, ctx.log & error + refresh
    const { ExtensionKvTab } = await importWeb<{
      ExtensionKvTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionKvTab.tsx");
    mocks.renderedButtons.length = 0;
    const kvWithLogsHtml = renderToStaticMarkup(
      h(ExtensionKvTab as never, {
        extensionName: "group-digest-pro",
        initialEntries: [],
        initialDataFiles: [],
        initialLogs: [
          {
            id: "log-1",
            extName: "group-digest-pro",
            hook: "onCommand",
            scopeKey,
            action: "reply",
            durationMs: 12,
            ok: true,
            timestamp: "2026-12-22T05:10:00Z",
            logs: ["[digest] loaded 18 messages", "[digest] rendered report.html"],
            detail: "响应 /梳理 指令",
          },
          {
            id: "log-2",
            extName: "group-digest-pro",
            hook: "onSchedule",
            scopeKey: "*",
            action: "error",
            durationMs: 45,
            ok: false,
            timestamp: "2026-12-22T05:15:00Z",
            error: "TypeError: Cannot read properties of undefined",
          },
        ],
      }),
    );
    expect(kvWithLogsHtml).toContain("运行日志");
    expect(kvWithLogsHtml).toContain("最近 2 条");
    expect(kvWithLogsHtml).toContain("斜杠指令 · 秒回");
    expect(kvWithLogsHtml).toContain("12ms");
    expect(kvWithLogsHtml).toContain("[digest] loaded 18 messages");
    expect(kvWithLogsHtml).toContain("定时任务 · 执行异常");
    expect(kvWithLogsHtml).toContain("45ms");
    expect(kvWithLogsHtml).toContain("TypeError: Cannot read properties of undefined");

    // Verify ExtensionLogsSection stays strictly <= 180 lines
    const logsLines = fs
      .readFileSync(path.join(WEB_ROOT, "components/extensions/ExtensionLogsSection.tsx"), "utf8")
      .split(/\r?\n/).length;
    expect(logsLines).toBeLessThanOrEqual(180);
  });

  it("C21: upgrades Workbench with per-scope policy toggle, real-scope multi-step dry-run, and persistent logs + AI stats", async () => {
    const overview = makeSampleOverview();
    const boundScope = overview.scopes[0]!;
    const discoveredScope: WorldScopeNode = {
      ...boundScope,
      scopeKey: "feishu/bot_fs/group/oc_test_99",
      botId: "bot_fs",
      platform: "feishu",
      platformLabel: "飞书",
      chatKind: "group",
      chatLabel: "飞书测试群",
      topicLabel: undefined,
      discovered: true,
      boundSessionIds: [],
      bindingNames: [],
    };
    const allScopes: WorldScopeNode[] = [discoveredScope, boundScope];

    // 1. API client wrappers: patchWorldExtension(scopePolicy), fetchWorldExtensionLogs(limit=50, stats), dryRunWorldExtension(mockAttachment/scopeKey/steps)
    const api = await importWeb<Record<string, (...args: unknown[]) => Promise<unknown>>>("../src/web/api.ts");
    mocks.apiFetchCalls.length = 0;

    await api.patchWorldExtension!("group-checkin", {
      scopePolicy: { mode: "only", scopes: [boundScope.scopeKey] },
    });
    const logsRes = (await api.fetchWorldExtensionLogs!("group-checkin")) as {
      logs: Array<{ id: string; sessionRuns?: number }>;
      stats?: { totalRuns: number; totalSessionRuns: number; errorRuns: number; avgDurationMs: number };
    };
    expect(logsRes.logs).toHaveLength(2);
    expect(logsRes.stats).toMatchObject({ totalRuns: 18, totalSessionRuns: 6, errorRuns: 2, avgDurationMs: 24 });

    await api.dryRunWorldExtension!("group-checkin", {
      scopeKey: discoveredScope.scopeKey,
      platform: "feishu",
      chatKind: "group",
      mockAttachment: { fileName: "notes.txt", mimeType: "text/plain", content: "hello" },
      steps: [{ kind: "message", text: "/梳理 72" }],
    });

    const patchCall = mocks.apiFetchCalls.find(
      (c) => c.path === "/api/world/extensions/group-checkin" && c.options?.method === "PATCH",
    );
    expect(patchCall?.options?.body).toEqual({
      scopePolicy: { mode: "only", scopes: [boundScope.scopeKey] },
    });
    const logsCall = mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/group-checkin/logs");
    expect(logsCall?.options?.query).toEqual({ limit: 50 });
    const dryCall = mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/group-checkin/dry-run");
    expect(dryCall?.options?.body).toMatchObject({
      scopeKey: discoveredScope.scopeKey,
      mockAttachment: { fileName: "notes.txt", mimeType: "text/plain", content: "hello" },
      steps: [{ kind: "message", text: "/梳理 72" }],
    });

    // 2. ExtensionScopePolicySection inside ExtensionConfigTab (even without configSchema) + PATCH scopePolicy
    const noSchemaExt = {
      name: "group-checkin",
      title: "每日签到",
      description: "群签到",
      filePath: "/tmp/world-extensions/group-checkin.mjs",
      scopeKey: "*",
      scopePolicy: { mode: "only" as const, scopes: [boundScope.scopeKey] },
      enabled: true,
      mode: "standard" as const,
      status: "active" as const,
      consecutiveFailures: 0,
      activeRevision: 1,
      manifest: {
        name: "group-checkin",
        title: "每日签到",
        version: "1.0.0",
        description: "群签到",
        hooks: ["onCommand" as const],
        commands: [{ name: "签到", description: "每日签到", permission: "anyone" as const }],
      },
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T02:00:00Z",
    };

    const { ExtensionConfigTab } = await importWeb<{
      ExtensionConfigTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionConfigTab.tsx");
    const onRefresh = vi.fn(async () => undefined);
    mocks.renderedButtons.length = 0;
    const noSchemaConfigHtml = renderToStaticMarkup(
      h(ExtensionConfigTab as never, {
        extension: noSchemaExt,
        scopes: allScopes,
        bindings: overview.bindings,
        initialConfig: {
          name: "group-checkin",
          scopeKey: "*",
          schema: [],
          effective: {},
          persisted: {},
          scopes: [],
        },
        onRefresh,
      }),
    );
    expect(noSchemaConfigHtml).toContain("生效群聊范围");
    expect(noSchemaConfigHtml).toContain("全部群聊");
    expect(noSchemaConfigHtml).toContain("仅指定群");
    expect(noSchemaConfigHtml).toContain("排除指定群");
    expect(noSchemaConfigHtml).toContain("已选 1 个");
    expect(noSchemaConfigHtml).toContain("核心研发群");
    expect(noSchemaConfigHtml).toContain("飞书测试群");
    expect(noSchemaConfigHtml).toContain('data-platform-icon="feishu"');
    expect(noSchemaConfigHtml).toContain("保存范围");
    expect(noSchemaConfigHtml).toContain("此扩展暂无可配置项");

    const savePolicyBtn = mocks.renderedButtons.find((b) => b.label === "保存范围");
    expect(savePolicyBtn).toBeDefined();
    mocks.apiFetchCalls.length = 0;
    savePolicyBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/world/extensions/group-checkin",
        expect.objectContaining({
          method: "PATCH",
          body: { scopePolicy: { mode: "only", scopes: [boundScope.scopeKey] } },
        }),
      );
      expect(onRefresh).toHaveBeenCalled();
    });

    // ExtensionRowActions allows opening 配置 tab even when configSchema is empty
    const { ExtensionRowActions } = await importWeb<{
      ExtensionRowActions: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionRowActions.tsx");
    const rowMenuHtml = renderToStaticMarkup(
      h(ExtensionRowActions as never, {
        extension: noSchemaExt,
        disabled: false,
        defaultMenuOpen: true,
        onOpenWorkbench: vi.fn(),
        onReload: vi.fn(),
        onToggleEnabled: vi.fn(),
        onRequestDelete: vi.fn(),
      }),
    );
    expect(rowMenuHtml).toContain("配置");

    // 3. ExtensionDryRunTab: real scopeKey selector (bound first, then discovered, + 默认模拟空间) + multi-step sequence builder
    const { ExtensionDryRunTab } = await importWeb<{
      ExtensionDryRunTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionDryRunTab.tsx");
    mocks.renderedButtons.length = 0;
    const dryRunRealScopeHtml = renderToStaticMarkup(
      h(ExtensionDryRunTab as never, {
        extension: noSchemaExt,
        scopes: allScopes,
        defaultScopeKey: discoveredScope.scopeKey,
        initialSteps: [
          { id: "s1", kind: "message", text: "/梳理 72", buttonId: "", mockSessionText: '{"summary":"ok"}' },
          { id: "s2", kind: "interaction", text: "", buttonId: "confirm_digest", mockSessionText: "" },
        ],
      }),
    );
    expect(dryRunRealScopeHtml).toContain("核心研发群");
    expect(dryRunRealScopeHtml).toContain("飞书测试群 (已发现)");
    expect(dryRunRealScopeHtml).toContain("默认模拟空间");
    expect(dryRunRealScopeHtml.indexOf("核心研发群")).toBeLessThan(
      dryRunRealScopeHtml.indexOf("飞书测试群 (已发现)"),
    );
    expect(dryRunRealScopeHtml).toContain("多步连续试跑（共享临时状态）");
    expect(dryRunRealScopeHtml).toContain("已编排 2 步");
    expect(dryRunRealScopeHtml).toContain("步骤 1");
    expect(dryRunRealScopeHtml).toContain("步骤 2");

    const runMultiBtn = mocks.renderedButtons.find((b) => b.label === "运行试跑");
    expect(runMultiBtn).toBeDefined();
    mocks.apiFetchCalls.length = 0;
    runMultiBtn!.onClick?.();
    await vi.waitFor(() => {
      const hit = mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/group-checkin/dry-run");
      expect(hit?.options?.body).toMatchObject({
        scopeKey: discoveredScope.scopeKey,
        platform: "feishu",
        chatKind: "group",
        steps: [
          expect.objectContaining({
            scopeKey: discoveredScope.scopeKey,
            platform: "feishu",
            chatKind: "group",
            kind: "message",
            text: "/梳理 72",
            mockSessionText: '{"summary":"ok"}',
          }),
          expect.objectContaining({
            scopeKey: discoveredScope.scopeKey,
            platform: "feishu",
            chatKind: "group",
            kind: "interaction",
            subType: "button",
            buttonId: "confirm_digest",
          }),
        ],
      });
    });

    // 4. ExtensionLogsSection: persistent logs + AI stats bar + per-row AI ×N tag
    const { ExtensionLogsSection } = await importWeb<{
      ExtensionLogsSection: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionLogsSection.tsx");
    mocks.renderedButtons.length = 0;
    const logsStatsHtml = renderToStaticMarkup(
      h(ExtensionLogsSection as never, {
        extensionName: "group-digest-pro",
        initialLogs: [
          {
            id: "l1",
            extName: "group-digest-pro",
            hook: "onCommand",
            scopeKey: boundScope.scopeKey,
            action: "reply",
            durationMs: 18,
            sessionRuns: 2,
            ok: true,
            timestamp: "2026-12-22T06:00:00Z",
            detail: "响应 /梳理 72",
          },
        ],
        initialStats: {
          totalRuns: 18,
          totalSessionRuns: 6,
          errorRuns: 2,
          avgDurationMs: 24,
        },
      }),
    );
    expect(logsStatsHtml).toContain("总触发 18 · 隔离 AI 6 次 · 平均 24ms");
    expect(logsStatsHtml).toContain("失败 2");
    expect(logsStatsHtml).toContain('data-tone="danger"');
    expect(logsStatsHtml).toContain("AI ×2");

    const logsNoErrHtml = renderToStaticMarkup(
      h(ExtensionLogsSection as never, {
        extensionName: "group-digest-pro",
        initialLogs: [],
        initialStats: { totalRuns: 5, totalSessionRuns: 1, errorRuns: 0, avgDurationMs: 11 },
      }),
    );
    expect(logsNoErrHtml).toContain("总触发 5 · 隔离 AI 1 次 · 平均 11ms");
    expect(logsNoErrHtml).not.toContain("失败 0");

    // 5. Hard size & Tailwind hygiene verification across EVERY file in src/web/**
    const allWebFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) allWebFiles.push(full);
      }
    };
    walk(WEB_ROOT);
    const arbitraryMaxWRe = /max-w-\[\d+px\]/;
    for (const file of allWebFiles) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/).length;
      const rel = path.relative(WEB_ROOT, file);
      expect(lines, `${rel} (${lines} lines) must be <= 450`).toBeLessThanOrEqual(450);
      expect(arbitraryMaxWRe.test(content), `${rel} must not contain arbitrary max-w-[...px]`).toBe(false);
    }
    const policyLines = fs
      .readFileSync(path.join(WEB_ROOT, "components/extensions/ExtensionScopePolicySection.tsx"), "utf8")
      .split(/\r?\n/).length;
    expect(policyLines).toBeLessThanOrEqual(200);
    const stepsEditorLines = fs
      .readFileSync(path.join(WEB_ROOT, "components/extensions/DryRunStepsEditor.tsx"), "utf8")
      .split(/\r?\n/).length;
    expect(stepsEditorLines).toBeLessThanOrEqual(150);
  });

  it("C26: supports privacy-stripped export menu, community import API, security inspection card, and web hygiene", async () => {
    const overview = makeSampleOverview();
    const scopeKey = overview.scopes[0]!.scopeKey;

    // 1. Export URL & community import API client wrappers
    const api = await importWeb<Record<string, (...args: unknown[]) => unknown>>("../src/web/api.ts");
    expect(api.getWorldExtensionExportUrl!("group-checkin")).toBe(
      "/api/world/extensions/group-checkin/export?format=json",
    );
    expect(api.getWorldExtensionExportUrl!("group-checkin", "zip")).toBe(
      "/api/world/extensions/group-checkin/export?format=zip",
    );

    mocks.apiFetchCalls.length = 0;
    const inspectRes = (await api.inspectWorldExtensionImport!({
      url: "https://github.com/org/repo/tree/main/community-poll",
    })) as { ok: boolean; inspection: { name: string; blocked: boolean } };
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.inspection.name).toBe("community-poll");
    expect(inspectRes.inspection.blocked).toBe(false);
    expect(
      mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/import/inspect")?.options,
    ).toMatchObject({
      method: "POST",
      body: { url: "https://github.com/org/repo/tree/main/community-poll" },
    });

    const confirmRes = (await api.confirmWorldExtensionImport!({
      jsonText: '{"format":"world-ext-bundle@1"}',
      initialScopes: [scopeKey],
      overwrite: true,
    })) as { ok: boolean; extension: { name: string; mode: string } };
    expect(confirmRes.ok).toBe(true);
    expect(confirmRes.extension.mode).toBe("restricted");
    expect(
      mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/import/confirm")?.options,
    ).toMatchObject({
      method: "POST",
      body: {
        jsonText: '{"format":"world-ext-bundle@1"}',
        initialScopes: [scopeKey],
        overwrite: true,
      },
    });

    // 2. ExtensionRowActions overflow menu includes both privacy-stripped export formats
    const { ExtensionRowActions } = await importWeb<{
      ExtensionRowActions: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionRowActions.tsx");
    const sampleExt = {
      name: "group-checkin",
      title: "每日签到",
      description: "群签到",
      filePath: "/tmp/world-extensions/group-checkin.mjs",
      scopeKey: "*",
      enabled: true,
      mode: "standard" as const,
      status: "active" as const,
      consecutiveFailures: 0,
      activeRevision: 1,
      manifest: {
        name: "group-checkin",
        title: "每日签到",
        version: "1.0.0",
        description: "群签到",
        hooks: ["onCommand" as const],
        commands: [{ name: "签到", description: "每日签到", permission: "anyone" as const }],
      },
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T02:00:00Z",
    };
    const onExport = vi.fn();
    mocks.renderedButtons.length = 0;
    const rowMenuHtml = renderToStaticMarkup(
      h(ExtensionRowActions as never, {
        extension: sampleExt,
        disabled: false,
        defaultMenuOpen: true,
        onOpenWorkbench: vi.fn(),
        onReload: vi.fn(),
        onToggleEnabled: vi.fn(),
        onExport,
        onRequestDelete: vi.fn(),
      }),
    );
    expect(rowMenuHtml).toContain("导出分享包 (.wext.json)");
    expect(rowMenuHtml).toContain("导出压缩包 (.zip)");
    mocks.renderedButtons.find((b) => b.label === "导出分享包 (.wext.json)")?.onClick?.();
    mocks.renderedButtons.find((b) => b.label === "导出压缩包 (.zip)")?.onClick?.();
    expect(onExport).toHaveBeenCalledWith("group-checkin", "json");
    expect(onExport).toHaveBeenCalledWith("group-checkin", "zip");

    // 3. ExtensionCreateDrawer mounts 「导入社区包」
    const { ExtensionCreateDrawer } = await importWeb<{
      ExtensionCreateDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionCreateDrawer.tsx");
    const drawerHtml = renderToStaticMarkup(
      h(ExtensionCreateDrawer as never, {
        open: true,
        bindings: overview.bindings,
        scopes: overview.scopes,
        defaultScopeKey: scopeKey,
        initialPacks: [],
        onCreated: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        onClose: vi.fn(),
      }),
    );
    expect(drawerHtml).toContain("导入社区包");

    // 4. ExtensionImportSection: clean vs warning+conflict vs blocked security inspection cards
    const { ExtensionImportSection } = await importWeb<{
      ExtensionImportSection: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionImportSection.tsx");

    const baseBundle = {
      format: "world-ext-bundle@1" as const,
      exportedAt: "2026-12-22T09:00:00Z",
      name: "community-poll",
      packageKind: "directory" as const,
      manifest: {
        name: "community-poll",
        title: "群内投票助手",
        version: "1.2.0",
        description: "社区分享的轻量群聊投票插件",
        hooks: ["onCommand" as const],
        commands: [{ name: "投票", description: "发起投票", permission: "anyone" as const }],
      },
      files: { "manifest.json": '{"name":"community-poll"}', "index.mjs": "export async function onCommand() {}" },
      sha256: "aabbccddeeff00112233",
    };

    const cleanInspection = {
      ok: true,
      blocked: false,
      name: "community-poll",
      title: "群内投票助手",
      version: "1.2.0",
      description: "社区分享的轻量群聊投票插件",
      packageKind: "directory" as const,
      sha256: "aabbccddeeff00112233",
      hooks: ["onCommand" as const],
      commands: ["投票"],
      schedules: [],
      conflictingExtension: false,
      conflictingCommands: [],
      capabilities: {
        usesFetch: true,
        usesAction: true,
        usesSessionRun: true,
        usesFs: true,
        usesNetworkModules: false,
        usesProcessModules: false,
      },
      findings: [],
      files: [
        { relPath: "manifest.json", size: 220, content: '{"name":"community-poll"}' },
        { relPath: "index.mjs", size: 480, content: "export async function onCommand() { return { action: 'reply', text: 'ok' }; }" },
      ],
      bundle: baseBundle,
    };

    const onImported = vi.fn();
    mocks.renderedButtons.length = 0;
    const cleanHtml = renderToStaticMarkup(
      h(ExtensionImportSection as never, {
        scopes: overview.scopes,
        initialInspection: cleanInspection,
        onImported,
        onRefresh: vi.fn(async () => undefined),
      }),
    );
    expect(cleanHtml).toContain("安全体检单");
    expect(cleanHtml).toContain("体检通过（未发现高危代码）");
    expect(cleanHtml).toContain("外网请求");
    expect(cleanHtml).toContain("平台动作");
    expect(cleanHtml).toContain("隔离 AI");
    expect(cleanHtml).toContain("文件读取");
    expect(cleanHtml).toContain("查看源码（2 个文件）");
    expect(cleanHtml).toContain("默认不在任何群自动生效，可勾选 1 个测试群试跑");
    expect(cleanHtml).not.toContain("覆盖同名扩展");

    const cleanImportBtn = mocks.renderedButtons.find((b) => b.label === "安全导入（受限模式）");
    expect(cleanImportBtn).toBeDefined();
    expect(cleanImportBtn?.disabled).toBe(false);
    mocks.apiFetchCalls.length = 0;
    cleanImportBtn!.onClick?.();
    await vi.waitFor(() => {
      expect(
        mocks.apiFetchCalls.find((c) => c.path === "/api/world/extensions/import/confirm")?.options?.body,
      ).toMatchObject({ initialScopes: [], bundle: baseBundle });
      expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ name: "community-poll" }));
    });

    // Warning + conflicting extension requires overwrite checkbox
    mocks.renderedButtons.length = 0;
    const warnConflictHtml = renderToStaticMarkup(
      h(ExtensionImportSection as never, {
        scopes: overview.scopes,
        initialInspection: {
          ...cleanInspection,
          conflictingExtension: true,
          conflictingCommands: ["签到"],
          findings: [
            { severity: "warn" as const, file: "index.mjs", code: "EXT_FETCH", message: "检测到外部 HTTP 请求调用" },
          ],
        },
        onImported: vi.fn(),
      }),
    );
    expect(warnConflictHtml).toContain("需留意（发现 1 项提醒）");
    expect(warnConflictHtml).toContain("指令冲突：/签到");
    expect(warnConflictHtml).toContain("覆盖同名扩展");
    expect(warnConflictHtml).toContain('data-tone="attention"');
    const conflictImportBtn = mocks.renderedButtons.find((b) => b.label === "安全导入（受限模式）");
    expect(conflictImportBtn?.disabled).toBe(true);

    // Blocked inspection strictly disables import & renders danger finding
    mocks.renderedButtons.length = 0;
    const blockedHtml = renderToStaticMarkup(
      h(ExtensionImportSection as never, {
        scopes: overview.scopes,
        initialInspection: {
          ...cleanInspection,
          ok: false,
          blocked: true,
          capabilities: {
            usesFetch: false,
            usesAction: false,
            usesSessionRun: false,
            usesFs: false,
            usesNetworkModules: false,
            usesProcessModules: true,
          },
          findings: [
            {
              severity: "block" as const,
              file: "index.mjs",
              code: "NODE_CHILD_PROCESS",
              message: "禁止导入：引用了系统进程模块 child_process",
            },
          ],
        },
        onImported: vi.fn(),
      }),
    );
    expect(blockedHtml).toContain("已拦截（含高危代码，禁止导入）");
    expect(blockedHtml).toContain("禁止导入：引用了系统进程模块 child_process");
    expect(blockedHtml).toContain('data-tone="danger"');
    const blockedImportBtn = mocks.renderedButtons.find((b) => b.label === "安全导入（受限模式）");
    expect(blockedImportBtn).toBeDefined();
    expect(blockedImportBtn?.disabled).toBe(true);

    // 5. Strict src/web/** hygiene: <= 450L, ExtensionImportSection <= 260L, 0 border-l-2/4, 0 max-w-[Npx]
    const webFiles: string[] = [];
    const walkWeb = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkWeb(full);
        else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) webFiles.push(full);
      }
    };
    walkWeb(WEB_ROOT);
    const bannedBorderRe = /border-l-[24]\b/;
    const bannedMaxWRe = /max-w-\[\d+px\]/;
    for (const file of webFiles) {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/).length;
      const rel = path.relative(WEB_ROOT, file);
      expect(lines, `${rel} (${lines} lines) must be <= 450`).toBeLessThanOrEqual(450);
      expect(bannedBorderRe.test(text), `${rel} must not contain border-l-2/border-l-4`).toBe(false);
      expect(bannedMaxWRe.test(text), `${rel} must not contain arbitrary max-w-[Npx]`).toBe(false);
    }
    const importSectionLines = fs
      .readFileSync(path.join(WEB_ROOT, "components/extensions/ExtensionImportSection.tsx"), "utf8")
      .split(/\r?\n/).length;
    expect(importSectionLines).toBeLessThanOrEqual(260);
  });

  it("renders C30 upgrade diff preview collapsed by default and expands file list with DiffViewer", async () => {
    const overview = makeSampleOverview();
    const { ImportInspectionCard } = await importWeb<{
      ImportInspectionCard: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionImportInspectionCard.tsx");
    const { ExtensionImportDiffPreview } = await importWeb<{
      ExtensionImportDiffPreview: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionImportDiffPreview.tsx");

    const upgradeDiff = [
      {
        path: "index.mjs",
        status: "modified" as const,
        oldText: 'export default { onCommand(_c, ctx) { return ctx.reply("v1"); } };\n',
        newText: 'export default { onCommand(_c, ctx) { return ctx.reply("v2-upgraded"); } };\n',
      },
      {
        path: "lib/new.mjs",
        status: "added" as const,
        oldText: "",
        newText: 'export const ADDED_HELPER = "ok";\n',
      },
      {
        path: "templates/old.txt",
        status: "removed" as const,
        oldText: "legacy template line\n",
        newText: "",
      },
    ];

    const baseInspection = {
      ok: true,
      blocked: false,
      name: "community-poll",
      title: "群内投票助手",
      version: "2.0.0",
      description: "升级版本测试",
      packageKind: "directory" as const,
      sha256: "aabbccddeeff00112233",
      hooks: ["onCommand" as const],
      commands: ["投票"],
      schedules: [],
      conflictingExtension: true,
      conflictingCommands: [],
      capabilities: {
        usesFetch: false,
        usesAction: false,
        usesSessionRun: false,
        usesFs: false,
        usesNetworkModules: false,
        usesProcessModules: false,
      },
      findings: [],
      files: [{ relPath: "index.mjs", size: 64, content: upgradeDiff[0]!.newText }],
      bundle: {
        format: "world-ext-bundle@1" as const,
        exportedAt: "2026-12-22T09:00:00Z",
        name: "community-poll",
        packageKind: "directory" as const,
        manifest: {
          name: "community-poll",
          title: "群内投票助手",
          version: "2.0.0",
          description: "升级版本测试",
          hooks: ["onCommand" as const],
        },
        files: { "index.mjs": upgradeDiff[0]!.newText },
        sha256: "aabbccddeeff00112233",
      },
      upgradeDiff,
    };

    const cardBaseProps = {
      scopes: overview.scopes,
      selectedScopes: [],
      overwrite: false,
      disabled: false,
      importing: false,
      onToggleScope: vi.fn(),
      onToggleOverwrite: vi.fn(),
      onClear: vi.fn(),
      onConfirm: vi.fn(),
    };

    // 1. Default collapsed state shows trigger + file count without mounting DiffViewer yet
    mocks.renderedButtons.length = 0;
    const collapsedHtml = renderToStaticMarkup(
      h(ImportInspectionCard as never, { ...cardBaseProps, inspection: baseInspection }),
    );
    expect(collapsedHtml).toContain("查看与当前版本的改动");
    expect(collapsedHtml).toContain('data-ui="count">3<');
    expect(collapsedHtml).toContain("个文件");
    expect(collapsedHtml).not.toContain('data-ui="diff-viewer"');

    // 2. Clicking the disclosure trigger toggles expansion and renders file pills + DiffViewer
    let isOpen = false;
    let selectedPath = "index.mjs";
    mocks.renderedButtons.length = 0;
    renderToStaticMarkup(
      h(ExtensionImportDiffPreview as never, {
        upgradeDiff,
        open: isOpen,
        onOpenChange: (next: boolean) => {
          isOpen = next;
        },
        selectedPath,
        onSelectPath: (nextPath: string) => {
          selectedPath = nextPath;
        },
      }),
    );
    const toggleBtn = mocks.renderedButtons.find((b) => b.label === "查看与当前版本的改动");
    expect(toggleBtn).toBeDefined();
    toggleBtn!.onClick?.();
    expect(isOpen).toBe(true);

    mocks.renderedButtons.length = 0;
    const expandedCardHtml = renderToStaticMarkup(
      h(ImportInspectionCard as never, {
        ...cardBaseProps,
        inspection: baseInspection,
        defaultDiffOpen: true,
      }),
    );
    expect(expandedCardHtml).toContain('data-ui="diff-viewer"');
    expect(expandedCardHtml).toContain("index.mjs");
    expect(expandedCardHtml).toContain("lib/new.mjs");
    expect(expandedCardHtml).toContain("templates/old.txt");
    expect(expandedCardHtml).toContain("修改");
    expect(expandedCardHtml).toContain("新增");
    expect(expandedCardHtml).toContain("删除");
    expect(expandedCardHtml).toContain("v1");
    expect(expandedCardHtml).toContain("v2-upgraded");

    // 3. Clicking another file chip switches the active DiffViewer content
    mocks.renderedButtons.length = 0;
    renderToStaticMarkup(
      h(ExtensionImportDiffPreview as never, {
        upgradeDiff,
        open: true,
        selectedPath,
        onSelectPath: (nextPath: string) => {
          selectedPath = nextPath;
        },
      }),
    );
    mocks.renderedButtons.find((b) => b.label === "lib/new.mjs")?.onClick?.();
    expect(selectedPath).toBe("lib/new.mjs");
    const addedDiffHtml = renderToStaticMarkup(
      h(ExtensionImportDiffPreview as never, {
        upgradeDiff,
        open: true,
        selectedPath,
      }),
    );
    expect(addedDiffHtml).toContain("ADDED_HELPER");

    // 4. Identical re-import renders quiet message without DiffViewer
    const identicalHtml = renderToStaticMarkup(
      h(ImportInspectionCard as never, {
        ...cardBaseProps,
        inspection: { ...baseInspection, upgradeDiff: [] },
      }),
    );
    expect(identicalHtml).toContain("源码与本机已安装版本完全一致");
    expect(identicalHtml).not.toContain('data-ui="diff-viewer"');
  });

  it("renders trustedAutoApprove switch in WorldSettingsPage and WorldInboxDrawer", async () => {
    const { WorldSettingsPage } = await importWeb<{
      WorldSettingsPage: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldSettingsPage.tsx");
    const { WorldInboxDrawer } = await importWeb<{
      WorldInboxDrawer: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/WorldInboxDrawer.tsx");

    const settingsHtml = renderToStaticMarkup(
      h(WorldSettingsPage as never, {
        initialSettings: {
          defaultMemberToolPolicy: "chat_only",
          maxConcurrentWorkers: 3,
          defaultOfflineCatchUp: "skip_to_now",
          catchUpGraceMs: 60_000,
          trustedAutoApprove: true,
          webhookCallbackTemplate: "/api/world/webhooks/github/<accountName>",
          githubAccounts: [],
        },
        initialWatermarks: [],
      }),
    );
    expect(settingsHtml).toContain("可信管理员自动过审批");
    expect(settingsHtml).toContain("已开启可信管理员自动过审批");

    const overview = makeSampleOverview();
    const inboxHtml = renderToStaticMarkup(
      h(WorldInboxDrawer as never, {
        open: true,
        overview,
        busy: false,
        resolvingApprovalId: null,
        approvalConflict: null,
        lastApprovedResult: null,
        stoppingTurnKey: null,
        onClose: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        onResolveApproval: vi.fn(async () => undefined),
        onClearApprovalConflict: vi.fn(),
        onDismissApprovedResult: vi.fn(),
        onClaimFirstOwner: vi.fn(async () => undefined),
        onStopTurn: vi.fn(async () => undefined),
        onOpenSession: vi.fn(),
      }),
    );
    expect(inboxHtml).toContain("可信管理员自动过审批");
    expect(inboxHtml).toContain("待处理中心");
  });

  it("R44: renders multi-file ExtensionRevisionsTab diff switcher, changelog summary, semver tags, and wide toggle", async () => {
    const {
      computeExtensionRevisionFileDiffs,
      detectExtensionDiffLanguage,
      formatExtensionRevisionDescription,
      formatExtensionRevisionOption,
    } = await importWeb<{
      computeExtensionRevisionFileDiffs: (
        a: Record<string, unknown> | undefined,
        b: Record<string, unknown>,
        isSingle?: boolean,
      ) => Array<{ relPath: string; status: string; addedLines: number; removedLines: number }>;
      detectExtensionDiffLanguage: (relPath: string) => string;
      formatExtensionRevisionDescription: (rev: Record<string, unknown>) => string;
      formatExtensionRevisionOption: (rev: Record<string, unknown>) => string;
    }>("../src/web/components/extensions/extension-helpers.ts");

    const { ExtensionRevisionsTab } = await importWeb<{
      ExtensionRevisionsTab: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/extensions/ExtensionRevisionsTab.tsx");

    const rev1 = {
      id: 1,
      extName: "group-digest",
      revision: 1,
      version: "1.0.0",
      sourceCode: "// index v1\n",
      files: {
        "index.mjs": "// index v1\n",
        "manifest.json": '{"version":"1.0.0"}\n',
        "templates/digest.html": "<div>old</div>\n",
      },
      contentSha256: "aaaa1111bbbb2222",
      source: "local",
      status: "history",
      createdAt: "2026-12-23T10:00:00Z",
    };
    const rev2 = {
      id: 2,
      extName: "group-digest",
      revision: 2,
      version: "2.0.0",
      sourceCode: "// index v1\n",
      files: {
        "index.mjs": "// index v1\n",
        "manifest.json": '{"version":"2.0.0"}\n',
        "templates/digest.html": "<div>new</div>\n<p>sub</p>\n",
        "templates/print.css": "body { margin: 0; }\n",
      },
      changedFiles: ["manifest.json", "templates/digest.html", "templates/print.css"],
      contentSha256: "cccc3333dddd4444",
      note: "视觉全面升级为 Editorial 杂志风格",
      source: "ai",
      status: "active",
      createdAt: "2026-12-23T12:00:00Z",
    };

    const diffs = computeExtensionRevisionFileDiffs(rev1, rev2);
    expect(diffs.map((d) => [d.relPath, d.status])).toEqual([
      ["manifest.json", "modified"],
      ["templates/digest.html", "modified"],
      ["templates/print.css", "added"],
      ["index.mjs", "unchanged"],
    ]);
    expect(detectExtensionDiffLanguage("templates/digest.html")).toBe("html");
    expect(detectExtensionDiffLanguage("manifest.json")).toBe("json");
    expect(detectExtensionDiffLanguage("SKILL.md")).toBe("markdown");
    expect(formatExtensionRevisionOption(rev2)).toBe("rev #2 · v2.0.0 · 当前");
    expect(formatExtensionRevisionDescription(rev2)).toContain("视觉全面升级为 Editorial 杂志风格");
    expect(formatExtensionRevisionDescription(rev2)).toContain("变更 3 文件");

    const html = renderToStaticMarkup(
      h(ExtensionRevisionsTab as never, {
        extensionName: "group-digest",
        revisions: [rev2, rev1],
        loading: false,
        errorText: null,
        isWide: false,
        onToggleWide: vi.fn(),
        onReload: vi.fn(async () => undefined),
        onRestored: vi.fn(async () => undefined),
      }),
    );
    expect(html).toContain('data-testid="extension-revision-file-switcher"');
    expect(html).toContain("templates/digest.html");
    expect(html).toContain("视觉全面升级为 Editorial 杂志风格");
    expect(html).toContain("rev #2 · v2.0.0 · 当前");
    expect(html).toContain("宽屏对比");
    expect(html).toContain("快照历史与变更日志");
  });

  it("R46: keeps World master-detail views in single-column drill-down for normal sidebars and only splits above half-screen threshold", async () => {
    const {
      WORLD_SPLIT_MAX_THRESHOLD_PX,
      WORLD_SPLIT_MIN_WIDTH_PX,
      resolveSplitPaneThresholdPx,
      shouldUseNarrowMasterDetail,
    } = await importWeb<{
      WORLD_SPLIT_MIN_WIDTH_PX: number;
      WORLD_SPLIT_MAX_THRESHOLD_PX: number;
      resolveSplitPaneThresholdPx: (viewportWidth?: number) => number;
      shouldUseNarrowMasterDetail: (containerWidth: number, viewportWidth?: number) => boolean;
    }>("../src/web/hooks/use-container-narrow.ts");

    expect(WORLD_SPLIT_MIN_WIDTH_PX).toBe(820);
    expect(WORLD_SPLIT_MAX_THRESHOLD_PX).toBe(960);

    // 1440px laptop: threshold is 820px -> normal sidebar (360-760px) stays single-column drill-down
    expect(resolveSplitPaneThresholdPx(1440)).toBe(820);
    expect(shouldUseNarrowMasterDetail(420, 1440)).toBe(true);
    expect(shouldUseNarrowMasterDetail(700, 1440)).toBe(true);
    expect(shouldUseNarrowMasterDetail(819, 1440)).toBe(true);
    // Maximized panel (~1120px) switches cleanly to side-by-side SplitPane
    expect(shouldUseNarrowMasterDetail(820, 1440)).toBe(false);
    expect(shouldUseNarrowMasterDetail(1120, 1440)).toBe(false);

    // 1920px desktop: threshold scales to 960px (half-screen cap)
    expect(resolveSplitPaneThresholdPx(1920)).toBe(960);
    expect(shouldUseNarrowMasterDetail(780, 1920)).toBe(true);
    expect(shouldUseNarrowMasterDetail(959, 1920)).toBe(true);
    expect(shouldUseNarrowMasterDetail(960, 1920)).toBe(false);

    // Unmeasured/zero width stays narrow-first
    expect(shouldUseNarrowMasterDetail(0, 1440)).toBe(true);
  });
});
