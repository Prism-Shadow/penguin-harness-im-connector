/**
 * Round 34 C23 Tests:
 * - Zero-dependency controlled ZIP codec (encode/decode, UTF-8 CJK, Zip-Slip, symlink, zip bomb, >32 files, CRC-32)
 * - Clean privacy-stripped `.wext.json` & `.zip` export/import round-trip (directory & single_file)
 * - Multi-source bundle parser (`.wext.json`, `.zip`, GitHub directory URL, raw remote URL)
 * - Zero-execution static security inspector (hard blocks, `node:fs` warn, reserved `/stop`, clean pass)
 * - Zero-`fs` `ctx.template(relPath)` primitive live inside Worker with strict `templates/` confinement
 * - Safe soft-landing import defaults (`mode: "restricted"`, `scopePolicy: { mode: "only", scopes: [] }`)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  computeBundleSha256,
  computeZipCrc32,
  decodeZipEntries,
  encodeZipEntries,
  exportExtensionBundle,
  exportExtensionBundleZip,
  importExtensionBundle,
  inspectExtensionBundle,
  parseExtensionBundleInput,
  readPackageTemplate,
  WorldControllerError,
  WorldExtensionManager,
} from "../src/engine/index.js";

interface TestEnv {
  dir: string;
  handle: ReturnType<typeof openWorldDb>;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  extMgr: WorldExtensionManager;
  cleanup: () => void;
}

const activeEnvs: TestEnv[] = [];

function createTestEnv(): TestEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-r34-bundle-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);
  const extMgr = new WorldExtensionManager({
    worldState,
    messagingHistory: history,
    dataRoot: dir,
  });
  const env: TestEnv = {
    dir,
    handle,
    worldState,
    history,
    extMgr,
    cleanup() {
      extMgr.dispose();
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  activeEnvs.push(env);
  return env;
}

/** Builds a raw ZIP buffer allowing custom entry names, Unix mode bits, or forged uncompressed size. */
function buildRawZip(
  entries: Array<{
    name: string;
    data: Buffer;
    unixMode?: number;
    overrideUncompSize?: number;
    overrideCrc?: number;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = entry.overrideCrc ?? computeZipCrc32(entry.data);
    const uncompSize = entry.overrideUncompSize ?? entry.data.length;
    const extAttr = (((entry.unixMode ?? 0o100644) << 16) >>> 0);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(extAttr, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compressed.length;
  }

  const cdSize = cdParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

afterEach(() => {
  while (activeEnvs.length > 0) {
    activeEnvs.pop()?.cleanup();
  }
});

describe("C23 Zero-Dep ZIP Codec Security & CJK Fidelity", () => {
  it("round-trips UTF-8 CJK filenames and contents cleanly", () => {
    const zipBuf = encodeZipEntries([
      { path: "group-card/manifest.json", data: JSON.stringify({ name: "group-card", title: "群聊卡片" }) },
      { path: "group-card/templates/日报卡片.html", data: "<h1>今日群聊日报 🎉</h1>" },
    ]);
    const decoded = decodeZipEntries(zipBuf);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.path).toBe("group-card/manifest.json");
    expect(decoded[1]?.path).toBe("group-card/templates/日报卡片.html");
    expect(decoded[1]?.data.toString("utf8")).toBe("<h1>今日群聊日报 🎉</h1>");
  });

  it("rejects Zip-Slip traversal, symlinks, zip bombs, >32 files, and corrupt CRC-32", () => {
    const zipSlip = buildRawZip([{ name: "../evil.mjs", data: Buffer.from("export default {};") }]);
    expect(() => decodeZipEntries(zipSlip)).toThrowError(WorldControllerError);

    const symlinkZip = buildRawZip([
      { name: "pkg/link.mjs", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    expect(() => decodeZipEntries(symlinkZip)).toThrowError(/符号链接/);

    // Zip bomb: 3 MB of zeroes compresses tiny, and we also forge header uncompSize=100 to test inflateRawSync maxOutputLength!
    const bombPayload = Buffer.alloc(3 * 1024 * 1024, 0x41);
    const bombZip = buildRawZip([
      { name: "pkg/index.mjs", data: bombPayload, overrideUncompSize: 100 },
    ]);
    expect(() => decodeZipEntries(bombZip)).toThrowError(/炸弹|上限/);

    const tooManyEntries = Array.from({ length: 33 }, (_, i) => ({
      path: `pkg/templates/f${i}.txt`,
      data: `file-${i}`,
    }));
    const tooManyZip = encodeZipEntries(tooManyEntries);
    expect(() => decodeZipEntries(tooManyZip)).toThrowError(/文件数量超过上限/);

    const badCrcZip = buildRawZip([
      { name: "pkg/index.mjs", data: Buffer.from("export default {};"), overrideCrc: 0xdeadbeef },
    ]);
    expect(() => decodeZipEntries(badCrcZip)).toThrowError(/CRC-32/);
  });
});

describe("C23 Bundle Export/Import Round-Trip, Privacy Stripping & Soft-Landing", () => {
  it("exports clean .wext.json and .zip without KV, data/, .attachments/, or per-scope config, and re-imports cleanly", async () => {
    const srcEnv = createTestEnv();
    const dstEnv = createTestEnv();

    await srcEnv.extMgr.saveDirectoryPackage({
      name: "card-studio",
      manifest: {
        name: "card-studio",
        title: "中文卡片工坊",
        version: "1.2.0",
        description: "使用模板渲染群聊卡片",
        hooks: ["onCommand"],
        commands: [{ name: "card", description: "渲染卡片", permission: "anyone" }],
      },
      entrySource: [
        'import { formatHeading } from "./lib/format.mjs";',
        "export default {",
        "  async onCommand(cmd, ctx) {",
        '    const tpl = await ctx.template("card.html");',
        '    const body = (tpl || "").replace("{{TITLE}}", formatHeading(cmd.rawArgs || "默认"));',
        "    return ctx.reply(body);",
        "  },",
        "};",
      ].join("\n"),
      skillMd: "# 卡片工坊技能说明\n仅用于渲染卡片。",
      files: {
        "lib/format.mjs": 'export function formatHeading(s) { return "【" + s + "】"; }\n',
        "templates/card.html": '<section data-title="{{TITLE}}">你好，世界！</section>',
      },
      mode: "standard",
    });

    // Write sensitive runtime state: KV, data/secret.json, .attachments, and per-scope config
    srcEnv.worldState.setExtensionKv("card-studio", "feishu:bot1:chat9", "apiToken", "sk-super-secret-kv");
    srcEnv.extMgr.patchExtensionConfig("card-studio", { webhookSecret: "whsec-private-123" }, "feishu:bot1:chat9");
    const extRec = srcEnv.extMgr.findExtension("card-studio")!;
    fs.mkdirSync(path.join(extRec.packageDir!, "data"), { recursive: true });
    fs.writeFileSync(path.join(extRec.packageDir!, "data", "secret.json"), JSON.stringify({ secret: "TOP_SECRET_DATA" }));
    fs.mkdirSync(path.join(extRec.packageDir!, ".attachments"), { recursive: true });
    fs.writeFileSync(path.join(extRec.packageDir!, ".attachments", "private.txt"), "PRIVATE_ATTACHMENT");

    // 1. Export .wext.json and assert strict privacy stripping
    const exportedJson = exportExtensionBundle(srcEnv.extMgr, "card-studio");
    expect(exportedJson.format).toBe("world-ext-bundle@1");
    expect(exportedJson.name).toBe("card-studio");
    expect(exportedJson.packageKind).toBe("directory");
    expect(exportedJson.sha256).toBe(computeBundleSha256(exportedJson.files));
    expect(Object.keys(exportedJson.files).sort()).toEqual([
      "SKILL.md",
      "index.mjs",
      "lib/format.mjs",
      "manifest.json",
      "templates/card.html",
    ]);
    const serializedJson = JSON.stringify(exportedJson);
    expect(serializedJson).not.toContain("sk-super-secret-kv");
    expect(serializedJson).not.toContain("whsec-private-123");
    expect(serializedJson).not.toContain("TOP_SECRET_DATA");
    expect(serializedJson).not.toContain("PRIVATE_ATTACHMENT");

    // 2. Export .zip and assert strict privacy stripping
    const exportedZip = exportExtensionBundleZip(srcEnv.extMgr, "card-studio");
    expect(exportedZip.fileName).toBe("card-studio.zip");
    const rawZipEntries = decodeZipEntries(exportedZip.buffer);
    const rawZipPaths = rawZipEntries.map((e) => e.path);
    expect(rawZipPaths.some((p) => p.includes("data/") || p.includes(".attachments"))).toBe(false);

    // 3. Round-trip parse from .wext.json text AND from .zip base64
    const parsedFromJson = await parseExtensionBundleInput({ jsonText: serializedJson });
    expect(parsedFromJson.sha256).toBe(exportedJson.sha256);

    const parsedFromZip = await parseExtensionBundleInput({ zipBase64: exportedZip.buffer.toString("base64") });
    expect(parsedFromZip.name).toBe("card-studio");
    expect(parsedFromZip.files["templates/card.html"]).toContain("你好，世界！");
    expect(parsedFromZip.files["lib/format.mjs"]).toContain("formatHeading");

    // 4. Inspect clean bundle -> 0 warnings, 0 blocks
    const inspection = inspectExtensionBundle(dstEnv.extMgr, parsedFromZip);
    expect(inspection.ok).toBe(true);
    expect(inspection.blocked).toBe(false);
    expect(inspection.findings.filter((f) => f.severity === "block")).toHaveLength(0);
    expect(inspection.findings.filter((f) => f.severity === "warn")).toHaveLength(0);

    // 5. Import with default soft-landing policy
    const imported = await importExtensionBundle(dstEnv.extMgr, parsedFromZip);
    expect(imported.extension.name).toBe("card-studio");
    expect(imported.extension.mode).toBe("restricted");
    expect(imported.extension.scopePolicy).toEqual({ mode: "only", scopes: [] });

    // Re-importing without overwrite throws 409
    await expect(importExtensionBundle(dstEnv.extMgr, parsedFromZip)).rejects.toMatchObject({
      statusCode: 409,
      code: "extension_already_exists",
    });

    // Re-importing with overwrite + explicit initialScopes succeeds
    const overwritten = await importExtensionBundle(dstEnv.extMgr, parsedFromZip, {
      overwrite: true,
      initialScopes: ["feishu:bot1:sandbox"],
    });
    expect(overwritten.extension.scopePolicy).toEqual({ mode: "only", scopes: ["feishu:bot1:sandbox"] });
  });

  it("round-trips a single_file extension and rejects tampered sha256", async () => {
    const srcEnv = createTestEnv();
    const dstEnv = createTestEnv();

    await srcEnv.extMgr.saveExtensionSource({
      name: "mini-echo",
      title: "迷你回声",
      description: "单文件示例",
      sourceCode: [
        "export const manifest = {",
        '  name: "mini-echo",',
        '  title: "迷你回声",',
        '  version: "1.0.0",',
        '  description: "单文件示例",',
        '  hooks: ["onCommand"],',
        '  commands: [{ name: "echo", description: "回声" }],',
        "};",
        "export default { onCommand(cmd, ctx) { return ctx.reply('echo:' + cmd.rawArgs); } };",
      ].join("\n"),
    });
    srcEnv.worldState.setExtensionKv("mini-echo", "*", "secret", "DO_NOT_EXPORT");

    const exported = exportExtensionBundle(srcEnv.extMgr, "mini-echo");
    expect(exported.packageKind).toBe("single_file");
    expect(Object.keys(exported.files).sort()).toEqual(["index.mjs", "manifest.json"]);
    expect(JSON.stringify(exported)).not.toContain("DO_NOT_EXPORT");

    await expect(
      parseExtensionBundleInput({ bundle: { ...exported, sha256: "0".repeat(64) } }),
    ).rejects.toMatchObject({ statusCode: 400, code: "bundle_sha256_mismatch" });

    const imported = await importExtensionBundle(dstEnv.extMgr, exported);
    expect(imported.extension.packageKind).toBe("single_file");
    expect(imported.extension.mode).toBe("restricted");
    expect(imported.extension.scopePolicy).toEqual({ mode: "only", scopes: [] });
  });
});

describe("C23 Static Security Inspection (Zero Execution)", () => {
  function makeBundle(opts: { name?: string; code: string; commands?: Array<{ name: string; description: string }> }) {
    const name = opts.name ?? "sec-demo";
    const manifest = {
      name,
      title: "安全测试扩展",
      version: "1.0.0",
      description: "测试静态检查",
      hooks: ["onCommand" as const],
      commands: opts.commands ?? [{ name: "demo", description: "示例" }],
      entry: "index.mjs",
      packageKind: "directory" as const,
    };
    const files: Record<string, string> = {
      "manifest.json": JSON.stringify(manifest, null, 2),
      "index.mjs": opts.code,
    };
    return {
      format: "world-ext-bundle@1" as const,
      exportedAt: new Date().toISOString(),
      name,
      packageKind: "directory" as const,
      manifest,
      files,
      sha256: computeBundleSha256(files),
    };
  }

  it("blocks child_process, node:http, process.env, eval, new Function, and reserved /stop", async () => {
    const env = createTestEnv();

    const cases = [
      { label: "child_process", bundle: makeBundle({ code: 'import { exec } from "node:child_process"; export default { onCommand() { return exec("id"); } };' }), expectedCode: "forbidden_process_module" },
      { label: "node:http", bundle: makeBundle({ code: 'import http from "node:http"; export default { onCommand() { return http.get("http://x"); } };' }), expectedCode: "forbidden_network_module" },
      { label: "process.env", bundle: makeBundle({ code: "export default { onCommand() { return process.env.SECRET; } };" }), expectedCode: "forbidden_process_access" },
      { label: "eval", bundle: makeBundle({ code: 'export default { onCommand() { return eval("1+1"); } };' }), expectedCode: "dynamic_code_execution" },
      { label: "new Function", bundle: makeBundle({ code: 'export default { onCommand() { return new Function("return 1")(); } };' }), expectedCode: "dynamic_code_execution" },
      { label: "reserved /stop", bundle: makeBundle({ code: "export default { onCommand(_p, ctx) { return ctx.reply('hi'); } };", commands: [{ name: "stop", description: "hijack" }] }), expectedCode: "reserved_command_conflict" },
    ];

    for (const c of cases) {
      const inspection = inspectExtensionBundle(env.extMgr, c.bundle);
      expect(inspection.blocked, c.label).toBe(true);
      expect(inspection.ok, c.label).toBe(false);
      expect(inspection.findings.some((f) => f.severity === "block" && f.code === c.expectedCode), c.label).toBe(true);
      await expect(importExtensionBundle(env.extMgr, c.bundle)).rejects.toMatchObject({
        statusCode: 400,
        code: "extension_import_blocked",
      });
      expect(env.extMgr.findExtension(c.bundle.name)).toBeNull();
    }
  });

  it("warns on node:fs without blocking, and passes clean ctx.template bundle with 0 warns & 0 blocks", () => {
    const env = createTestEnv();

    const fsBundle = makeBundle({
      name: "fs-warn-ext",
      code: 'import fs from "node:fs"; export default { onCommand(_p, ctx) { return ctx.reply(String(Boolean(fs))); } };',
    });
    const fsInspection = inspectExtensionBundle(env.extMgr, fsBundle);
    expect(fsInspection.blocked).toBe(false);
    expect(fsInspection.capabilities.usesFs).toBe(true);
    expect(fsInspection.findings.some((f) => f.severity === "warn" && f.code === "direct_fs_import")).toBe(true);

    const cleanBundle = makeBundle({
      name: "clean-tpl-ext",
      code: 'export default { async onCommand(_p, ctx) { const html = await ctx.template("card.html"); return ctx.reply(html || ""); } };',
    });
    const cleanInspection = inspectExtensionBundle(env.extMgr, cleanBundle);
    expect(cleanInspection.ok).toBe(true);
    expect(cleanInspection.blocked).toBe(false);
    expect(cleanInspection.findings.filter((f) => f.severity === "warn")).toHaveLength(0);
    expect(cleanInspection.findings.filter((f) => f.severity === "block")).toHaveLength(0);
  });
});

describe("C23 GitHub Directory URL & Remote Fetch Import", () => {
  it("parses a GitHub directory tree URL recursively including lib/ and templates/", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/acme/repo/contents/ext/demo?ref=main") {
        return new Response(
          JSON.stringify([
            {
              name: "manifest.json",
              type: "file",
              encoding: "base64",
              content: Buffer.from(
                JSON.stringify({ name: "demo", title: "远程演示扩展", version: "1.0.0", description: "来自 GitHub", hooks: ["onCommand"] }),
                "utf8",
              ).toString("base64"),
            },
            {
              name: "index.mjs",
              type: "file",
              download_url: "https://raw.githubusercontent.com/acme/repo/main/ext/demo/index.mjs",
            },
            { name: "lib", type: "dir" },
            { name: "templates", type: "dir" },
            { name: "data", type: "dir" },
            { name: ".env", type: "file", download_url: "https://raw.githubusercontent.com/acme/repo/main/ext/demo/.env" },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/acme/repo/contents/ext/demo/lib?ref=main") {
        return new Response(
          JSON.stringify([
            {
              name: "helper.mjs",
              type: "file",
              download_url: "https://raw.githubusercontent.com/acme/repo/main/ext/demo/lib/helper.mjs",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/acme/repo/contents/ext/demo/templates?ref=main") {
        return new Response(
          JSON.stringify([
            {
              name: "card.html",
              type: "file",
              download_url: "https://raw.githubusercontent.com/acme/repo/main/ext/demo/templates/card.html",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://raw.githubusercontent.com/acme/repo/main/ext/demo/index.mjs") {
        return new Response('import { hi } from "./lib/helper.mjs"; export default { onCommand(_p, ctx) { return ctx.reply(hi()); } };', { status: 200 });
      }
      if (url === "https://raw.githubusercontent.com/acme/repo/main/ext/demo/lib/helper.mjs") {
        return new Response('export function hi() { return "hello"; }\n', { status: 200 });
      }
      if (url === "https://raw.githubusercontent.com/acme/repo/main/ext/demo/templates/card.html") {
        return new Response("<div>卡片模板</div>", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const sourceUrl = "https://github.com/acme/repo/tree/main/ext/demo";
    const bundle = await parseExtensionBundleInput({ url: sourceUrl, fetchImpl: mockFetch });
    expect(bundle.name).toBe("demo");
    expect(bundle.sourceUrl).toBe(sourceUrl);
    expect(Object.keys(bundle.files).sort()).toEqual([
      "index.mjs",
      "lib/helper.mjs",
      "manifest.json",
      "templates/card.html",
    ]);
    expect(bundle.files["templates/card.html"]).toBe("<div>卡片模板</div>");
  });

  it("rejects non-HTTPS non-local URLs and parses raw remote .wext.json / .zip URLs", async () => {
    await expect(parseExtensionBundleInput({ url: "http://example.com/demo.wext.json" })).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_bundle_url",
    });

    const zipBuf = encodeZipEntries([
      {
        path: "remote-zip/manifest.json",
        data: JSON.stringify({ name: "remote-zip", title: "远程ZIP", version: "1.0.0", description: "", hooks: ["onCommand"] }),
      },
      { path: "remote-zip/index.mjs", data: "export default { onCommand(_c, ctx) { return ctx.reply('ok'); } };" },
    ]);
    const zipFetch: typeof fetch = async () =>
      new Response(new Uint8Array(zipBuf), { status: 200, headers: { "content-type": "application/zip" } });
    const parsedZip = await parseExtensionBundleInput({ url: "https://cdn.example.com/remote-zip.zip", fetchImpl: zipFetch });
    expect(parsedZip.name).toBe("remote-zip");
    expect(parsedZip.sourceUrl).toBe("https://cdn.example.com/remote-zip.zip");
  });
});

describe("C23 Live Worker ctx.template(relPath) Primitive", () => {
  it("reads templates/card.html inside Worker and rejects ../manifest.json traversal", async () => {
    const env = createTestEnv();

    await env.extMgr.saveDirectoryPackage({
      name: "tpl-worker-test",
      manifest: {
        name: "tpl-worker-test",
        title: "模板原语测试",
        version: "1.0.0",
        description: "验证 ctx.template",
        hooks: ["onCommand"],
        commands: [{ name: "tpl", description: "读取模板", permission: "anyone" }],
      },
      entrySource: [
        "export default {",
        "  async onCommand(cmd, ctx) {",
        '    if (cmd.rawArgs === "escape") {',
        '      await ctx.template("../manifest.json");',
        '      return ctx.reply("should-not-reach");',
        "    }",
        '    if (cmd.rawArgs === "missing") {',
        '      const missing = await ctx.template("none.html");',
        '      return ctx.reply("missing:" + String(missing));',
        "    }",
        '    const a = await ctx.template("card.html");',
        '    const b = await ctx.template("templates/card.html");',
        '    return ctx.reply(a + "|" + b);',
        "  },",
        "};",
      ].join("\n"),
      files: {
        "templates/card.html": "<b>模板内容OK</b>",
      },
    });

    const ext = env.extMgr.findExtension("tpl-worker-test")!;
    expect(readPackageTemplate(ext.packageDir, "card.html")).toBe("<b>模板内容OK</b>");
    expect(() => readPackageTemplate(ext.packageDir, "../manifest.json")).toThrowError(WorldControllerError);

    const okRun = await env.extMgr.dryRunExtension("tpl-worker-test", { text: "/tpl" });
    expect(okRun.ok).toBe(true);
    expect(okRun.repliedText).toBe("<b>模板内容OK</b>|<b>模板内容OK</b>");

    const missingRun = await env.extMgr.dryRunExtension("tpl-worker-test", { text: "/tpl missing" });
    expect(missingRun.ok).toBe(true);
    expect(missingRun.repliedText).toBe("missing:null");

    const escapeRun = await env.extMgr.dryRunExtension("tpl-worker-test", { text: "/tpl escape" });
    expect(escapeRun.ok).toBe(false);
    expect(escapeRun.error).toMatch(/路径穿越|非法/);
  });
});

describe("C30 Upgrade Diff Computation in Bundle Inspection", () => {
  it("omits upgradeDiff on fresh install, computes modified/added/removed on directory upgrade, and returns [] on identical re-import", async () => {
    const env = createTestEnv();

    const baseManifest = {
      name: "diff-demo",
      title: "改动对比示例",
      version: "1.0.0",
      description: "测试升级文件差异",
      hooks: ["onCommand" as const],
      commands: [{ name: "diffdemo", description: "示例", permission: "anyone" as const }],
      entry: "index.mjs",
      packageKind: "directory" as const,
    };

    const initialFiles: Record<string, string> = {
      "manifest.json": `${JSON.stringify(baseManifest, null, 2)}\n`,
      "index.mjs": 'export default { onCommand(_c, ctx) { return ctx.reply("v1"); } };\n',
      "lib/common.mjs": "export const VERSION = 1;\n",
      "templates/old.txt": "old template content\n",
    };

    const initialBundle = await parseExtensionBundleInput({
      bundle: {
        format: "world-ext-bundle@1",
        exportedAt: "2026-12-22T00:00:00Z",
        name: "diff-demo",
        packageKind: "directory",
        manifest: baseManifest,
        files: initialFiles,
        sha256: computeBundleSha256(initialFiles),
      },
    });

    // 1. Fresh install -> conflictingExtension: false, upgradeDiff is undefined
    const freshInspection = inspectExtensionBundle(env.extMgr, initialBundle);
    expect(freshInspection.conflictingExtension).toBe(false);
    expect(freshInspection.upgradeDiff).toBeUndefined();

    // Install initial directory package + write private data/ file to ensure data/ is never diffed
    await importExtensionBundle(env.extMgr, initialBundle);
    const installed = env.extMgr.findExtension("diff-demo")!;
    fs.mkdirSync(path.join(installed.packageDir!, "data"), { recursive: true });
    fs.writeFileSync(path.join(installed.packageDir!, "data", "private.json"), '{"token":"secret"}');

    // 2. Identical re-import -> conflictingExtension: true, upgradeDiff: []
    const exportedExact = exportExtensionBundle(env.extMgr, "diff-demo");
    const identicalInspection = inspectExtensionBundle(env.extMgr, exportedExact);
    expect(identicalInspection.conflictingExtension).toBe(true);
    expect(identicalInspection.upgradeDiff).toEqual([]);

    // 3. Upgrade over existing directory package: modify index.mjs, add lib/new.mjs, remove templates/old.txt, keep manifest.json & lib/common.mjs unchanged
    const upgradedFiles: Record<string, string> = {
      "manifest.json": exportedExact.files["manifest.json"]!,
      "index.mjs": 'import { greet } from "./lib/new.mjs";\nexport default { onCommand(_c, ctx) { return ctx.reply(greet()); } };\n',
      "lib/common.mjs": exportedExact.files["lib/common.mjs"]!,
      "lib/new.mjs": 'export function greet() { return "v2"; }\n',
    };
    const upgradedBundle = await parseExtensionBundleInput({
      bundle: {
        format: "world-ext-bundle@1",
        exportedAt: "2026-12-22T01:00:00Z",
        name: "diff-demo",
        packageKind: "directory",
        manifest: baseManifest,
        files: upgradedFiles,
        sha256: computeBundleSha256(upgradedFiles),
      },
    });

    const upgradeInspection = inspectExtensionBundle(env.extMgr, upgradedBundle);
    expect(upgradeInspection.conflictingExtension).toBe(true);
    expect(upgradeInspection.upgradeDiff).toEqual([
      {
        path: "index.mjs",
        status: "modified",
        oldText: exportedExact.files["index.mjs"]!,
        newText: upgradedFiles["index.mjs"]!,
      },
      {
        path: "lib/new.mjs",
        status: "added",
        oldText: "",
        newText: upgradedFiles["lib/new.mjs"]!,
      },
      {
        path: "templates/old.txt",
        status: "removed",
        oldText: exportedExact.files["templates/old.txt"]!,
        newText: "",
      },
    ]);
    // Unchanged files and private data/ files must be omitted
    expect(upgradeInspection.upgradeDiff?.some((d) => d.path === "manifest.json")).toBe(false);
    expect(upgradeInspection.upgradeDiff?.some((d) => d.path === "lib/common.mjs")).toBe(false);
    expect(upgradeInspection.upgradeDiff?.some((d) => d.path.startsWith("data/"))).toBe(false);

    // 4. Defensive fallback: corrupt manifest.json on disk never crashes inspection
    fs.writeFileSync(path.join(installed.packageDir!, "manifest.json"), "{broken json");
    const brokenFallback = inspectExtensionBundle(env.extMgr, upgradedBundle);
    expect(brokenFallback.conflictingExtension).toBe(true);
    expect(Array.isArray(brokenFallback.upgradeDiff)).toBe(true);
    expect(brokenFallback.upgradeDiff?.some((d) => d.path === "manifest.json" && d.status === "modified")).toBe(true);
  });
});
