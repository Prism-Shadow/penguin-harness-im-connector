/**
 * World Extension Level 2 Package Files, Per-Scope Config & Data-Files CLI subcommands (C9):
 * - `penguin world ext files <name> [--read <rel>] [--json]`
 * - `penguin world ext config <name> [--scope <sk>] [--set <json>] [--json]`
 * - `penguin world ext data <name> [--read <rel>] [--prefix <p>] [--json]`
 *
 * Strict L7 DAG rule: imports ONLY L0 (`../shared/vocabulary.js`) and `./http-client.js`.
 */
import type {
  WorldExtensionConfigField,
  WorldExtensionDataFileInfo,
  WorldExtensionPackageFileInfo,
  WorldExtensionPackageKind,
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
