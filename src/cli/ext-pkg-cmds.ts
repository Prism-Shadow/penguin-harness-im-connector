/**
 * World Extension Level 2 Package Files, Per-Scope Config, Data-Files &
 * Bundle Export/Import CLI subcommands (C9 / C15 / C25):
 * - `penguin world ext files <name> [--read <rel>] [--json]`
 * - `penguin world ext config <name> [--scope <sk>] [--set <json>] [--json]`
 * - `penguin world ext data <name> [--read <rel>] [--prefix <p>] [--json]`
 * - `penguin world ext export <name> [--format json|zip] [--out <path>] [--json]`
 * - `penguin world ext import <file|url> [--inspect-only] [--scopes s1,s2] [--overwrite] [--json]`
 *
 * Strict L7 DAG rule: imports ONLY `node:*`, L0 (`../shared/vocabulary.js`), and `./http-client.js`.
 */
import fs from "node:fs";
import path from "node:path";
import type {
  WorldExtensionCapabilitiesReport,
  WorldExtensionConfigField,
  WorldExtensionDataFileInfo,
  WorldExtensionImportInspection,
  WorldExtensionPackInfo,
  WorldExtensionPackageFileInfo,
  WorldExtensionPackageKind,
  WorldExtensionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
  WorldExtensionScopePolicyMode,
} from "../shared/vocabulary.js";
import {
  buildAuthHeaders,
  extractApiErrorMessage,
  parseSubcommandArgs,
  requestWorldApi,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./http-client.js";

/** Implements `penguin world ext files <name> [--read <rel>] [--json]`. */
export async function runExtFiles(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "read"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext files <name> [--read <relPath>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext files 缺少必填参数 <name>。\n");
    return 1;
  }
  const readRel = parsed.strings.read?.trim();
  const basePath = `/api/world/extensions/${encodeURIComponent(name)}/files-source`;

  if (readRel) {
    const res = await requestWorldApi<{
      name: string;
      packageKind: WorldExtensionPackageKind;
      relPath: string;
      content: string;
      sha256: string;
      updatedAt: string;
    }>(config, "GET", `${basePath}?relPath=${encodeURIComponent(readRel)}`);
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

  const res = await requestWorldApi<{
    name: string;
    packageKind: WorldExtensionPackageKind;
    files?: WorldExtensionPackageFileInfo[];
  }>(config, "GET", basePath);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const files = res.data.files ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ ...res.data, count: files.length }, null, 2)}\n`);
    return 0;
  }
  if (files.length === 0) {
    io.stdout.write(`扩展 ${name} 暂无可编辑源码文件。\n`);
    return 0;
  }
  const lines = [`扩展 ${res.data.name} [${res.data.packageKind}] 源码文件（${files.length}）：`];
  for (const f of files) {
    lines.push(`- ${f.relPath} (${f.size} B · ${f.updatedAt})`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Implements `penguin world ext config <name> [--scope <sk>] [--set <json>] [--json]`. */
export async function runExtConfig(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "scope", "set"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext config <name> [--scope <scopeKey>] [--set '<json>'] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext config 缺少必填参数 <name>。\n");
    return 1;
  }
  const scopeKey = parsed.strings.scope?.trim() || "*";
  const rawSet = parsed.strings.set;
  const basePath = `/api/world/extensions/${encodeURIComponent(name)}/config`;

  if (rawSet !== undefined) {
    let patch: unknown;
    try {
      patch = JSON.parse(rawSet);
    } catch (err) {
      io.stderr.write(`参数 --set 必须为合法 JSON 对象：${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      io.stderr.write("参数 --set 必须为 JSON 对象（例如 '{\"topN\":10}'）。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      name: string;
      scopeKey: string;
      effective: Record<string, unknown>;
      persisted: Record<string, unknown>;
    }>(config, "PATCH", basePath, { scopeKey, config: patch });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(
      `✅ 已更新扩展 ${res.data.name} [${res.data.scopeKey}] 配置：\n${JSON.stringify(res.data.effective, null, 2)}\n`,
    );
    return 0;
  }

  const res = await requestWorldApi<{
    name: string;
    scopeKey: string;
    schema: WorldExtensionConfigField[];
    effective: Record<string, unknown>;
    persisted: Record<string, unknown>;
    scopes: string[];
  }>(config, "GET", `${basePath}?scopeKey=${encodeURIComponent(scopeKey)}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const lines = [
    `扩展 ${res.data.name} 配置 [scope=${res.data.scopeKey}]：`,
    `生效配置：${JSON.stringify(res.data.effective, null, 2)}`,
    `已持久化空间：${res.data.scopes.length > 0 ? res.data.scopes.join(", ") : "无"}`,
  ];
  if (res.data.schema.length > 0) {
    lines.push("配置项定义（configSchema）：");
    for (const f of res.data.schema) {
      lines.push(`- ${f.key} (${f.type})：${f.label}${f.default !== undefined ? ` [默认=${JSON.stringify(f.default)}]` : ""}`);
    }
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Implements `penguin world ext data <name> [--read <rel>] [--prefix <p>] [--json]`. */
export async function runExtData(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "read", "prefix"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext data <name> [--read <relPath>] [--prefix <p>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext data 缺少必填参数 <name>。\n");
    return 1;
  }
  const readRel = parsed.strings.read?.trim();
  const basePath = `/api/world/extensions/${encodeURIComponent(name)}/data-files`;

  if (readRel) {
    const url = `${config.baseUrl}${basePath}?path=${encodeURIComponent(readRel)}`;
    const headers = buildAuthHeaders(config.token, config.cookie);
    headers.Accept = "*/*";
    let response: Response;
    try {
      response = await config.fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      io.stderr.write(`请求失败：${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const content = await response.text();
    if (!response.ok) {
      let parsedErr: unknown;
      try {
        parsedErr = JSON.parse(content);
      } catch {
        parsedErr = undefined;
      }
      io.stderr.write(`读取数据文件失败（HTTP ${response.status}）：${extractApiErrorMessage(parsedErr, content)}\n`);
      return 1;
    }
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ name, relPath: readRel, contentType, content }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`${content}${content.endsWith("\n") ? "" : "\n"}`);
    return 0;
  }

  const qs = parsed.strings.prefix?.trim()
    ? `?prefix=${encodeURIComponent(parsed.strings.prefix.trim())}`
    : "";
  const res = await requestWorldApi<{
    name: string;
    files?: WorldExtensionDataFileInfo[];
  }>(config, "GET", `${basePath}${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const files = res.data.files ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ name: res.data.name, files, count: files.length }, null, 2)}\n`);
    return 0;
  }
  if (files.length === 0) {
    io.stdout.write(`扩展 ${name} 暂无产出数据文件。\n`);
    return 0;
  }
  const lines = [`扩展 ${res.data.name} 数据文件（${files.length}）：`];
  for (const f of files) {
    lines.push(`- ${f.relPath} (${f.size} B · ${f.mimeType}) -> ${f.url}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Implements `penguin world ext capabilities [--json]`. */
export async function runExtCapabilities(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext capabilities [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<{
    ok?: boolean;
    capabilities?: WorldExtensionCapabilitiesReport;
  }>(config, "GET", "/api/world/extensions/capabilities");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const cap = res.data.capabilities;
  if (!cap) {
    io.stdout.write("未获取到扩展能力清单。\n");
    return 0;
  }
  const lines = [
    `World Extension Runtime Capabilities (${cap.runtimeVersion})`,
    `生命周期钩子（${cap.hooks.length}）：${cap.hooks.map((h) => h.name).join(", ")}`,
    `ctx 原语（${cap.ctxPrimitives.length}）：${cap.ctxPrimitives.map((p) => p.name).join(", ")}`,
    `保留指令：${cap.reservedCommands.join(", ") || "无"}`,
    `内置精选包（${cap.curatedPacks.length}）：${cap.curatedPacks.map((p) => `${p.id}[${p.installed ? "已安装" : "可安装"}]`).join(", ")}`,
    `已安装扩展（${cap.installedExtensions.length}）：${cap.installedExtensions.map((e) => `${e.name}(p=${e.priority}${e.observe ? ",observe" : ""})`).join(", ") || "无"}`,
    "平台动作矩阵：",
  ];
  for (const p of cap.platforms) {
    lines.push(
      `- ${p.platform} (online=${p.onlineAccounts}, nativeButtons=${p.nativeButtons ? "yes" : "no"}): ${p.actions.join(", ")}`,
    );
  }
  lines.push(`冷启动建议：${cap.coldStartRecommendation}`);
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Implements `penguin world ext packs [--json]`. */
export async function runExtPacks(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext packs [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<{ ok?: boolean; packs?: WorldExtensionPackInfo[] }>(
    config,
    "GET",
    "/api/world/extensions/packs",
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const packs = res.data.packs ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ ok: true, count: packs.length, packs }, null, 2)}\n`);
    return 0;
  }
  const lines = [`内置精选扩展包（${packs.length}）：`];
  for (const p of packs) {
    const st = p.installed ? (p.enabled ? "已安装·启用" : "已安装·停用") : "未安装";
    lines.push(`- ${p.id} [${p.packageKind} · ${p.category} · ${st}] — ${p.title}`);
    lines.push(`  ${p.description}`);
    if (p.commands.length > 0) lines.push(`  指令：${p.commands.join(", ")}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Implements `penguin world ext install <packId> [--scope <key>] [--overwrite] [--json]`. */
export async function runExtInstall(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["pack", "scope"],
    booleanFlags: ["overwrite", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext install <packId> [--scope <scopeKey>] [--overwrite] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const packId = parsed.positionals[0]?.trim() || parsed.strings.pack?.trim();
  if (!packId) {
    io.stderr.write("ext install 缺少必填参数 <packId>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    ok?: boolean;
    alreadyInstalled?: boolean;
    extension?: WorldExtensionRecord;
    pack?: WorldExtensionPackInfo;
  }>(config, "POST", `/api/world/extensions/packs/${encodeURIComponent(packId)}/install`, {
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.booleans.overwrite ? { overwrite: true } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const extName = res.data.extension?.name ?? packId;
  if (res.data.alreadyInstalled) {
    io.stdout.write(`ℹ️ 精选包 ${extName} 已安装（如需覆盖请附加 --overwrite）。\n`);
    return 0;
  }
  io.stdout.write(
    `✅ 已一键安装并激活精选包：${extName} (rev #${res.data.extension?.activeRevision ?? 1}, scope=${res.data.extension?.scopeKey ?? "*"})\n`,
  );
  return 0;
}

/** Implements `penguin world ext logs <name> [--limit <n>] [--json]`. */
export async function runExtLogs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "limit"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ext logs <name> [--limit <n>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext logs 缺少必填参数 <name>。\n");
    return 1;
  }
  const qs = parsed.strings.limit?.trim()
    ? `?limit=${encodeURIComponent(parsed.strings.limit.trim())}`
    : "";
  const res = await requestWorldApi<{
    ok?: boolean;
    name?: string;
    logs?: WorldExtensionRuntimeLogEntry[];
    stats?: WorldExtensionRuntimeLogStats;
  }>(config, "GET", `/api/world/extensions/${encodeURIComponent(name)}/logs${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const logs = res.data.logs ?? [];
  const stats = res.data.stats;
  if (parsed.booleans.json) {
    io.stdout.write(
      `${JSON.stringify(
        { ok: true, name, count: logs.length, logs, ...(stats ? { stats } : {}) },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const statsHeader = stats
    ? `总触发 ${stats.totalRuns} · 隔离 AI ${stats.totalSessionRuns} 次 · 失败 ${stats.errorRuns} 次 · 平均 ${stats.avgDurationMs}ms`
    : null;
  if (logs.length === 0) {
    const emptyLines = statsHeader
      ? [statsHeader, `扩展 ${name} 暂无近期运行日志。`]
      : [`扩展 ${name} 暂无近期运行日志。`];
    io.stdout.write(`${emptyLines.join("\n")}\n`);
    return 0;
  }
  const lines = [
    `扩展 ${name} 运行日志（${logs.length}）：`,
    ...(statsHeader ? [statsHeader] : []),
  ];
  for (const entry of logs) {
    const mark = entry.ok ? "✅" : "❌";
    const extra = entry.error
      ? ` error=${entry.error}`
      : entry.logs && entry.logs.length > 0
        ? ` logs=${entry.logs.join(" | ")}`
        : "";
    lines.push(
      `- ${mark} [${entry.timestamp}] ${entry.hook} -> ${entry.action} (${entry.durationMs}ms) scope=${entry.scopeKey}${extra}`,
    );
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

const VALID_SCOPE_POLICY_MODES = new Set<string>(["all", "only", "except"]);

/** Implements `penguin world ext scope-policy <name> --mode <all|only|except> [--scopes s1,s2] [--json]`. */
export async function runExtScopePolicy(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "mode", "scopes"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext scope-policy <name> --mode <all|only|except> [--scopes s1,s2] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext scope-policy 缺少必填参数 <name>。\n");
    return 1;
  }
  const mode = (parsed.strings.mode || parsed.positionals[1] || "").trim().toLowerCase();
  if (!VALID_SCOPE_POLICY_MODES.has(mode)) {
    io.stderr.write("ext scope-policy 必须指定 --mode all、only 或 except。\n");
    return 1;
  }
  const rawScopes = parsed.strings.scopes ?? "";
  const scopes = [...new Set(rawScopes.split(",").map((s) => s.trim()).filter(Boolean))];
  const scopePolicy = { mode: mode as WorldExtensionScopePolicyMode, scopes };

  const res = await requestWorldApi<{ extension?: WorldExtensionRecord }>(
    config,
    "PATCH",
    `/api/world/extensions/${encodeURIComponent(name)}`,
    { scopePolicy },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const scopeSummary = scopes.length > 0 ? ` scopes=${scopes.join(",")}` : "";
  io.stdout.write(`✅ 扩展 ${name} 作用域策略已更新：mode=${mode}${scopeSummary}\n`);
  return 0;
}

function formatImportInspectionReport(ins: WorldExtensionImportInspection): string {
  const statusMark = ins.blocked ? "🚫 安全预检未通过（已阻断）" : "✅ 安全预检通过";
  const caps: string[] = [];
  if (ins.capabilities.usesFetch) caps.push("ctx.fetch");
  if (ins.capabilities.usesAction) caps.push("ctx.action");
  if (ins.capabilities.usesSessionRun) caps.push("ctx.session.run");
  if (ins.capabilities.usesFs) caps.push("node:fs");
  if (ins.capabilities.usesNetworkModules) caps.push("底层网络模块");
  if (ins.capabilities.usesProcessModules) caps.push("高危进程模块");

  const lines = [
    `${statusMark}：${ins.name} v${ins.version} [${ins.packageKind}] — ${ins.title}`,
    `  SHA-256：${ins.sha256.slice(0, 16)}... · 文件数：${ins.files.length} · 钩子：${ins.hooks.join(", ") || "无"}`,
    `  指令：${ins.commands.join(", ") || "无"} · 定时任务：${ins.schedules.join(", ") || "无"}`,
    `  能力检测：${caps.length > 0 ? caps.join(", ") : "纯计算/模板/存储（零外部高危能力）"}`,
  ];
  if (ins.sourceUrl) lines.push(`  来源：${ins.sourceUrl}`);
  if (ins.conflictingExtension) lines.push("  ⚠️ 冲突提示：本机已存在同名扩展（需附加 --overwrite 覆盖）");
  if (ins.conflictingCommands.length > 0) {
    lines.push(`  ⚠️ 指令冲突：${ins.conflictingCommands.join(", ")}`);
  }
  if (ins.findings.length === 0) {
    lines.push("  安全扫描：0 阻断 / 0 警告");
  } else {
    lines.push(`  安全扫描条目（${ins.findings.length}）：`);
    for (const f of ins.findings) {
      const icon = f.severity === "block" ? "🚫 [阻断]" : f.severity === "warn" ? "⚠️ [警告]" : "ℹ️ [提示]";
      lines.push(`  - ${icon} [${f.file}] (${f.code}) ${f.message}`);
    }
  }
  return lines.join("\n");
}

/** Implements `penguin world ext export <name> [--format json|zip] [--out <path>] [--json]`. */
export async function runExtExport(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "format", "out"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext export <name> [--format json|zip] [--out <path>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("ext export 缺少必填参数 <name>。\n");
    return 1;
  }
  const format = (parsed.strings.format?.trim().toLowerCase() || "json");
  if (format !== "json" && format !== "zip") {
    io.stderr.write("参数 --format 必须为 json 或 zip。\n");
    return 1;
  }

  const url = `${config.baseUrl}/api/world/extensions/${encodeURIComponent(name)}/export?format=${encodeURIComponent(format)}`;
  const headers = buildAuthHeaders(config.token, config.cookie);
  headers.Accept = format === "zip" ? "application/zip" : "application/json";
  let response: Response;
  try {
    response = await config.fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    io.stderr.write(`导出请求失败：${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    const rawText = bytes.toString("utf8");
    let parsedErr: unknown;
    try {
      parsedErr = JSON.parse(rawText);
    } catch {
      parsedErr = undefined;
    }
    io.stderr.write(`导出扩展失败（HTTP ${response.status}）：${extractApiErrorMessage(parsedErr, rawText)}\n`);
    return 1;
  }

  const rawOut = parsed.strings.out?.trim();
  const targetOut = rawOut || (format === "zip" ? `${name}.zip` : undefined);
  if (targetOut) {
    const outPath = path.resolve(io.cwd ?? process.cwd(), targetOut);
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, bytes);
    } catch (err) {
      io.stderr.write(`写入导出文件失败 ${outPath}：${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ ok: true, name, format, outPath, bytes: bytes.byteLength }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`✅ 已导出隐私剥离分享包 ${name} (${format}) -> ${outPath} (${bytes.byteLength} B)\n`);
    return 0;
  }

  const jsonText = bytes.toString("utf8");
  io.stdout.write(`${jsonText}${jsonText.endsWith("\n") ? "" : "\n"}`);
  return 0;
}

/** Implements `penguin world ext import <file|url> [--inspect-only] [--scopes s1,s2] [--overwrite] [--json]`. */
export async function runExtImport(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["file", "url", "scopes"],
    booleanFlags: ["inspect-only", "overwrite", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] ext import <file|url> [--inspect-only] [--scopes s1,s2] [--overwrite] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const target = parsed.positionals[0]?.trim() || parsed.strings.url?.trim() || parsed.strings.file?.trim();
  if (!target) {
    io.stderr.write("ext import 缺少必填参数 <file|url>。\n");
    return 1;
  }

  let payload: { jsonText?: string; zipBase64?: string; url?: string };
  if (/^https?:\/\//i.test(target)) {
    payload = { url: target };
  } else {
    const fullPath = path.resolve(io.cwd ?? process.cwd(), target);
    let rawBuf: Buffer;
    try {
      rawBuf = fs.readFileSync(fullPath);
    } catch (err) {
      io.stderr.write(`无法读取本地扩展包 ${fullPath}：${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const isZip =
      target.toLowerCase().endsWith(".zip") ||
      (rawBuf.length >= 4 && rawBuf[0] === 0x50 && rawBuf[1] === 0x4b && rawBuf[2] === 0x03 && rawBuf[3] === 0x04);
    payload = isZip ? { zipBase64: rawBuf.toString("base64") } : { jsonText: rawBuf.toString("utf8") };
  }

  const inspectRes = await requestWorldApi<{ ok?: boolean; inspection?: WorldExtensionImportInspection }>(
    config,
    "POST",
    "/api/world/extensions/import/inspect",
    payload,
  );
  if (!inspectRes.ok || !inspectRes.data.inspection) {
    io.stderr.write(`${inspectRes.ok ? "安全预检返回结果为空。" : inspectRes.message}\n`);
    return 1;
  }
  const inspection = inspectRes.data.inspection;
  const inspectOnly = parsed.booleans["inspect-only"] === true;

  if (inspectOnly || inspection.blocked) {
    if (parsed.booleans.json) {
      io.stdout.write(
        `${JSON.stringify({ ok: !inspection.blocked, inspectOnly, inspection }, null, 2)}\n`,
      );
    } else {
      io.stdout.write(`${formatImportInspectionReport(inspection)}\n`);
      if (inspection.blocked) {
        io.stderr.write(`已阻断高危扩展「${inspection.name}」的导入，未执行任何代码。\n`);
      }
    }
    return inspection.blocked ? 1 : 0;
  }

  const rawScopes = parsed.strings.scopes;
  const initialScopes =
    rawScopes !== undefined
      ? [...new Set(rawScopes.split(",").map((s) => s.trim()).filter(Boolean))]
      : undefined;
  const confirmRes = await requestWorldApi<{
    ok?: boolean;
    extension?: WorldExtensionRecord;
    inspection?: WorldExtensionImportInspection;
  }>(config, "POST", "/api/world/extensions/import/confirm", {
    ...payload,
    ...(initialScopes !== undefined ? { initialScopes } : {}),
    ...(parsed.booleans.overwrite ? { overwrite: true } : {}),
  });
  if (!confirmRes.ok) {
    if (!parsed.booleans.json) {
      io.stdout.write(`${formatImportInspectionReport(inspection)}\n`);
    }
    io.stderr.write(`${confirmRes.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(confirmRes.data, null, 2)}\n`);
    return 0;
  }
  const ext = confirmRes.data.extension;
  const scopeDesc = ext?.scopePolicy
    ? `${ext.scopePolicy.mode}:${ext.scopePolicy.scopes.length > 0 ? ext.scopePolicy.scopes.join(",") : "(空，安全软着陆)"}`
    : "only:(空，安全软着陆)";
  io.stdout.write(
    `${formatImportInspectionReport(inspection)}\n✅ 已安全导入扩展 ${ext?.name ?? inspection.name} [mode=${ext?.mode ?? "restricted"} · scopePolicy=${scopeDesc}]\n`,
  );
  return 0;
}
