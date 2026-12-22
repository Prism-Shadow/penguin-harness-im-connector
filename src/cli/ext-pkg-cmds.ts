/**
 * World Extension Level 2 Package Files, Per-Scope Config & Data-Files CLI subcommands (C9):
 * - `penguin world ext files <name> [--read <rel>] [--json]`
 * - `penguin world ext config <name> [--scope <sk>] [--set <json>] [--json]`
 * - `penguin world ext data <name> [--read <rel>] [--prefix <p>] [--json]`
 *
 * Strict L7 DAG rule: imports ONLY L0 (`../shared/vocabulary.js`) and `./http-client.js`.
 */
import type {
  WorldExtensionCapabilitiesReport,
  WorldExtensionConfigField,
  WorldExtensionDataFileInfo,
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
