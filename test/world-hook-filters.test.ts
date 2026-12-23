/**
 * Tests for the Symmetric Inbound & Outbound Hook Filter Engine (`src/world/hook-filters.ts`).
 *
 * Covers:
 * 1. Real external Node script: 30% probability group trigger (mention always dispatch,
 *    non-mention probabilistic drop/dispatch — deterministic env test + genuine Math.random smoke)
 * 2. Debounce batching (`defer` -> merged `dispatch`)
 * 3. Real external Node outbound redaction script (`10.0.1.24` -> `[REDACTED_IP]` via `textOverride`)
 * 4. Real external Node outbound draft suppression script (`[INTERNAL_DRAFT]` -> `drop`)
 * 5. Real external Node outbound timeout / crash / invalid JSON -> strict fail-closed `drop`
 *    (never leaks raw text, plus explicit `onError: "send"` opt-in)
 * 6. Zero-secret child process environment (`sanitizeFilterChildEnv` + live child script assertion:
 *    ZERO BOT_TOKEN / API_KEY / SECRET / PEM / PASSWORD / COOKIE / AUTH / CREDENTIAL keys!)
 * 7. Wildcard (`*` / `telegram/*`) + Binding-attached (`bindingName` / `inboundFilter` / `outboundFilter`)
 *    chaining order, `textOverride` & `markdown` propagation, and immediate short-circuiting.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compilePersistedInboundRule,
  compilePersistedOutboundRule,
  createDebounceInboundFilter,
  evaluateInboundFilterChain,
  evaluateOutboundFilterChain,
  executeExternalHookScript,
  matchesFilterScope,
  sanitizeFilterChildEnv,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldOutboundFilterContext,
} from "../src/engine/hook-filters.js";
import {
  captureScriptSnapshotForRule,
  FilterCircuitBreakerTracker,
  FilterSourceError,
  readFilterSource,
  rollbackFilterRevision,
  runNodeSyntaxCheck,
  scaffoldCustomWorldFilter,
  syncFilterRulesFromDir,
  testFilterRule,
  writeFilterSource,
  type FilterCircuitBreakerTripEvent,
} from "../src/engine/filter-revisions.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";

const tempDirs: string[] = [];

function makeTempScript(filename: string, code: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-hook-filter-test-"));
  tempDirs.push(dir);
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, code, "utf8");
  return fullPath;
}

function makeInboundCtx(overrides?: Partial<WorldInboundFilterContext>): WorldInboundFilterContext {
  return {
    platform: "telegram",
    botId: "tg-main",
    scopeKey: "telegram/tg-main/group/-100123456",
    chatKind: "group",
    chatLabel: "研发讨论群",
    eventId: "ev-1",
    senderId: "u-1001",
    senderName: "Alice",
    text: "大家好，今天聊什么？",
    mentioned: false,
    timestampMs: 1_700_000_000_000,
    recentMessages: [],
    ...overrides,
  };
}

function makeOutboundCtx(overrides?: Partial<WorldOutboundFilterContext>): WorldOutboundFilterContext {
  return {
    direction: "outbound",
    source: "inbound_reply",
    bindingName: "tg-eng-group",
    scopeKey: "telegram/tg-main/group/-100123456",
    platform: "telegram",
    sessionId: "sess-1",
    origin: {
      scopeKey: "telegram/tg-main/group/-100123456",
      chatId: "-100123456",
      replyToMessageId: "ev-1",
      senderId: "u-1001",
    },
    text: "部署完成，内网地址为 10.0.1.24。",
    markdown: true,
    ...overrides,
  };
}

function makeRule(overrides: Partial<WorldHookFilterRule> & { name: string }): WorldHookFilterRule {
  const now = new Date().toISOString();
  return {
    scopeKey: "*",
    direction: "inbound",
    kind: "command",
    config: {},
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient lock
    }
  }
});

describe("world/hook-filters symmetric inbound & outbound filter engine", () => {
  it(
    "1. Real external Node script: 30% probability group trigger (mention always dispatch, non-mention deterministic & genuine Math.random smoke)",
    { timeout: 15_000 },
    async () => {
    const scriptPath = makeTempScript(
      "group-prob-30.mjs",
      `
      import fs from "node:fs";
      const raw = fs.readFileSync(0, "utf8");
      const evt = JSON.parse(raw);

      if (evt.mentioned) {
        process.stdout.write(JSON.stringify({ action: "dispatch", reason: "direct_mention" }));
        process.exit(0);
      }

      // Deterministic override via safe non-secret env var for exact threshold testing;
      // otherwise uses genuine Math.random() < 0.30.
      const forcedRoll = process.env.WORLD_TEST_ROLL !== undefined ? Number(process.env.WORLD_TEST_ROLL) : Math.random();
      if (forcedRoll < 0.3) {
        process.stdout.write(JSON.stringify({ action: "dispatch", reason: "prob_30_hit" }));
      } else {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "prob_30_miss" }));
      }
      `,
    );

    const rule = makeRule({
      name: "group-30-pct",
      direction: "inbound",
      scopeKey: "telegram/*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedInboundRule(rule);

    // Mentioned message ALWAYS dispatches regardless of roll
    const prevRoll = process.env.WORLD_TEST_ROLL;
    try {
      process.env.WORLD_TEST_ROLL = "0.99";
      const mentionDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: true, text: "@bot 帮我看下" }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(mentionDecision).toEqual({ action: "dispatch", reason: "direct_mention" });

      // Non-mention with roll = 0.29 (< 0.30) -> dispatch
      process.env.WORLD_TEST_ROLL = "0.29";
      const hitDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: false }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(hitDecision).toEqual({ action: "dispatch", reason: "prob_30_hit" });

      // Non-mention with roll = 0.31 (>= 0.30) -> drop
      process.env.WORLD_TEST_ROLL = "0.31";
      const missDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: false }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(missDecision).toEqual({ action: "drop", reason: "prob_30_miss" });

      // Genuine Math.random() smoke test over 10 runs (2 batches of 5): every decision is valid drop or dispatch
      delete process.env.WORLD_TEST_ROLL;
      const results = [];
      for (let batch = 0; batch < 2; batch += 1) {
        const chunk = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            evaluateInboundFilterChain({
              ctx: makeInboundCtx({ eventId: `rand-${batch}-${i}`, mentioned: false }),
              primary: { name: "tg-eng-group" },
              programmaticFilters: new Map(),
              persistedRules: [compiled],
            }),
          ),
        );
        results.push(...chunk);
      }
      expect(results).toHaveLength(10);
      for (const r of results) {
        expect(["dispatch", "drop"]).toContain(r.action);
        if (r.action === "dispatch") {
          expect(r.reason).toBe("prob_30_hit");
        } else {
          expect(r.reason).toBe("prob_30_miss");
        }
      }
      // At 30% over 10 independent trials, P(all dispatch) = 0.3^10 < 6e-6
      expect(results.some((r) => r.action === "drop")).toBe(true);
    } finally {
      if (prevRoll === undefined) delete process.env.WORLD_TEST_ROLL;
      else process.env.WORLD_TEST_ROLL = prevRoll;
    }
    },
  );

  it("2. Debounce batching: defers rapid bursts then merges deferredMessages into a single dispatch textOverride", async () => {
    const debounce = createDebounceInboundFilter({ windowMs: 120, maxWaitMs: 600 });

    const d1 = await debounce(
      makeInboundCtx({
        eventId: "m1",
        text: "第一句",
      }),
    );
    expect(d1.action).toBe("defer");
    expect(d1.reason).toBe("debounce_wait");

    const d2 = await debounce(
      makeInboundCtx({
        eventId: "m2",
        text: "第二句",
        deferredMessages: [{ eventId: "m1", senderId: "u-1001", text: "第一句", timestampMs: 1 }],
      }),
    );
    expect(d2.action).toBe("defer");

    // Simulate timer wakeup carrying accumulated deferredMessages including the latest eventId ("m2")
    const flushed = await debounce(
      makeInboundCtx({
        eventId: "m2",
        text: "第二句",
        deferredMessages: [
          { eventId: "m1", senderId: "u-1001", text: "第一句", timestampMs: 1 },
          { eventId: "m2", senderId: "u-1001", text: "第二句", timestampMs: 2 },
        ],
      }),
    );
    expect(flushed).toEqual({
      action: "dispatch",
      textOverride: "第一句\n第二句",
      reason: "debounce_flushed",
    });
  });

  it("3. Real external Node outbound redaction script: rewrites internal IPs (`10.0.1.24` -> `[REDACTED_IP]`) via textOverride", async () => {
    const scriptPath = makeTempScript(
      "redact-ip.mjs",
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      const redacted = String(evt.text ?? "").replace(/\\b10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b/g, "[REDACTED_IP]");
      process.stdout.write(JSON.stringify({
        action: "send",
        textOverride: redacted,
        markdown: false,
        reason: "ip_redacted",
      }));
      `,
    );

    const rule = makeRule({
      name: "redact-internal-ip",
      direction: "outbound",
      scopeKey: "*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedOutboundRule(rule);

    const decision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "主节点 10.0.1.24 与备节点 10.0.2.88 已同步完成。" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });

    expect(decision).toEqual({
      action: "send",
      textOverride: "主节点 [REDACTED_IP] 与备节点 [REDACTED_IP] 已同步完成。",
      markdown: false,
      reason: "ip_redacted",
    });
  });

  it("4. Real external Node outbound draft suppression script: drops `[INTERNAL_DRAFT]` messages cleanly", async () => {
    const scriptPath = makeTempScript(
      "suppress-draft.mjs",
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      if (String(evt.text ?? "").includes("[INTERNAL_DRAFT]")) {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "internal_draft_blocked" }));
      } else {
        process.stdout.write(JSON.stringify({ action: "send", reason: "clean_outbound" }));
      }
      `,
    );

    const rule = makeRule({
      name: "draft-guard",
      direction: "outbound",
      scopeKey: "*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedOutboundRule(rule);

    const dropped = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "[INTERNAL_DRAFT] 尚未评审的定价方案 9999 元" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });
    expect(dropped).toEqual({ action: "drop", reason: "internal_draft_blocked" });

    const allowed = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "已确认对外发布的正式公告。" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });
    expect(allowed).toEqual({ action: "send", reason: "clean_outbound" });
  });

  it("5. Outbound strict fail-closed on timeout / crash / invalid JSON (never leaks raw text) + explicit onError=send opt-in", async () => {
    const activities: Array<{ kind: string; status: string; summary: string; detail?: string }> = [];
    const reportActivity = (entry: { kind: string; status: string; summary: string; detail?: string }) => {
      activities.push(entry);
    };

    const hangScript = makeTempScript("hang.mjs", "setTimeout(() => {}, 15000);");
    const crashScript = makeTempScript(
      "crash.mjs",
      'process.stderr.write("boom_crash"); process.exit(2);',
    );
    const badJsonScript = makeTempScript("bad-json.mjs", 'process.stdout.write("not valid json");');

    // 5a. Timeout -> fail-closed drop (clamped to min 500ms)
    const hangRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-timeout",
        direction: "outbound",
        config: { command: process.execPath, args: [hangScript], timeoutMs: 500 },
      }),
      reportActivity,
    );
    const timeoutDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "SUPER_SENSITIVE_RAW_TEXT" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [hangRule],
      reportActivity,
    });
    expect(timeoutDecision.action).toBe("drop");
    expect(timeoutDecision.reason).toContain("outbound_filter_error:out-timeout:timeout");
    expect(JSON.stringify(timeoutDecision)).not.toContain("SUPER_SENSITIVE_RAW_TEXT");

    // 5b. Crash (non-zero exit) -> fail-closed drop
    const crashRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-crash",
        direction: "outbound",
        config: { command: process.execPath, args: [crashScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const crashDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "NEVER_LEAK_ME" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [crashRule],
      reportActivity,
    });
    expect(crashDecision.action).toBe("drop");
    expect(crashDecision.reason).toContain("outbound_filter_error:out-crash:non_zero_exit");

    // 5c. Invalid JSON stdout -> fail-closed drop
    const badJsonRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-bad-json",
        direction: "outbound",
        config: { command: process.execPath, args: [badJsonScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const badJsonDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "NEVER_LEAK_JSON" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [badJsonRule],
      reportActivity,
    });
    expect(badJsonDecision.action).toBe("drop");
    expect(badJsonDecision.reason).toContain("outbound_filter_error:out-bad-json:invalid_json");

    // Verify activities logged warnings without leaking raw outbound text
    expect(activities.length).toBeGreaterThanOrEqual(3);
    for (const act of activities) {
      expect(act.status).toBe("warning");
      expect(act.summary).not.toContain("SUPER_SENSITIVE_RAW_TEXT");
      expect(act.detail ?? "").not.toContain("SUPER_SENSITIVE_RAW_TEXT");
    }

    // 5d. Explicit opt-in `onError: "send"` allows fallback send on crash
    const optInSendRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-crash-opt-in",
        direction: "outbound",
        onError: "send",
        config: { command: process.execPath, args: [crashScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const optInDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "allowed fallback" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [optInSendRule],
      reportActivity,
    });
    expect(optInDecision).toEqual({
      action: "send",
      reason: "outbound_filter_error_fallback:out-crash-opt-in",
    });
  });

  it("6. Zero-secret child environment: strips TOKEN / SECRET / KEY / PASSWORD / COOKIE / AUTH / CREDENTIAL / PEM from child process.env", async () => {
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WORLD_SAFE_FLAG: "hello-safe",
      TELEGRAM_BOT_TOKEN: "123456:AAFakeTelegramBotToken",
      OPENAI_API_KEY: "sk-fake-openai-key",
      FEISHU_APP_SECRET: "fake-feishu-secret",
      GITHUB_PRIVATE_PEM: ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
      SESSION_COOKIE: "sid=secret-cookie",
      DB_PASSWORD: "super-password",
      ADMIN_PASSWD: "super-passwd",
      OAUTH_AUTH_HEADER: "Bearer xyz",
      GOOGLE_CREDENTIAL_JSON: '{"private":true}',
    };

    // Unit check on sanitizeFilterChildEnv directly
    const sanitized = sanitizeFilterChildEnv(poisonedEnv);
    expect(sanitized.WORLD_SAFE_FLAG).toBe("hello-safe");
    for (const forbidden of [
      "TELEGRAM_BOT_TOKEN",
      "OPENAI_API_KEY",
      "FEISHU_APP_SECRET",
      "GITHUB_PRIVATE_PEM",
      "SESSION_COOKIE",
      "DB_PASSWORD",
      "ADMIN_PASSWD",
      "OAUTH_AUTH_HEADER",
      "GOOGLE_CREDENTIAL_JSON",
    ]) {
      expect(sanitized[forbidden]).toBeUndefined();
    }

    // Live spawned child script check: inspect actual process.env inside child process!
    const envAuditScript = makeTempScript(
      "env-audit.mjs",
      `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      const leaked = Object.keys(process.env).filter((k) =>
        /TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i.test(k)
      );
      process.stdout.write(JSON.stringify({
        action: leaked.length === 0 ? "send" : "drop",
        leaked,
        safeFlag: process.env.WORLD_SAFE_FLAG ?? null,
      }));
      `,
    );

    const execRes = await executeExternalHookScript({
      command: process.execPath,
      args: [envAuditScript],
      timeoutMs: 3000,
      payload: { probe: true },
      env: poisonedEnv,
    });
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect(execRes.parsed.leaked).toEqual([]);
      expect(execRes.parsed.safeFlag).toBe("hello-safe");
      expect(execRes.parsed.action).toBe("send");
    }
  });

  it("7. Wildcard (`*` / `telegram/*`) + Binding-attached (`bindingName` / `inboundFilter` / `outboundFilter`) chaining order & short-circuiting", async () => {
    expect(matchesFilterScope("*", "telegram/tg-main/group/-1001")).toBe(true);
    expect(matchesFilterScope("telegram/*", "telegram/tg-main/group/-1001")).toBe(true);
    expect(matchesFilterScope("discord/*", "telegram/tg-main/group/-1001")).toBe(false);
    expect(matchesFilterScope("telegram/tg-main/group/-1001", "telegram/tg-main/group/-1001")).toBe(true);

    const callOrder: string[] = [];

    // 7a. Inbound chain: programmatic -> wildcard -> binding-attached (even if binding rule appears earlier in persisted array!)
    const bindingRule = {
      rule: makeRule({
        name: "binding-inbound-tag",
        direction: "inbound",
        bindingName: "tg-eng-group",
        scopeKey: "*",
      }),
      fn: (ctx: WorldInboundFilterContext) => {
        callOrder.push("inbound:binding");
        return { action: "dispatch" as const, textOverride: `${ctx.text} [B]`, reason: "binding_tagged" };
      },
    };
    const wildcardRule = {
      rule: makeRule({
        name: "wildcard-inbound-tag",
        direction: "inbound",
        scopeKey: "telegram/*",
      }),
      fn: (ctx: WorldInboundFilterContext) => {
        callOrder.push("inbound:wildcard");
        return { action: "dispatch" as const, textOverride: `${ctx.text} [W]` };
      },
    };
    const otherBindingRule = {
      rule: makeRule({
        name: "other-binding-drop",
        direction: "inbound",
        bindingName: "discord-other",
        scopeKey: "*",
      }),
      fn: () => {
        callOrder.push("inbound:other_binding_should_not_run");
        return { action: "drop" as const, reason: "wrong_binding" };
      },
    };

    const inDecision = await evaluateInboundFilterChain({
      ctx: makeInboundCtx({ text: "hello" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map([
        [
          "prog-1",
          (ctx) => {
            callOrder.push("inbound:prog");
            return { action: "dispatch", textOverride: `${ctx.text} [P]` };
          },
        ],
      ]),
      // Deliberately place bindingRule BEFORE wildcardRule in the input array to prove ordering!
      persistedRules: [bindingRule, otherBindingRule, wildcardRule],
    });
    expect(callOrder).toEqual(["inbound:prog", "inbound:wildcard", "inbound:binding"]);
    expect(inDecision).toEqual({
      action: "dispatch",
      textOverride: "hello [P] [W] [B]",
      reason: "binding_tagged",
    });

    // 7b. Inbound short-circuit: wildcard drop prevents binding-attached rule from running
    const shortOrder: string[] = [];
    const inDrop = await evaluateInboundFilterChain({
      ctx: makeInboundCtx({ text: "spam" }),
      primary: { name: "tg-eng-group", inboundFilter: "attached-in" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({ name: "attached-in", direction: "inbound", scopeKey: "unmatched-scope" }),
          fn: () => {
            shortOrder.push("attached_should_not_run");
            return { action: "dispatch" };
          },
        },
        {
          rule: makeRule({ name: "global-spam-drop", direction: "inbound", scopeKey: "*" }),
          fn: () => {
            shortOrder.push("wildcard_drop");
            return { action: "drop", reason: "spam_blocked" };
          },
        },
      ],
    });
    expect(shortOrder).toEqual(["wildcard_drop"]);
    expect(inDrop).toEqual({ action: "drop", reason: "spam_blocked" });

    // 7c. Outbound chain: wildcard redacts IP + sets markdown=false, then binding-attached (`primary.outboundFilter`) appends footer
    const outOrder: string[] = [];
    const outDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "server 10.0.1.24 ready", markdown: true }),
      primary: { name: "tg-eng-group", outboundFilter: "custom-footer" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({
            name: "custom-footer",
            direction: "outbound",
            scopeKey: "custom-only", // matched via primary.outboundFilter!
          }),
          fn: (ctx) => {
            outOrder.push("outbound:binding_attached");
            expect(ctx.markdown).toBe(false);
            return { action: "send", textOverride: `${ctx.text} — [BOT]`, reason: "footer_added" };
          },
        },
        {
          rule: makeRule({
            name: "global-ip-mask",
            direction: "outbound",
            scopeKey: "*",
          }),
          fn: (ctx) => {
            outOrder.push("outbound:wildcard");
            return {
              action: "send",
              textOverride: ctx.text.replace("10.0.1.24", "[REDACTED_IP]"),
              markdown: false,
            };
          },
        },
      ],
    });
    expect(outOrder).toEqual(["outbound:wildcard", "outbound:binding_attached"]);
    expect(outDecision).toEqual({
      action: "send",
      textOverride: "server [REDACTED_IP] ready — [BOT]",
      markdown: false,
      reason: "footer_added",
    });

    // 7d. Outbound short-circuit: wildcard drop stops binding-attached outbound rule immediately
    const outShortOrder: string[] = [];
    const outDropped = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "[INTERNAL_DRAFT]" }),
      primary: { name: "tg-eng-group", outboundFilter: "custom-footer" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({ name: "custom-footer", direction: "outbound", bindingName: "tg-eng-group" }),
          fn: () => {
            outShortOrder.push("binding_should_not_run");
            return { action: "send", textOverride: "override" };
          },
        },
        {
          rule: makeRule({ name: "global-draft-drop", direction: "outbound", scopeKey: "*" }),
          fn: () => {
            outShortOrder.push("wildcard_drop");
            return { action: "drop", reason: "draft_stopped" };
          },
        },
      ],
    });
    expect(outShortOrder).toEqual(["wildcard_drop"]);
    expect(outDropped).toEqual({ action: "drop", reason: "draft_stopped" });
  });

  it("8. Local-first zero-Git filter revision auto-capture & SHA-256 deduplication on manual disk edits", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-rev-db-"));
    tempDirs.push(dbDir);
    const handle = openWorldDb({ dataRoot: dbDir, skipMigration: true });
    try {
      const state = new WorldStateRepo(handle.db);
      const scriptPath = makeTempScript(
        "local-filter.mjs",
        `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "v1" }));`,
      );
      const rule = state.upsertInboundFilter({
        name: "local-rev-rule",
        scopeKey: "*",
        direction: "inbound",
        kind: "command",
        config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
        enabled: true,
      });

      const rev1 = captureScriptSnapshotForRule(state, rule, "initial_upsert");
      expect(rev1?.revision).toBe(1);
      expect(rev1?.status).toBe("active");

      // Repeated capture with unchanged file is deduplicated by SHA-256
      const rev1Dup = captureScriptSnapshotForRule(state, rule, "noop");
      expect(rev1Dup?.revision).toBe(1);
      expect(state.listFilterRevisions("local-rev-rule")).toHaveLength(1);

      // Simulate user editing the .mjs file directly on disk (ZERO Git!)
      fs.writeFileSync(
        scriptPath,
        `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "v2_edited" }));`,
        "utf8",
      );

      // Executing the compiled rule automatically detects the new SHA-256 and records rev #2!
      const compiled = compilePersistedInboundRule(rule, undefined, { worldState: state });
      const dec = await compiled.fn(makeInboundCtx());
      expect(dec).toEqual({ action: "dispatch", reason: "v2_edited" });

      const revisions = state.listFilterRevisions("local-rev-rule");
      expect(revisions).toHaveLength(2);
      expect(revisions[0]!.revision).toBe(2);
      expect(revisions[0]!.status).toBe("active");
      expect(revisions[1]!.revision).toBe(1);
      expect(revisions[1]!.status).toBe("history");
    } finally {
      handle.close();
    }
  });

  it("9. Dry-run sandbox testing (`testFilterRule`) with custom sample AND real MessagingHistory eventId", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-dryrun-db-"));
    tempDirs.push(dbDir);
    const handle = openWorldDb({ dataRoot: dbDir, skipMigration: true });
    try {
      const state = new WorldStateRepo(handle.db);
      const history = new MessagingHistoryRepo(handle.db);
      const scopeKey = "telegram/tg-main/group/-100999";
      history.setPolicy(scopeKey, { retain: true });
      history.append({
        scopeKey,
        eventId: "hist-ev-42",
        platform: "telegram",
        senderId: "u-alice",
        senderLabel: "Alice",
        direction: "inbound",
        body: "紧急报警：磁盘已满",
        createdAtMs: Date.now() - 5_000,
      });

      const scriptPath = makeTempScript(
        "alert-filter.mjs",
        `
        import fs from "node:fs";
        const evt = JSON.parse(fs.readFileSync(0, "utf8"));
        if (String(evt.text ?? "").includes("紧急报警")) {
          process.stdout.write(JSON.stringify({ action: "dispatch", textOverride: "[URGENT] " + evt.text, reason: "urgent_hit" }));
        } else {
          process.stdout.write(JSON.stringify({ action: "drop", reason: "non_urgent" }));
        }
        `,
      );

      state.upsertInboundFilter({
        name: "urgent-only",
        scopeKey: "telegram/*",
        direction: "inbound",
        kind: "command",
        config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
      });

      // Dry-run against real persisted history message by eventId
      const histRes = await testFilterRule({ worldState: state, messagingHistory: history }, "urgent-only", {
        eventId: "hist-ev-42",
      });
      expect(histRes.ok).toBe(true);
      expect(histRes.direction).toBe("inbound");
      expect(histRes.decision).toEqual({
        action: "dispatch",
        textOverride: "[URGENT] 紧急报警：磁盘已满",
        reason: "urgent_hit",
      });
      expect(histRes.durationMs).toBeGreaterThanOrEqual(0);

      // Dry-run with custom sample payload
      const sampleRes = await testFilterRule({ worldState: state, messagingHistory: history }, "urgent-only", {
        sample: { text: "普通闲聊消息", mentioned: false },
      });
      expect(sampleRes.ok).toBe(true);
      expect(sampleRes.decision).toEqual({ action: "drop", reason: "non_urgent" });
    } finally {
      handle.close();
    }
  });

  it("10. Manual `rollbackFilterRevision` & 3-strike consecutive error auto-circuit-breaker rollback with `tripped` status", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-cb-db-"));
    tempDirs.push(dbDir);
    const handle = openWorldDb({ dataRoot: dbDir, skipMigration: true });
    try {
      const state = new WorldStateRepo(handle.db);
      const breaker = new FilterCircuitBreakerTracker();
      const trippedEvents: FilterCircuitBreakerTripEvent[] = [];
      const activities: Array<{ status: string; summary: string }> = [];

      const v1Code = `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "healthy_v1" }));`;
      const brokenV2Code = `process.stderr.write("fatal_bug_in_v2"); process.exit(1);`;
      const scriptPath = makeTempScript("cb-rule.mjs", v1Code);

      const rule = state.upsertInboundFilter({
        name: "cb-rule",
        scopeKey: "*",
        direction: "inbound",
        kind: "command",
        config: { command: process.execPath, args: [scriptPath], timeoutMs: 2000 },
        enabled: true,
      });
      captureScriptSnapshotForRule(state, rule, "v1_healthy");

      const compiled = compilePersistedInboundRule(
        rule,
        (a) => activities.push({ status: a.status, summary: a.summary }),
        {
          worldState: state,
          circuitBreaker: breaker,
          onCircuitBreakerTripped: (e) => {
            trippedEvents.push(e);
          },
        },
      );

      // Healthy rev #1 succeeds
      expect(await compiled.fn(makeInboundCtx())).toEqual({ action: "dispatch", reason: "healthy_v1" });
      expect(breaker.getErrorCount("cb-rule")).toBe(0);

      // User breaks script on disk -> rev #2 auto-captured before execution
      fs.writeFileSync(scriptPath, brokenV2Code, "utf8");

      // Strike 1 & Strike 2: fail-closed drop, NOT tripped yet
      const s1 = await compiled.fn(makeInboundCtx());
      expect(s1.action).toBe("drop");
      expect(breaker.getErrorCount("cb-rule")).toBe(1);
      expect(trippedEvents).toHaveLength(0);

      const s2 = await compiled.fn(makeInboundCtx());
      expect(s2.action).toBe("drop");
      expect(breaker.getErrorCount("cb-rule")).toBe(2);
      expect(trippedEvents).toHaveLength(0);

      // Strike 3: triggers circuit breaker -> rev #2 marked "tripped", rev #1 atomically restored on disk & marked "active"!
      const s3 = await compiled.fn(makeInboundCtx());
      expect(s3.action).toBe("drop");
      expect(breaker.getErrorCount("cb-rule")).toBe(0);
      expect(trippedEvents).toHaveLength(1);
      expect(trippedEvents[0]!.rolledBack).toBe(true);
      expect(trippedEvents[0]!.trippedRevision).toBe(2);
      expect(trippedEvents[0]!.restoredRevision).toBe(1);
      expect(state.getFilterRevision("cb-rule", 2)?.status).toBe("tripped");
      expect(state.getFilterRevision("cb-rule", 1)?.status).toBe("active");
      expect(fs.readFileSync(scriptPath, "utf8")).toBe(v1Code);
      expect(activities.some((a) => a.status === "warning" && a.summary.includes("熔断"))).toBe(true);

      // 4th execution succeeds cleanly with restored rev #1!
      expect(await compiled.fn(makeInboundCtx())).toEqual({ action: "dispatch", reason: "healthy_v1" });

      // Manual rollback test: write v3, capture, then manually rollback to rev #1
      const v3Code = `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "v3_manual" }));`;
      fs.writeFileSync(scriptPath, v3Code, "utf8");
      captureScriptSnapshotForRule(state, rule, "v3");
      expect(state.getActiveFilterRevision("cb-rule")?.revision).toBe(3);

      const rb = rollbackFilterRevision({ worldState: state, circuitBreaker: breaker }, "cb-rule", 1);
      expect(rb.ok).toBe(true);
      expect(rb.restoredRevision).toBe(1);
      expect(fs.readFileSync(scriptPath, "utf8")).toBe(v1Code);
      expect(state.getActiveFilterRevision("cb-rule")?.revision).toBe(1);
    } finally {
      handle.close();
    }
  });

  it("11. `syncFilterRulesFromDir` validates syntax (`node --check`) & dry-run atomically before committing", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-sync-db-"));
    const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-sync-dir-"));
    tempDirs.push(dbDir, scriptsDir);
    const handle = openWorldDb({ dataRoot: dbDir, skipMigration: true });
    try {
      const state = new WorldStateRepo(handle.db);
      const validIn = path.join(scriptsDir, "team-gate.mjs");
      const brokenOut = path.join(scriptsDir, "outbound-redact.mjs");

      fs.writeFileSync(
        validIn,
        `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "ok" }));`,
        "utf8",
      );
      // Intentional syntax error!
      fs.writeFileSync(brokenOut, `export const broken = ((;`, "utf8");

      const failedSync = await syncFilterRulesFromDir(
        { worldState: state, upsertFilter: (i) => state.upsertInboundFilter(i) },
        scriptsDir,
      );
      expect(failedSync.ok).toBe(false);
      expect(failedSync.syncedCount).toBe(0);
      expect(failedSync.errors).toHaveLength(1);
      expect(failedSync.errors[0]!.stage).toBe("syntax");
      expect(failedSync.errors[0]!.file).toBe(brokenOut);
      // Atomic abort: validIn was NOT committed!
      expect(state.listHookFilters()).toHaveLength(0);

      // Fix syntax error -> now sync succeeds and captures revisions for both scripts!
      fs.writeFileSync(
        brokenOut,
        `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "send", reason: "clean" }));`,
        "utf8",
      );
      const okSync = await syncFilterRulesFromDir(
        { worldState: state, upsertFilter: (i) => state.upsertInboundFilter(i) },
        scriptsDir,
      );
      expect(okSync.ok).toBe(true);
      expect(okSync.syncedCount).toBe(2);
      expect(okSync.errors).toEqual([]);
      expect(state.findInboundFilter("team-gate")?.direction).toBe("inbound");
      expect(state.findInboundFilter("outbound-redact")?.direction).toBe("outbound");
      expect(state.listFilterRevisions("team-gate")).toHaveLength(1);
      expect(state.listFilterRevisions("outbound-redact")).toHaveLength(1);
    } finally {
      handle.close();
    }
  });

  it("12. Controlled `readFilterSource` & `writeFilterSource`: valid save creates rev+1, syntax error leaves disk untouched, non-command rejected", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-src-db-"));
    tempDirs.push(dbDir);
    const handle = openWorldDb({ dataRoot: dbDir, skipMigration: true });
    try {
      const state = new WorldStateRepo(handle.db);
      const breaker = new FilterCircuitBreakerTracker();
      const v1Code = `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "v1" }));`;
      const v2Code = `import fs from "node:fs"; fs.readFileSync(0, "utf8"); process.stdout.write(JSON.stringify({ action: "dispatch", reason: "v2_saved" }));`;
      const scriptPath = makeTempScript("editable-rule.mjs", v1Code);

      const cmdRule = state.upsertInboundFilter({
        name: "editable-rule",
        scopeKey: "*",
        direction: "inbound",
        kind: "command",
        config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
        enabled: true,
      });
      captureScriptSnapshotForRule(state, cmdRule, "initial");

      state.upsertInboundFilter({
        name: "debounce-only",
        scopeKey: "*",
        direction: "inbound",
        kind: "debounce",
        config: { windowMs: 3000 },
        enabled: true,
      });

      // Read v1 source
      const src1 = await readFilterSource({ worldState: state }, "editable-rule");
      expect(src1.name).toBe("editable-rule");
      expect(src1.scriptPath).toBe(path.resolve(scriptPath));
      expect(src1.content).toBe(v1Code);
      expect(src1.currentRevision).toBe(1);
      expect(src1.sha256).toMatch(/^[a-f0-9]{64}$/);

      // Simulate 2 prior errors to verify successful write resets consecutiveErrors to 0
      breaker.recordFailure({ worldState: state, rule: cmdRule, errorCode: "boom", detail: "err1" });
      breaker.recordFailure({ worldState: state, rule: cmdRule, errorCode: "boom", detail: "err2" });
      expect(breaker.getErrorCount("editable-rule")).toBe(2);

      // Syntax error rejected BEFORE touching disk
      await expect(
        writeFilterSource({ worldState: state, circuitBreaker: breaker }, "editable-rule", "const broken = ((;"),
      ).rejects.toMatchObject({ statusCode: 400, code: "filter_syntax_error" });
      expect(fs.readFileSync(scriptPath, "utf8")).toBe(v1Code);
      expect(state.listFilterRevisions("editable-rule")).toHaveLength(1);

      // Valid save creates rev #2, updates disk, refreshes sha256, resets circuit breaker & sets active
      const saved = await writeFilterSource(
        { worldState: state, circuitBreaker: breaker },
        "editable-rule",
        v2Code,
        "local",
      );
      expect(saved.currentRevision).toBe(2);
      expect(saved.revision.revision).toBe(2);
      expect(saved.revision.status).toBe("active");
      expect(saved.content).toBe(v2Code);
      expect(saved.sha256).not.toBe(src1.sha256);
      expect(fs.readFileSync(scriptPath, "utf8")).toBe(v2Code);
      expect(breaker.getErrorCount("editable-rule")).toBe(0);

      // Non-command (debounce) & missing rules rejected cleanly
      await expect(readFilterSource({ worldState: state }, "debounce-only")).rejects.toBeInstanceOf(FilterSourceError);
      await expect(readFilterSource({ worldState: state }, "debounce-only")).rejects.toMatchObject({
        statusCode: 400,
        code: "filter_not_command",
      });
      await expect(writeFilterSource({ worldState: state }, "debounce-only", v2Code)).rejects.toMatchObject({
        statusCode: 400,
        code: "filter_not_command",
      });
      await expect(readFilterSource({ worldState: state }, "missing-rule")).rejects.toMatchObject({
        statusCode: 404,
        code: "filter_not_found",
      });
    } finally {
      handle.close();
    }
  });

  it("13. `scaffoldCustomWorldFilter` generates syntax-valid inbound/outbound templates, prevents path traversal, and respects overwrite", async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-filter-scaffold-"));
    tempDirs.push(dataRoot);
    const expectedDir = path.join(path.resolve(dataRoot), "world-filters");

    // 1. Inbound template: auto-creates parent dir, passes node --check, and executes cleanly
    const inbound = await scaffoldCustomWorldFilter({
      dataRoot,
      name: "My Custom Inbound",
      direction: "inbound",
    });
    expect(inbound.command).toBe("node");
    expect(inbound.args).toEqual([inbound.scriptPath]);
    expect(path.dirname(inbound.scriptPath)).toBe(expectedDir);
    expect(path.basename(inbound.scriptPath)).toBe("my-custom-inbound.mjs");
    expect(fs.existsSync(inbound.scriptPath)).toBe(true);
    expect(inbound.sourceCode).toContain("isOfflineCatchUp");
    expect(inbound.sourceCode).toContain("mentioned");
    expect((await runNodeSyntaxCheck(inbound.scriptPath)).ok).toBe(true);

    const inExecMention = await executeExternalHookScript({
      command: process.execPath,
      args: inbound.args,
      payload: { text: "@bot 帮我看下", mentioned: true, senderLabel: "Alice", isOfflineCatchUp: false },
    });
    expect(inExecMention.ok).toBe(true);
    if (inExecMention.ok) {
      expect(inExecMention.parsed.action).toBe("dispatch");
    }

    // 2. Outbound template: passes node --check, drops draft markers, passes normal text
    const outbound = await scaffoldCustomWorldFilter({
      dataRoot,
      name: "my-outbound-guard",
      direction: "outbound",
    });
    expect(outbound.command).toBe("node");
    expect(outbound.args).toEqual([outbound.scriptPath]);
    expect((await runNodeSyntaxCheck(outbound.scriptPath)).ok).toBe(true);
    expect(outbound.sourceCode).toContain("textOverride");

    const outDrop = await executeExternalHookScript({
      command: process.execPath,
      args: outbound.args,
      payload: { text: "[INTERNAL_DRAFT] 待审核草稿", source: "inbound_reply", scopeKey: "telegram/b1/group/1" },
    });
    expect(outDrop.ok).toBe(true);
    if (outDrop.ok) {
      expect(outDrop.parsed.action).toBe("drop");
    }

    const outSend = await executeExternalHookScript({
      command: process.execPath,
      args: outbound.args,
      payload: { text: "正式回复内容", source: "inbound_reply", scopeKey: "telegram/b1/group/1" },
    });
    expect(outSend.ok).toBe(true);
    if (outSend.ok) {
      expect(outSend.parsed.action).toBe("send");
    }

    // 3. Path traversal prevention: strict slug stays inside <dataRoot>/world-filters/
    const traversal = await scaffoldCustomWorldFilter({
      dataRoot,
      name: "../../etc/passwd",
      direction: "inbound",
    });
    expect(path.dirname(traversal.scriptPath)).toBe(expectedDir);
    expect(path.relative(expectedDir, traversal.scriptPath)).toBe("etc-passwd.mjs");

    // 4. Overwrite guard: default overwrite=false preserves existing edits; overwrite=true restores template
    const customEdited = `// user custom edit\nprocess.stdout.write(JSON.stringify({ action: "dispatch" }));\n`;
    fs.writeFileSync(inbound.scriptPath, customEdited, "utf8");
    const kept = await scaffoldCustomWorldFilter({
      dataRoot,
      name: "My Custom Inbound",
      direction: "inbound",
      overwrite: false,
    });
    expect(kept.sourceCode).toBe(customEdited);
    expect(fs.readFileSync(inbound.scriptPath, "utf8")).toBe(customEdited);

    const overwritten = await scaffoldCustomWorldFilter({
      dataRoot,
      name: "My Custom Inbound",
      direction: "inbound",
      overwrite: true,
    });
    expect(overwritten.sourceCode).not.toBe(customEdited);
    expect(overwritten.sourceCode).toContain("custom_mentioned_pass");
    expect(fs.readFileSync(inbound.scriptPath, "utf8")).toBe(overwritten.sourceCode);
  });
});
