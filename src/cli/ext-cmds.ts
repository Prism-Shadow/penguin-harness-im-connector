/**
 * World Extension Runtime (`ext` / `extension` / `extensions`) CLI subcommands
 * for `penguin world` (C5).
 *
 * Strict L7 DAG rule: imports ONLY `node:*`, L0 (`../shared/vocabulary.js`),
 * and `./http-client.js` (HTTP-only, zero engine/storage imports).
 */
import fs from "node:fs";
import path from "node:path";
import type {
  WorldExtensionDryRunResult,
  WorldExtensionKvEntry,
  WorldExtensionMode,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionTemplateInfo,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import {
  parseSubcommandArgs,
  requestWorldApi,
  runExtensionCommand,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./http-client.js";
import {
  runExtCapabilities,
  runExtConfig,
  runExtData,
  runExtExport,
  runExtFiles,
  runExtImport,
  runExtInstall,
  runExtLogs,
  runExtPacks,
  runExtScopePolicy,
} from "./ext-pkg-cmds.js";

const VALID_MODES = new Set<string>(["standard", "restricted"]);

function formatExtUsage(): string {
  return [
    "用法：",
    "  penguin world [--server <url>] ext capabilities [--json]",
    "  penguin world [--server <url>] ext packs [--json]",
    "  penguin world [--server <url>] ext install <packId> [--scope <scopeKey>] [--overwrite] [--json]",
    "  penguin world [--server <url>] ext logs <name> [--limit <n>] [--json]",
    "  penguin world [--server <url>] ext ls [--scope <scopeKey>] [--json]",
    "  penguin world [--server <url>] ext templates [--json]",
    "  penguin world [--server <url>] ext create <name> [--template <id>] [--scope <scopeKey>] [--title <t>] [--mode standard|restricted] [--disabled] [--json]",
    "  penguin world [--server <url>] ext read <name> [--json]",
    "  penguin world [--server <url>] ext save <name> --file <path> [--scope <scopeKey>] [--note <n>] [--mode standard|restricted] [--json]",
    "  penguin world [--server <url>] ext test <name> [--text <t>] [--kind <k>] [--sub-type <st>] [--scope <scopeKey>] [--outbound-text <t>] [--schedule <id>] [--json]",
    "  penguin world [--server <url>] ext run <commandText> [--scope <scopeKey>] [--name <extName>] [--deliver] [--json]",
    "  penguin world [--server <url>] ext reload <name> [--json]",
    "  penguin world [--server <url>] ext revisions <name> [--limit <n>] [--json]",
    "  penguin world [--server <url>] ext rollback <name> <rev> [--json]",
    "  penguin world [--server <url>] ext toggle <name> --on|--off [--json]",
    "  penguin world [--server <url>] ext mode <name> standard|restricted [--json]",
    "  penguin world [--server <url>] ext scope-policy <name> --mode <all|only|except> [--scopes s1,s2] [--json]",
    "  penguin world [--server <url>] ext delete <name> [--json]",
    "  penguin world [--server <url>] ext commands [--scope <scopeKey>] [--json]",
    "  penguin world [--server <url>] ext kv <name> [--scope <scopeKey>] [--prefix <p>] [--limit <n>] [--json]",
    "  penguin world [--server <url>] ext files <name> [--read <relPath>] [--json]",
    "  penguin world [--server <url>] ext config <name> [--scope <scopeKey>] [--set '<json>'] [--json]",
    "  penguin world [--server <url>] ext data <name> [--read <relPath>] [--prefix <p>] [--json]",
    "  penguin world [--server <url>] ext export <name> [--format json|zip] [--out <path>] [--json]",
    "  penguin world [--server <url>] ext import <file|url> [--inspect-only] [--scopes s1,s2] [--overwrite] [--json]",
    "",
  ].join("\n");
}

async function runExtLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext ls [--scope <scopeKey>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const qs = parsed.strings.scope?.trim()
    ? `?scopeKey=${encodeURIComponent(parsed.strings.scope.trim())}`
    : "";
  const res = await requestWorldApi<{
    extensions?: WorldExtensionRecord[];
    commands?: WorldRegisteredCommandInfo[];
    templates?: WorldExtensionTemplateInfo[];
  }>(config, "GET", `/api/world/extensions${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const extensions = res.data.extensions ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  if (extensions.length === 0) {
    io.stdout.write("暂无已安装的 World 扩展插件。\n");
    return 0;
  }
  const lines = [`World 扩展插件（${extensions.length}）：`];
  for (const ext of extensions) {
    const st = ext.enabled ? ext.status : "disabled";
    const hooks = ext.manifest?.hooks?.join(",") || "none";
    const cmds = (ext.manifest?.commands ?? []).map((c) => `/${c.name}`).join(", ");
    lines.push(
      `- ${ext.name} [${st} · ${ext.mode} · rev #${ext.activeRevision}] scope=${ext.scopeKey} — ${ext.title}`,
    );
    lines.push(`  hooks=${hooks}${cmds ? ` · commands=${cmds}` : ""}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExtTemplates(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext templates [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<{ templates?: WorldExtensionTemplateInfo[] }>(
    config,
    "GET",
    "/api/world/extensions",
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const templates = res.data.templates ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ templates, count: templates.length }, null, 2)}\n`);
    return 0;
  }
  const lines = [`内置零依赖 ESM 扩展模板（${templates.length}）：`];
  for (const t of templates) {
    lines.push(`- ${t.id} [${t.hooks.join(",")}] — ${t.title}（示例触发：${t.sampleTrigger}）`);
    lines.push(`  ${t.description}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExtCreate(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "template", "scope", "title", "description", "mode", "note"],
    booleanFlags: ["disabled", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext create <name> [--template <id>] [--scope <scopeKey>] [--title <t>] [--mode standard|restricted] [--disabled] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext create 缺少必填参数 <name>。\n");
    return 1;
  }
  const rawMode = parsed.strings.mode?.trim().toLowerCase();
  if (rawMode !== undefined && !VALID_MODES.has(rawMode)) {
    io.stderr.write("参数 --mode 必须为 standard 或 restricted。\n");
    return 1;
  }
  const templateId = parsed.strings.template?.trim() || "point-checkin";
  const res = await requestWorldApi<{
    extension?: WorldExtensionRecord;
    revision?: WorldExtensionRevisionRecord;
  }>(config, "POST", "/api/world/extensions", {
    name,
    templateId,
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings.title?.trim() ? { title: parsed.strings.title.trim() } : {}),
    ...(parsed.strings.description !== undefined ? { description: parsed.strings.description } : {}),
    ...(rawMode ? { mode: rawMode as WorldExtensionMode } : {}),
    ...(parsed.booleans.disabled ? { enabled: false } : {}),
    ...(parsed.strings.note?.trim() ? { note: parsed.strings.note.trim() } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const ext = res.data.extension;
  io.stdout.write(
    `✅ 已从模板 ${templateId} 创建并热加载扩展：${ext?.name ?? name} (rev #${res.data.revision?.revision ?? ext?.activeRevision ?? 1})\n`,
  );
  return 0;
}

async function runExtRead(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext read <name> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext read 缺少必填参数 <name>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    name: string;
    filePath: string;
    content: string;
    sha256: string;
    activeRevision: number;
    updatedAt: string;
  }>(config, "GET", `/api/world/extensions/${encodeURIComponent(name)}/source`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`${res.data.content}${res.data.content.endsWith("\n") ? "" : "\n"}`);
  return 0;
}

async function runExtSave(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "file", "scope", "note", "mode", "title", "description"],
    booleanFlags: ["disabled", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext save <name> --file <path> [--scope <scopeKey>] [--note <n>] [--mode standard|restricted] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  const rawFile = parsed.strings.file?.trim();
  if (!name) {
    io.stderr.write("ext save 缺少必填参数 <name>。\n");
    return 1;
  }
  if (!rawFile) {
    io.stderr.write("ext save 缺少必填参数 --file <path>。\n");
    return 1;
  }
  const rawMode = parsed.strings.mode?.trim().toLowerCase();
  if (rawMode !== undefined && !VALID_MODES.has(rawMode)) {
    io.stderr.write("参数 --mode 必须为 standard 或 restricted。\n");
    return 1;
  }
  const resolvedPath = path.resolve(io.cwd ?? process.cwd(), rawFile);
  let content: string;
  try {
    content = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    io.stderr.write(
      `无法读取本地源码文件 ${resolvedPath}：${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  const res = await requestWorldApi<{
    extension?: WorldExtensionRecord;
    revision?: WorldExtensionRevisionRecord;
    source?: Record<string, unknown>;
  }>(config, "PUT", `/api/world/extensions/${encodeURIComponent(name)}/source`, {
    content,
    ...(parsed.strings.note?.trim() ? { note: parsed.strings.note.trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(rawMode ? { mode: rawMode as WorldExtensionMode } : {}),
    ...(parsed.booleans.disabled ? { enabled: false } : {}),
    ...(parsed.strings.title?.trim() ? { title: parsed.strings.title.trim() } : {}),
    ...(parsed.strings.description !== undefined ? { description: parsed.strings.description } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(
    `✅ 已保存并热加载扩展 ${res.data.extension?.name ?? name} (rev #${res.data.revision?.revision ?? 1})\n`,
  );
  return 0;
}

async function runExtTest(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "text", "kind", "sub-type", "scope", "outbound-text", "schedule"],
    booleanFlags: ["mention", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext test <name> [--text <t>] [--kind <k>] [--sub-type <st>] [--scope <scopeKey>] [--outbound-text <t>] [--schedule <id>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext test 缺少必填参数 <name>。\n");
    return 1;
  }
  const body: Record<string, unknown> = {
    ...(parsed.strings.text !== undefined ? { text: parsed.strings.text } : {}),
    ...(parsed.strings.kind?.trim() ? { kind: parsed.strings.kind.trim() } : {}),
    ...(parsed.strings["sub-type"]?.trim() ? { subType: parsed.strings["sub-type"].trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings["outbound-text"] !== undefined
      ? { outboundText: parsed.strings["outbound-text"] }
      : {}),
    ...(parsed.strings.schedule?.trim() ? { scheduleId: parsed.strings.schedule.trim() } : {}),
    ...(parsed.booleans.mention ? { mentioned: true } : {}),
  };
  const res = await requestWorldApi<WorldExtensionDryRunResult>(
    config,
    "POST",
    `/api/world/extensions/${encodeURIComponent(name)}/dry-run`,
    body,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const r = res.data;
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return r.ok ? 0 : 1;
  }
  const lines = [
    `${r.ok ? "✅" : "❌"} 扩展试运行：${r.extName} [${r.hook}] (${r.durationMs}ms, sideEffects=false)`,
    `  决策：${JSON.stringify(r.decision)}`,
  ];
  if (r.repliedText !== undefined) lines.push(`  回复：${r.repliedText}`);
  if (r.handoffPrompt !== undefined) lines.push(`  转交 Agent：${r.handoffPrompt}`);
  if (r.error) lines.push(`  错误：${r.error}`);
  if (r.logs.length > 0) lines.push(`  日志：${r.logs.join(" | ")}`);
  io.stdout.write(`${lines.join("\n")}\n`);
  return r.ok ? 0 : 1;
}

async function runExtReloadOrDelete(
  action: "reload" | "delete",
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(`用法：penguin world [--server <url>] ext ${action} <name> [--json]\n`);
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write(`ext ${action} 缺少必填参数 <name>。\n`);
    return 1;
  }
  const res =
    action === "reload"
      ? await requestWorldApi<{ ok?: boolean; extension?: WorldExtensionRecord }>(
          config,
          "POST",
          `/api/world/extensions/${encodeURIComponent(name)}/reload`,
        )
      : await requestWorldApi<{ ok?: boolean; deleted?: boolean }>(
          config,
          "DELETE",
          `/api/world/extensions/${encodeURIComponent(name)}`,
        );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  if (action === "reload") {
    io.stdout.write(`✅ 已重新热加载扩展 ${name}\n`);
  } else {
    const deleted = (res.data as { deleted?: boolean }).deleted;
    io.stdout.write(deleted ? `✅ 已删除扩展 ${name}\n` : `提示：未找到扩展 ${name}。\n`);
  }
  return 0;
}

async function runExtRevisions(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "limit"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext revisions <name> [--limit <n>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext revisions 缺少必填参数 <name>。\n");
    return 1;
  }
  const qs = parsed.strings.limit?.trim()
    ? `?limit=${encodeURIComponent(parsed.strings.limit.trim())}`
    : "";
  const res = await requestWorldApi<{ revisions?: WorldExtensionRevisionRecord[] }>(
    config,
    "GET",
    `/api/world/extensions/${encodeURIComponent(name)}/revisions${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const revisions = res.data.revisions ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ name, revisions, count: revisions.length }, null, 2)}\n`);
    return 0;
  }
  if (revisions.length === 0) {
    io.stdout.write(`扩展 ${name} 暂无历史版本快照。\n`);
    return 0;
  }
  const lines = [`扩展 ${name} 版本快照（${revisions.length}）：`];
  for (const rev of revisions) {
    const sha = rev.contentSha256 ? rev.contentSha256.slice(0, 8) : "-";
    const notePart = rev.note ? ` · ${rev.note}` : "";
    lines.push(`- rev #${rev.revision} [${rev.status} · ${rev.source}] sha=${sha} ${rev.createdAt}${notePart}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExtRollback(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "rev", "revision"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext rollback <name> <rev> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  const rawRev = parsed.positionals[1]?.trim() || parsed.strings.rev?.trim() || parsed.strings.revision?.trim();
  if (!name) {
    io.stderr.write("ext rollback 缺少必填参数 <name>。\n");
    return 1;
  }
  const revision = Number(rawRev);
  if (!rawRev || !Number.isInteger(revision) || revision < 1) {
    io.stderr.write("ext rollback 缺少或无效的版本号 <rev>（必须为正整数）。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    extension?: WorldExtensionRecord;
    revision?: WorldExtensionRevisionRecord;
  }>(config, "POST", `/api/world/extensions/${encodeURIComponent(name)}/rollback`, { revision });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`✅ 已将扩展 ${name} 回滚至版本 rev #${res.data.revision?.revision ?? revision}\n`);
  return 0;
}

async function runExtToggle(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name"],
    booleanFlags: ["on", "off", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext toggle <name> --on|--off [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext toggle 缺少必填参数 <name>。\n");
    return 1;
  }
  if (Boolean(parsed.booleans.on) === Boolean(parsed.booleans.off)) {
    io.stderr.write("ext toggle 必须指定 --on 或 --off 之一。\n");
    return 1;
  }
  const enabled = parsed.booleans.on === true;
  const res = await requestWorldApi<{ extension?: WorldExtensionRecord }>(
    config,
    "PATCH",
    `/api/world/extensions/${encodeURIComponent(name)}`,
    { enabled },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`✅ 扩展 ${name} 已${enabled ? "启用" : "停用"}\n`);
  return 0;
}

async function runExtMode(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "mode"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext mode <name> standard|restricted [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  const mode = (parsed.positionals[1] || parsed.strings.mode || "").trim().toLowerCase();
  if (!name) {
    io.stderr.write("ext mode 缺少必填参数 <name>。\n");
    return 1;
  }
  if (!VALID_MODES.has(mode)) {
    io.stderr.write("ext mode 必须指定 standard 或 restricted。\n");
    return 1;
  }
  const res = await requestWorldApi<{ extension?: WorldExtensionRecord }>(
    config,
    "PATCH",
    `/api/world/extensions/${encodeURIComponent(name)}`,
    { mode },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`✅ 扩展 ${name} 模式已切换为 ${mode}\n`);
  return 0;
}

async function runExtCommands(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext commands [--scope <scopeKey>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const qs = parsed.strings.scope?.trim()
    ? `?scopeKey=${encodeURIComponent(parsed.strings.scope.trim())}`
    : "";
  const res = await requestWorldApi<{ commands?: WorldRegisteredCommandInfo[] }>(
    config,
    "GET",
    `/api/world/commands${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const commands = res.data.commands ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ commands, count: commands.length }, null, 2)}\n`);
    return 0;
  }
  const lines = [`已注册 World 指令（${commands.length}）：`];
  for (const cmd of commands) {
    const src = cmd.source === "builtin" ? "builtin" : `ext:${cmd.extensionName ?? "?"}`;
    const aliasPart = cmd.aliases.length > 0 ? ` (aliases: ${cmd.aliases.map((a) => `/${a}`).join(", ")})` : "";
    lines.push(`- /${cmd.name}${aliasPart} [${src} · ${cmd.permission}] — ${cmd.description}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExtKv(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "scope", "prefix", "limit"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext kv <name> [--scope <scopeKey>] [--prefix <p>] [--limit <n>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext kv 缺少必填参数 <name>。\n");
    return 1;
  }
  const query = new URLSearchParams();
  if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
  if (parsed.strings.prefix?.trim()) query.set("prefix", parsed.strings.prefix.trim());
  if (parsed.strings.limit?.trim()) query.set("limit", parsed.strings.limit.trim());
  const qs = query.toString() ? `?${query.toString()}` : "";
  const res = await requestWorldApi<{ entries?: WorldExtensionKvEntry[] }>(
    config,
    "GET",
    `/api/world/extensions/${encodeURIComponent(name)}/kv${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const entries = res.data.entries ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ name, entries, count: entries.length }, null, 2)}\n`);
    return 0;
  }
  if (entries.length === 0) {
    io.stdout.write(`扩展 ${name} 暂无持久化 KV 记录。\n`);
    return 0;
  }
  const lines = [`扩展 ${name} KV 记录（${entries.length}）：`];
  for (const e of entries) {
    lines.push(`- [${e.scopeKey}] ${e.key} = ${JSON.stringify(e.value)}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExtRun(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "name", "command", "args"],
    booleanFlags: ["deliver", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext run <commandText> [--scope <scopeKey>] [--name <extName>] [--deliver] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const commandText = parsed.positionals.join(" ").trim() || undefined;
  const command = parsed.strings.command?.trim() || undefined;
  const args = parsed.strings.args !== undefined ? parsed.strings.args : undefined;
  const name = parsed.strings.name?.trim() || undefined;
  const scopeKey = parsed.strings.scope?.trim();
  if (!commandText && !command) {
    io.stderr.write("ext run 缺少必填参数 <commandText>（例如 /签到 或 \"/群梳理 48\"）。\n");
    return 1;
  }
  if (!scopeKey) {
    io.stderr.write("ext run 缺少必填参数 --scope <scopeKey>。\n");
    return 1;
  }
  const res = await runExtensionCommand(config, {
    ...(commandText ? { commandText } : {}),
    ...(command ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(name ? { name } : {}),
    scopeKey,
    ...(parsed.booleans.deliver ? { deliver: true } : {}),
  });
  if (!res.ok) {
    if (parsed.booleans.json && res.data && typeof res.data === "object") {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    }
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const r = res.data;
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return r.ok ? 0 : 1;
  }
  if (!r.ok) {
    io.stderr.write(`${r.error ?? r.errorCode ?? "扩展指令执行失败"}\n`);
    return 1;
  }
  const target = r.extName ? `${r.extName} ` : "";
  const cmdLabel = r.command ? `/${r.command}` : (commandText ?? "");
  const deliveredLabel = r.delivered ? "已直投" : "仅返回";
  const lines = [
    `✅ 扩展执行：${target}${cmdLabel} (${r.durationMs}ms, delivered=${r.delivered ? "true" : "false"} · ${deliveredLabel})`,
  ];
  if (r.text !== undefined) lines.push(r.text);
  if (r.files && r.files.length > 0) {
    lines.push(`  附件：${r.files.map((f) => f.name ?? f.dataFile ?? f.filePath ?? "file").join(", ")}`);
  }
  if (r.receiptId) lines.push(`  回执：${r.receiptId}`);
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

type ExtSubHandler = (
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
) => Promise<number>;

const EXT_SUBCOMMAND_HANDLERS: Readonly<Record<string, ExtSubHandler>> = {
  capabilities: runExtCapabilities,
  caps: runExtCapabilities,
  packs: runExtPacks,
  install: runExtInstall,
  logs: runExtLogs,
  ls: runExtLs,
  list: runExtLs,
  templates: runExtTemplates,
  create: runExtCreate,
  scaffold: runExtCreate,
  read: runExtRead,
  cat: runExtRead,
  save: runExtSave,
  test: runExtTest,
  "dry-run": runExtTest,
  run: runExtRun,
  reload: (s, c, io) => runExtReloadOrDelete("reload", s, c, io),
  revisions: runExtRevisions,
  rev: runExtRevisions,
  rollback: runExtRollback,
  toggle: runExtToggle,
  mode: runExtMode,
  "scope-policy": runExtScopePolicy,
  scope: runExtScopePolicy,
  delete: (s, c, io) => runExtReloadOrDelete("delete", s, c, io),
  rm: (s, c, io) => runExtReloadOrDelete("delete", s, c, io),
  remove: (s, c, io) => runExtReloadOrDelete("delete", s, c, io),
  commands: runExtCommands,
  cmds: runExtCommands,
  kv: runExtKv,
  files: runExtFiles,
  config: runExtConfig,
  data: runExtData,
  export: runExtExport,
  import: runExtImport,
};

/** Dispatches `penguin world ext <subcommand>` commands. */
export async function runExtSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(formatExtUsage());
    return 0;
  }
  const handler = EXT_SUBCOMMAND_HANDLERS[sub];
  if (handler) return await handler(subRest, config, io);

  io.stderr.write(
    `未知的 ext 子命令：${sub}（支持 capabilities、packs、install、logs、ls、templates、create、read、save、test、run、reload、revisions、rollback、toggle、mode、scope-policy、delete、commands、kv、files、config、data、export、import）。\n`,
  );
  return 1;
}
