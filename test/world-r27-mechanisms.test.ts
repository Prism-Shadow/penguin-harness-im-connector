/**
 * Unit & Hono route integration tests for R27 mechanisms:
 * - Safe World media upload staging (`saveUploadedWorldMedia`, `pruneExpiredWorldUploads`, `POST /runtime/upload`)
 * - Reconnect activity log collapsing (`collapseReconnectActivities`, `GET /runtime/activity`, `GET /overview`)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono, type Context } from "hono";
import { errorBody, isHttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import {
  WORLD_UPLOAD_DIR_NAME,
  WORLD_UPLOAD_MAX_BYTES,
  WorldMediaUploadError,
  collapseReconnectActivities,
  pruneExpiredWorldUploads,
  saveUploadedWorldMedia,
  type WorldLiveController,
} from "../src/engine/index.js";
import {
  MessagingHistoryRepo,
  WorldStateRepo,
  openWorldDb,
} from "../src/storage/index.js";
import { worldRoutes } from "../src/server/routes/index.js";
import type { WorldActivityEntry, WorldOverviewResponse } from "../src/shared/vocabulary.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function handleError(err: Error, c: Context): Response {
  if (isHttpError(err)) {
    return c.json(errorBody(err.code, err.message, err.details), err.status as 400);
  }
  return c.json(errorBody("internal", err.message || "Internal server error."), 500);
}

function createTestApp(opts: {
  dataRoot: string;
  activities?: WorldActivityEntry[];
}): Hono<AppEnv> {
  const worldDb = openWorldDb(":memory:");
  cleanups.push(() => worldDb.close());

  const worldState = new WorldStateRepo(worldDb.db);
  const messagingHistory = new MessagingHistoryRepo(worldDb.db);

  const mockController = opts.activities
    ? ({
        observeServerOrigin: () => {},
        status: () => ({
          online: true,
          startedAt: "2026-04-01T00:00:00.000Z",
          uptimeMs: 1000,
          worldProtocolMajor: 1,
          worldFeatures: [],
          activeReceivers: [],
          bindingCount: 0,
          accountCount: 0,
          inboundCount: 1,
          outboundCount: 1,
          lastEventAt: "2026-04-01T10:30:00.000Z",
        }),
        getRecentActivity: (filter?: { scopeKey?: string; limit?: number }) => {
          const filtered = filter?.scopeKey
            ? opts.activities!.filter((a) => a.scopeKey === filter.scopeKey)
            : opts.activities!;
          const limit = filter?.limit ?? 50;
          return filtered.slice(0, limit).map((a) => ({ ...a }));
        },
        getDeliveries: () => [],
        getSetupGuides: () => ({}),
        getDiagnosticsByBot: () => ({}),
        listPendingOwnerClaims: () => [],
        listPersistedFilters: () => [],
        listWorkerRuns: () => [],
        listQuestions: () => [],
        hasBotCredentials: () => false,
        getTransportStatus: () => ({
          platform: "discord",
          botId: "bot-1",
          mode: "live",
          state: "reconnecting",
          stateLabel: "自动重连中",
          reconnectAttempts: 38,
        }),
      } as unknown as WorldLiveController)
    : undefined;

  const app = new Hono<AppEnv>();
  app.onError(handleError);
  app.route(
    "/api/world",
    worldRoutes({
      worldState,
      messagingHistory,
      dataRoot: opts.dataRoot,
      ...(mockController ? { controller: mockController } : {}),
    }),
  );
  return app;
}

function buildReconnectFixture(): WorldActivityEntry[] {
  const entries: WorldActivityEntry[] = [];
  // Newest real outbound reply
  entries.push({
    id: "act-outbound",
    kind: "outbound",
    status: "ok",
    platform: "discord",
    scopeKey: "discord/bot-1/group/chan-1",
    summary: "已向研发群发送回复",
    at: "2026-04-01T10:30:00.000Z",
  });
  // 25 consecutive Discord reconnect entries (attempt 38 down to 14, newest-first)
  for (let i = 0; i < 25; i++) {
    const attempt = 38 - i;
    const sec = String(59 - i).padStart(2, "0");
    entries.push({
      id: `act-recon-${attempt}`,
      kind: "transport",
      status: "warning",
      platform: "discord",
      summary: `Discord 机器人（Lolouch · Vi · Britiania）正在自动重连（第 ${attempt} 次）`,
      detail: `Gateway closed with code 1006 (#${attempt})`,
      at: `2026-04-01T10:29:${sec}.000Z`,
    });
  }
  // Connected event & inbound message that MUST NEVER be dropped
  entries.push({
    id: "act-connected",
    kind: "transport",
    status: "ok",
    platform: "discord",
    summary: "Discord 机器人（Lolouch · Vi · Britiania）实时连接已就绪",
    at: "2026-04-01T10:10:00.000Z",
  });
  entries.push({
    id: "act-inbound",
    kind: "inbound",
    status: "info",
    platform: "discord",
    scopeKey: "discord/bot-1/group/chan-1",
    summary: "收到来自 Alice 的消息",
    at: "2026-04-01T10:05:00.000Z",
  });
  entries.push({
    id: "act-error",
    kind: "transport",
    status: "error",
    platform: "discord",
    summary: "Discord 机器人（Lolouch · Vi · Britiania）实时连接异常",
    detail: "Token invalid",
    at: "2026-04-01T10:01:00.000Z",
  });
  return entries;
}

describe("World media upload staging", () => {
  it("saves valid PNG image and PDF document with proper kind, mimeType, and bytes", () => {
    const dataRoot = createTempDir("world-upload-valid-");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imgResult = saveUploadedWorldMedia(dataRoot, {
      fileName: "screenshot 01.png",
      mimeType: "image/png",
      bytes: pngBytes,
    });

    expect(imgResult.kind).toBe("image");
    expect(imgResult.mimeType).toBe("image/png");
    expect(imgResult.fileName).toBe("screenshot_01.png");
    expect(imgResult.sizeBytes).toBe(pngBytes.byteLength);
    expect(imgResult.filePath.startsWith(path.join(dataRoot, WORLD_UPLOAD_DIR_NAME))).toBe(true);
    expect(fs.readFileSync(imgResult.filePath)).toEqual(Buffer.from(pngBytes));

    const pdfBytes = new TextEncoder().encode("%PDF-1.7 sample");
    const pdfResult = saveUploadedWorldMedia(dataRoot, {
      fileName: "季度报告.pdf",
      bytes: pdfBytes,
    });
    expect(pdfResult.kind).toBe("file");
    expect(pdfResult.mimeType).toBe("application/pdf");
    expect(pdfResult.fileName).toBe("季度报告.pdf");
    expect(pdfResult.sizeBytes).toBe(pdfBytes.byteLength);
    expect(fs.existsSync(pdfResult.filePath)).toBe(true);
  });

  it("rejects files larger than 20 MB with 413 WorldMediaUploadError", () => {
    const dataRoot = createTempDir("world-upload-large-");
    const oversized = new Uint8Array(WORLD_UPLOAD_MAX_BYTES + 1);
    let caught: unknown;
    try {
      saveUploadedWorldMedia(dataRoot, {
        fileName: "huge.png",
        mimeType: "image/png",
        bytes: oversized,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorldMediaUploadError);
    expect((caught as WorldMediaUploadError).statusCode).toBe(413);
    expect((caught as WorldMediaUploadError).code).toBe("file_too_large");
  });

  it("rejects disallowed executables (.exe, .ps1, .bat, .sh, .dll) with 400", () => {
    const dataRoot = createTempDir("world-upload-disallowed-");
    const sample = new Uint8Array([1, 2, 3, 4]);
    for (const badName of ["dropper.exe", "setup.ps1", "run.bat", "hack.sh", "hook.dll", "evil.EXE"]) {
      let caught: unknown;
      try {
        saveUploadedWorldMedia(dataRoot, {
          fileName: badName,
          mimeType: "image/png", // MIME spoofing must still be rejected
          bytes: sample,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(WorldMediaUploadError);
      expect((caught as WorldMediaUploadError).statusCode).toBe(400);
      expect((caught as WorldMediaUploadError).code).toBe("disallowed_file_type");
    }
  });

  it("sanitizes path traversal, directory separators, and control chars in fileName", () => {
    const dataRoot = createTempDir("world-upload-sanitize-");
    const uploadDir = path.resolve(dataRoot, WORLD_UPLOAD_DIR_NAME);
    const bytes = new TextEncoder().encode("hello");

    const res1 = saveUploadedWorldMedia(dataRoot, {
      fileName: "../../etc/passwd\u0000.txt",
      bytes,
    });
    expect(res1.fileName).toBe("passwd.txt");
    expect(path.dirname(res1.filePath)).toBe(uploadDir);

    const res2 = saveUploadedWorldMedia(dataRoot, {
      fileName: "..\\..\\Windows\\System32\\report:draft?.pdf",
      bytes,
    });
    expect(res2.fileName).toBe("report_draft_.pdf");
    expect(path.dirname(res2.filePath)).toBe(uploadDir);
  });

  it("auto-prunes staged files older than 24h on upload", () => {
    const dataRoot = createTempDir("world-upload-prune-");
    const uploadDir = path.join(dataRoot, WORLD_UPLOAD_DIR_NAME);
    fs.mkdirSync(uploadDir, { recursive: true });

    const staleFile = path.join(uploadDir, "1000-abcd-stale.txt");
    const freshFile = path.join(uploadDir, "9999-efgh-fresh.txt");
    fs.writeFileSync(staleFile, "old");
    fs.writeFileSync(freshFile, "new");
    const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(staleFile, staleDate, staleDate);

    const uploaded = saveUploadedWorldMedia(dataRoot, {
      fileName: "current.png",
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(uploaded.filePath)).toBe(true);

    // Direct prune call with 0ms maxAge removes remaining aged files when mtime is in the past
    const pastDate = new Date(Date.now() - 10_000);
    fs.utimesSync(freshFile, pastDate, pastDate);
    const removed = pruneExpiredWorldUploads(uploadDir, 5_000);
    expect(removed).toBe(1);
    expect(fs.existsSync(freshFile)).toBe(false);
  });
});

describe("collapseReconnectActivities", () => {
  it("collapses 25 consecutive Discord reconnects while preserving real messages and connected events", () => {
    const raw = buildReconnectFixture();
    const collapsed = collapseReconnectActivities(raw);

    expect(collapsed).toHaveLength(5);
    expect(collapsed[0]?.id).toBe("act-outbound");
    expect(collapsed[1]?.id).toBe("act-recon-38");
    expect(collapsed[1]?.summary).toBe(
      "Discord 机器人（Lolouch · Vi · Britiania）正在自动重连（已重试 38 次）",
    );
    expect(collapsed[1]?.at).toBe("2026-04-01T10:29:59.000Z");
    expect(collapsed[1]?.detail).toBe("Gateway closed with code 1006 (#38)");
    expect(collapsed[2]?.id).toBe("act-connected");
    expect(collapsed[3]?.id).toBe("act-inbound");
    expect(collapsed[4]?.id).toBe("act-error");

    // Idempotent when applied again
    expect(collapseReconnectActivities(collapsed)).toEqual(collapsed);
  });

  it("uses collapsed count when entries omit explicit 第 N 次 and separates distinct bots", () => {
    const entries: WorldActivityEntry[] = [
      {
        id: "d-3",
        kind: "transport",
        status: "warning",
        platform: "discord",
        summary: "Discord 机器人（BotA）正在自动重连",
        detail: "latest discord err",
        at: "2026-04-01T10:05:00.000Z",
      },
      {
        id: "t-2",
        kind: "system" as WorldActivityEntry["kind"],
        status: "warning",
        platform: "telegram",
        summary: "Telegram 机器人（BotB）重连中",
        detail: "latest tg err",
        at: "2026-04-01T10:04:00.000Z",
      },
      {
        id: "skip-1",
        kind: "skipped",
        status: "info",
        platform: "discord",
        summary: "忽略未 @ 的群消息",
        at: "2026-04-01T10:03:30.000Z",
      },
      {
        id: "d-2",
        kind: "transport",
        status: "warning",
        platform: "discord",
        summary: "Discord 机器人（BotA）正在自动重连",
        at: "2026-04-01T10:03:00.000Z",
      },
      {
        id: "t-1",
        kind: "system" as WorldActivityEntry["kind"],
        status: "warning",
        platform: "telegram",
        summary: "Telegram 机器人（BotB）重连中",
        at: "2026-04-01T10:02:00.000Z",
      },
      {
        id: "d-1",
        kind: "transport",
        status: "warning",
        platform: "discord",
        summary: "Discord 机器人（BotA）正在自动重连",
        at: "2026-04-01T10:01:00.000Z",
      },
    ];

    const collapsed = collapseReconnectActivities(entries);
    expect(collapsed).toHaveLength(3);
    expect(collapsed[0]?.summary).toBe("Discord 机器人（BotA）正在自动重连（已重试 3 次）");
    expect(collapsed[0]?.detail).toBe("latest discord err");
    expect(collapsed[1]?.summary).toBe("Telegram 机器人（BotB）正在自动重连（已重试 2 次）");
    expect(collapsed[1]?.detail).toBe("latest tg err");
    expect(collapsed[2]?.id).toBe("skip-1");
  });
});

describe("World HTTP routes: POST /runtime/upload & collapsed activity/overview", () => {
  it("accepts JSON base64 upload and multipart/form-data upload", async () => {
    const dataRoot = createTempDir("world-route-upload-");
    const app = createTestApp({ dataRoot });

    // 1. JSON base64 image upload
    const imgData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const jsonRes = await app.request("/api/world/runtime/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fileName: "../../folder/diagram.png",
        mimeType: "image/png",
        dataBase64: imgData.toString("base64"),
      }),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as {
      ok: boolean;
      upload: { filePath: string; fileName: string; mimeType: string; sizeBytes: number; kind: string };
    };
    expect(jsonBody.ok).toBe(true);
    expect(jsonBody.upload.fileName).toBe("diagram.png");
    expect(jsonBody.upload.kind).toBe("image");
    expect(jsonBody.upload.sizeBytes).toBe(imgData.length);
    expect(fs.readFileSync(jsonBody.upload.filePath)).toEqual(imgData);

    // 2. Multipart/form-data PDF upload
    const pdfBytes = new TextEncoder().encode("%PDF-1.7 multipart test");
    const form = new FormData();
    form.append("file", new File([pdfBytes], "spec.pdf", { type: "application/pdf" }));
    const mpRes = await app.request("/api/world/runtime/upload", {
      method: "POST",
      body: form,
    });
    expect(mpRes.status).toBe(200);
    const mpBody = (await mpRes.json()) as {
      ok: boolean;
      upload: { filePath: string; fileName: string; mimeType: string; sizeBytes: number; kind: string };
    };
    expect(mpBody.ok).toBe(true);
    expect(mpBody.upload.fileName).toBe("spec.pdf");
    expect(mpBody.upload.kind).toBe("file");
    expect(mpBody.upload.mimeType).toBe("application/pdf");
    expect(mpBody.upload.sizeBytes).toBe(pdfBytes.byteLength);
    expect(fs.existsSync(mpBody.upload.filePath)).toBe(true);
  });

  it("rejects .exe/.ps1 with 400 and >20 MB payload with 413 over HTTP", async () => {
    const dataRoot = createTempDir("world-route-upload-err-");
    const app = createTestApp({ dataRoot });

    const exeRes = await app.request("/api/world/runtime/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fileName: "payload.ps1",
        dataBase64: Buffer.from("Write-Host hi").toString("base64"),
      }),
    });
    expect(exeRes.status).toBe(400);

    const form = new FormData();
    form.append("file", new File([new Uint8Array(WORLD_UPLOAD_MAX_BYTES + 8)], "giant.png", { type: "image/png" }));
    const largeRes = await app.request("/api/world/runtime/upload", {
      method: "POST",
      body: form,
    });
    expect(largeRes.status).toBe(413);
  });

  it("returns collapsed reconnect entries from GET /runtime/activity and GET /overview", async () => {
    const dataRoot = createTempDir("world-route-activity-");
    const app = createTestApp({ dataRoot, activities: buildReconnectFixture() });

    const actRes = await app.request("/api/world/runtime/activity?limit=25");
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as { activities: WorldActivityEntry[]; count: number };
    expect(actBody.count).toBe(5);
    expect(actBody.activities[0]?.id).toBe("act-outbound");
    expect(actBody.activities[1]?.summary).toBe(
      "Discord 机器人（Lolouch · Vi · Britiania）正在自动重连（已重试 38 次）",
    );
    expect(actBody.activities[2]?.id).toBe("act-connected");
    expect(actBody.activities[3]?.id).toBe("act-inbound");

    const ovRes = await app.request("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as WorldOverviewResponse;
    expect(ovBody.recentActivity).toHaveLength(5);
    expect(ovBody.recentActivity?.[1]?.summary).toBe(
      "Discord 机器人（Lolouch · Vi · Britiania）正在自动重连（已重试 38 次）",
    );
    expect(ovBody.recentActivity?.[2]?.id).toBe("act-connected");
    expect(ovBody.recentActivity?.[3]?.id).toBe("act-inbound");
  });
});
