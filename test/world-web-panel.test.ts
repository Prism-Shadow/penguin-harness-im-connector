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
  navigate: mocks.navigate,
  openPanel: vi.fn(),
  subscribeUserEvents: vi.fn(() => () => undefined),
  toastApiError: vi.fn(),
  registerToolInlineCard: mocks.registerToolInlineCard,
}));

vi.mock("@prismshadow/penguin-ui", () => ({
  ICONS: { paperPlane: "M22 2 11 13M22 2l-7 20-4-9-9-4z" },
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
  EmptyState: ({ title, description, action }: { title: string; description?: string; action?: unknown }) =>
    h("div", { "data-ui": "empty" }, h("div", null, title), description ? h("p", null, description) : null, action as never),
  FieldLabel: ({ children }: { children?: unknown }) => h("label", null, children as never),
  Input: (props: Record<string, unknown>) => h("input", { type: props.type ?? "text", defaultValue: props.value, placeholder: props.placeholder }),
  Modal: ({ open, title, children }: { open?: boolean; title?: string; children?: unknown }) =>
    open ? h("div", { role: "dialog", "aria-label": title }, children as never) : null,
  Notice: ({ children }: { children?: unknown }) => h("div", { "data-ui": "notice" }, children as never),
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
  Skeleton: () => h("div", { "data-ui": "skeleton" }),
  Switch: ({ checked, "aria-label": ariaLabel }: { checked?: boolean; "aria-label"?: string }) =>
    h("input", { type: "checkbox", role: "switch", "aria-label": ariaLabel, defaultChecked: checked }),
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
    }) as {
      WorldWebModule: new () => {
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
    expect(recordedBinds).toContainEqual({ id: "world.panel", field: "panel" });
    expect(recordedBinds).toContainEqual({ id: "world.settings", field: "settingsPage" });

    // Verify @Module metadata contributions
    const meta = mocks.moduleMetas.get(moduleExports.WorldWebModule) as {
      contributes: Record<string, Array<Record<string, unknown>>>;
    };
    expect(meta?.contributes["WebAppModule.serverModules"]).toEqual([
      { id: "world.server", module: "WorldPluginModule" },
    ]);
    expect(meta?.contributes["DockModule.panels"]).toEqual([
      {
        id: "world.panel",
        kind: "world",
        title: "World",
        titleZh: "World 远程控制",
        icon: "paperPlane",
        order: 48,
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
    expect(mainDockPanel.mainPanelDefinition.label()).toBe("World 远程控制");
    expect(mainDockPanel.mainPanelDefinition.order).toBe(48);
    expect(mainDockPanel.mainPanelDefinition.glyph).toContain("M22 2");

    const dockHtml = renderToStaticMarkup(
      h(mainDockPanel.mainPanelDefinition.Body as never, { active: true }),
    );
    expect(mocks.currentDockScope).toHaveBeenCalled();
    expect(dockHtml).toContain("overflow-y-auto");
    expect(dockHtml).toContain("min-h-0");
    expect(dockHtml).toContain("h-full");
    expect(dockHtml).toContain("我的机器人与群");
    expect(dockHtml).toContain("本机审批");

    // Verify setup() registers `world_onboard` inline card & cleans up via ctx.effect()
    const mod = new moduleExports.WorldWebModule();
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
    expect(cardHtml).toContain("http://127.0.0.1:7378/api/world/auth/onetime/tok123");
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

    // Render WorldSetupWizard and CredentialForm with Discord token auto-extracted ID badge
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
    expect(wizardHtml).toContain("第 1 步：选聊天软件或外部系统");
    expect(wizardHtml).toContain("GitHub（代码仓）");
    expect(wizardHtml).toContain("先静默发现再通知我（防社死推荐）");
    expect(wizardHtml).toContain("sticky bottom-0");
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
    expect(credHtml).toContain(`已自动从 Token 提取 ID：${snowflake}`);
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
    expect(html).toContain("双向过滤脚本（被动收 / 发）");
    expect(html).toContain("被动接收脚本（进 AI 前）");
    expect(html).toContain("被动发送脚本（发出前）");
    expect(html).toContain("default-debounce");
    expect(html).toContain("4秒合批");
    expect(html).toContain("mask-internal-ip");
    expect(html).toContain("绑定专属：tg-release-s1");
    expect(html).toContain("异常默认拦截");
    expect(html).toContain("试跑");
    expect(html).toContain("版本/回滚");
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
    expect(dryRunHtml).toContain("试跑脚本：mask-internal-ip");
    expect(dryRunHtml).toContain("允许发出 (send)");
    expect(dryRunHtml).toContain("耗时 11ms");
    expect(dryRunHtml).toContain("已替换内网 IP 为 [REDACTED]");
    expect(dryRunHtml).toContain("命中内网脱敏规则");
    expect(dryRunHtml).toContain("warn: sample trace");

    const runBtn = mocks.renderedButtons.find((b) => b.label === "立即试跑");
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
        ruleName: "mask-internal-ip",
        initialRevisions: [
          {
            id: 3,
            ruleName: "mask-internal-ip",
            revision: 3,
            direction: "outbound",
            contentSha256: "11223344556677889900",
            sourceCode: "",
            status: "active",
            createdAt: "2026-12-21T02:00:00Z",
          },
          {
            id: 2,
            ruleName: "mask-internal-ip",
            revision: 2,
            direction: "outbound",
            contentSha256: "aabbccddeeff00112233",
            sourceCode: "",
            status: "tripped",
            createdAt: "2026-12-21T01:00:00Z",
          },
          {
            id: 1,
            ruleName: "mask-internal-ip",
            revision: 1,
            direction: "outbound",
            contentSha256: "99887766554433221100",
            sourceCode: "",
            status: "history",
            createdAt: "2026-12-20T01:00:00Z",
          },
        ],
        onRestored,
        onClose: vi.fn(),
      }),
    );
    expect(revisionsHtml).toContain("版本历史与回滚：mask-internal-ip");
    expect(revisionsHtml).toContain("v3");
    expect(revisionsHtml).toContain("v2");
    expect(revisionsHtml).toContain("v1");
    expect(revisionsHtml).toContain("当前");
    expect(revisionsHtml).toContain("已熔断");
    expect(revisionsHtml).toContain("历史");
    expect(revisionsHtml).toContain("sha256:aabbccddee");

    const rollbackBtns = mocks.renderedButtons.filter((b) => b.label === "回滚到此版");
    expect(rollbackBtns).toHaveLength(3);
    expect(rollbackBtns[0]!.disabled).toBe(true);
    expect(rollbackBtns[2]!.disabled).toBe(false);

    await rollbackBtns[2]!.onClick?.();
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

    expect(formHtml).toContain("一键使用预设模板");
    expect(formHtml).toContain("30% 概率群内插嘴");
    expect(formHtml).toContain("连发 3 秒防抖合批");
    expect(formHtml).toContain("内网 IP / 密钥自动打码");
    expect(formHtml).toContain("草稿标记静默拦截");

    const presetButtons = mocks.renderedButtons.filter((b) => b.label === "一键创建");
    expect(presetButtons).toHaveLength(4);

    // Clicking the first preset button triggers POST /api/world/filters/from-preset and refreshes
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

  it("renders WorldSettingsPage with global policy, concurrency input, and GitHub webhook callback/rotation", async () => {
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
      }),
    );

    expect(html).toContain("全局群友工具安全档位");
    expect(html).toContain("纯聊天最安全");
    expect(html).toContain("仅只读查询");
    expect(html).toContain("跟随桌面端");
    expect(html).toContain("Worker 后台并发上限");
    expect(html).toContain("当前上限：5");
    expect(html).toContain("笔记本关机离线恢复（防开机消息洪峰）");
    expect(html).toContain("静默跳过旧消息");
    expect(html).toContain("合批摘要 1 轮汇报");
    expect(html).toContain("回放近期小窗");
    expect(html).toContain("离线判定宽限期");
    expect(html).toContain("宽限期 90 秒");
    expect(html).toContain("GitHub Webhook 回调与密钥轮换");
    expect(html).toContain("/api/world/webhooks/github/&lt;accountName&gt;");
    expect(html).toContain("gh-main");
    expect(html).toContain("已配置密钥");
    expect(html).toContain("gh-staging");
    expect(html).toContain("未配置密钥");
    expect(html).toContain("生成/轮换密钥");

    const savePolicyBtn = mocks.renderedButtons.find((b) => b.label === "保存安全档位");
    const saveWorkersBtn = mocks.renderedButtons.find((b) => b.label === "保存并发上限");
    const saveCatchUpBtn = mocks.renderedButtons.find((b) => b.label === "保存离线恢复策略");
    const rotateBtn = mocks.renderedButtons.find((b) => b.label === "生成/轮换密钥");
    expect(savePolicyBtn).toBeDefined();
    expect(saveWorkersBtn).toBeDefined();
    expect(saveCatchUpBtn).toBeDefined();
    expect(rotateBtn).toBeDefined();

    await savePolicyBtn!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/settings", {
      method: "PATCH",
      body: { defaultMemberToolPolicy: "chat_only" },
      server: null,
    });

    await saveWorkersBtn!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/settings", {
      method: "PATCH",
      body: { maxConcurrentWorkers: 5 },
      server: null,
    });

    await saveCatchUpBtn!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/settings", {
      method: "PATCH",
      body: { defaultOfflineCatchUp: "digest_batch", catchUpGraceMs: 90_000 },
      server: null,
    });

    await rotateBtn!.onClick?.();
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/world/settings/webhook-secret/rotate", {
      method: "POST",
      body: { accountName: "gh-main" },
      server: null,
    });
  });

  it("renders split WorldScopeDetailCard sections (quick controls, capability matrix, live probe, trusted controllers) and WorldBindingsView", async () => {
    const overview = makeSampleOverview();
    const scope = overview.scopes[0]!;
    const bot = overview.bots[0]!;

    const { WorldScopeDetailCard } = await importWeb<{
      WorldScopeDetailCard: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/scope-detail/WorldScopeDetailCard.tsx");
    const { WorldBindingsView } = await importWeb<{
      WorldBindingsView: (props: Record<string, unknown>) => unknown;
    }>("../src/web/components/bindings/WorldBindingsView.tsx");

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

    // ScopeQuickControls assertions
    expect(detailHtml).toContain("快捷控制");
    expect(detailHtml).toContain("⏹ 停止当前轮");
    expect(detailHtml).toContain("↗ 接力到其他群");
    expect(detailHtml).toContain("被动接收脚本：sample-30pct");
    expect(detailHtml).toContain("被动发送脚本：mask-internal-ip");

    // ScopeCapabilitySection + live probe assertions
    expect(detailHtml).toContain("这个群现在能做什么 / 不能做什么");
    expect(detailHtml).toContain("回复原消息");
    expect(detailHtml).toContain("主动发群消息");
    expect(detailHtml).toContain("一键检测连接");

    // ScopeControllersSection assertions
    expect(detailHtml).toContain("谁可以指挥机器人（可信主人）");
    expect(detailHtml).toContain("Simon");
    expect(detailHtml).toContain("撤销权限");
    expect(detailHtml).toContain("Alice");
    expect(detailHtml).toContain("设为可信主人");

    // WorldBindingsView + BindingRowCard + AccountRulesSection assertions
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
    expect(bindingsHtml).toContain("群聊与私聊的回复规则");
    expect(bindingsHtml).toContain("核心研发群");
    expect(bindingsHtml).toContain("电脑端对话自动同步进群（播报模式）");
    expect(bindingsHtml).toContain("机器人整号规则（新群自动分配）");
  });

  it("enforces strict plugin import boundaries, zero circular imports, and modular line-count gates across src/web/**", () => {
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

    const graph = new Map<string, string[]>();
    const importRe = /from\s+["']([^"']+)["']/g;

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/).length;
      const rel = path.relative(WEB_ROOT, file).replace(/\\/g, "/");

      for (const bad of forbidden) {
        expect(content, `${rel} must not import ${bad}`).not.toContain(bad);
      }
      expect(lines, `${rel} (${lines} lines) must stay <= 550`).toBeLessThanOrEqual(550);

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
});
