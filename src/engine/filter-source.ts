/**
 * Controlled local script resolution, atomic file writes, Node syntax validation,
 * and safe read/write operations for persisted `command` hook filter scripts.
 *
 * Security invariants:
 * - NEVER accepts arbitrary user-supplied file paths; only edits the registered script path
 *   of an existing persisted `command` filter rule.
 * - Strictly restricts editable extensions to `.mjs`, `.js`, `.cjs` and blocks `..` traversal
 *   and symlinks escaping the script's parent directory.
 * - Enforces a 128 KB source size limit and runs `node --check` on a temporary file BEFORE
 *   modifying the real script on disk.
 * - Strict DAG: imports ONLY `node:*`, `../storage/`, `../shared/`, and `./hook-filter-exec.js`.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldState } from "../storage/index.js";
import type {
  WorldFilterRevisionRecord,
  WorldFilterSourceRecord,
  WorldHookFilterDirection,
  WorldHookFilterRule,
} from "../shared/vocabulary.js";
import {
  asNonEmpty,
  sanitizeFilterChildEnv,
  type HookFilterActivityReporter,
} from "./hook-filter-exec.js";

const SCRIPT_EXTENSIONS = new Set([".mjs", ".js", ".cjs", ".ts", ".py", ".sh"]);
const EDITABLE_SCRIPT_EXTENSIONS = new Set([".mjs", ".js", ".cjs"]);
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;
export const MAX_FILTER_SOURCE_BYTES = 128 * 1024;

export class FilterSourceError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FilterSourceError";
  }
}

export interface FilterSourceDeps {
  worldState: WorldState;
  circuitBreaker?: { reset(ruleName: string): void };
  rehydrateFilters?: () => void;
  reportActivity?: HookFilterActivityReporter;
}

export type WriteFilterSourceResult = WorldFilterSourceRecord & {
  revision: WorldFilterRevisionRecord;
};

export interface ScaffoldCustomWorldFilterOptions {
  dataRoot: string;
  name: string;
  direction: WorldHookFilterDirection;
  overwrite?: boolean;
}

export interface ScaffoldCustomWorldFilterResult {
  scriptPath: string;
  command: string;
  args: string[];
  sourceCode: string;
}

const WORLD_FILTERS_DIRNAME = "world-filters";

function sanitizeScaffoldFilename(rawName: string, direction: WorldHookFilterDirection): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (cleaned) return cleaned;
  return `custom-${direction}-${sha256Text(rawName).slice(0, 8)}`;
}

function buildInboundScaffoldTemplate(name: string): string {
  const safeLabel = name.replace(/\*\//g, "* /");
  return `#!/usr/bin/env node
/**
 * 自定义入站过滤器脚本：${safeLabel}
 *
 * 工作原理（标准 World 过滤器协议）：
 * 1. 从 stdin 读取一段 JSON（包含 text、mentioned、senderLabel、isOfflineCatchUp 等字段）。
 * 2. 根据你的规则决定如何处理，并向 stdout 输出一段 JSON：
 *    - { action: "dispatch", reason: "..." } -> 放行给 AI 处理（可选附带 textOverride 改写文本）
 *    - { action: "drop", reason: "..." }     -> 静默丢弃（不消耗任何大模型 Token）
 */

async function readStdinJson() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim() ? JSON.parse(raw) : {};
}

function output(decision) {
  process.stdout.write(JSON.stringify(decision));
  process.exit(0);
}

const input = await readStdinJson();
const text = typeof input.text === "string" ? input.text : "";
const mentioned = input.mentioned === true;
const senderLabel =
  typeof input.senderLabel === "string"
    ? input.senderLabel
    : typeof input.senderName === "string"
      ? input.senderName
      : "";
const isOfflineCatchUp = input.isOfflineCatchUp === true;

// 规则 1：被 @ 提及时优先放行
if (mentioned) {
  output({ action: "dispatch", reason: "custom_mentioned_pass" });
}

// 规则 2（示例）：按需忽略离线补拉的旧消息，取消下面这行注释即可启用
// if (isOfflineCatchUp) {
//   output({ action: "drop", reason: "custom_skip_offline_catchup" });
// }

// 规则 3（示例）：关键词拦截列表，往数组里加词即可拦截包含该词的普通群消息
const BLOCKED_KEYWORDS = [
  // "广告",
  // "刷屏",
];
const hitKeyword = BLOCKED_KEYWORDS.find((kw) => kw && text.includes(kw));
if (hitKeyword) {
  output({
    action: "drop",
    reason: \`custom_keyword_blocked:\${hitKeyword}:\${senderLabel || "unknown"}\`,
  });
}

// 默认放行
output({ action: "dispatch", reason: "custom_inbound_pass" });
`;
}

function buildOutboundScaffoldTemplate(name: string): string {
  const safeLabel = name.replace(/\*\//g, "* /");
  return `#!/usr/bin/env node
/**
 * 自定义出站过滤器脚本：${safeLabel}
 *
 * 工作原理（标准 World 过滤器协议）：
 * 1. 从 stdin 读取一段 JSON（包含 text、source、scopeKey 等字段）。
 * 2. 根据你的规则决定外发内容，并向 stdout 输出一段 JSON：
 *    - { action: "send", textOverride: "...", reason: "..." } -> 放行外发（可用 textOverride 打码/改写）
 *    - { action: "drop", reason: "..." }                      -> 拦截外发（防止草稿或敏感内容发进群）
 */

async function readStdinJson() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim() ? JSON.parse(raw) : {};
}

function output(decision) {
  process.stdout.write(JSON.stringify(decision));
  process.exit(0);
}

const input = await readStdinJson();
const text = typeof input.text === "string" ? input.text : "";
const source = typeof input.source === "string" ? input.source : "inbound_reply";
const scopeKey = typeof input.scopeKey === "string" ? input.scopeKey : "";

// 规则 1（示例）：包含内部草稿标记时直接拦截，不发往外部群聊
const BLOCKED_MARKERS = ["[INTERNAL_DRAFT]", "[NO_SEND]"];
const matchedMarker = BLOCKED_MARKERS.find((marker) => marker && text.includes(marker));
if (matchedMarker) {
  output({
    action: "drop",
    reason: \`custom_outbound_blocked:\${matchedMarker}:\${source}\`,
  });
}

// 规则 2（示例）：敏感词替换打码，按 [原词, 替换文本] 添加即可生效
const REDACT_PAIRS = [
  // ["内部机密代号", "[已脱敏]"],
];
let nextText = text;
for (const [pattern, replacement] of REDACT_PAIRS) {
  if (pattern) {
    nextText = nextText.split(pattern).join(replacement);
  }
}

if (nextText !== text) {
  output({
    action: "send",
    textOverride: nextText,
    reason: \`custom_outbound_redacted:\${scopeKey || "default"}\`,
  });
}

// 默认放行原文
output({ action: "send", reason: "custom_outbound_pass" });
`;
}

/**
 * Scaffolds a clean, commented `.mjs` custom filter script under `<dataRoot>/world-filters/<safeName>.mjs`.
 * Strictly sanitizes the filename against traversal, creates parent directories automatically,
 * and validates generated code with `node --check` before atomically saving to disk.
 */
export async function scaffoldCustomWorldFilter(
  options: ScaffoldCustomWorldFilterOptions,
): Promise<ScaffoldCustomWorldFilterResult> {
  const trimmedName = options.name.trim();
  if (!trimmedName) {
    throw new FilterSourceError(400, "invalid_filter_name", "过滤器名称不能为空。");
  }
  const trimmedRoot = options.dataRoot.trim();
  if (!trimmedRoot || trimmedRoot.includes("\0")) {
    throw new FilterSourceError(400, "invalid_data_root", "dataRoot 不能为空或包含非法字符。");
  }

  const safeName = sanitizeScaffoldFilename(trimmedName, options.direction);
  const filtersDir = path.join(path.resolve(trimmedRoot), WORLD_FILTERS_DIRNAME);
  fs.mkdirSync(filtersDir, { recursive: true });

  const scriptPath = path.resolve(filtersDir, `${safeName}.mjs`);
  const rel = path.relative(filtersDir, scriptPath);
  if (rel.startsWith("..") || path.isAbsolute(rel) || path.dirname(scriptPath) !== filtersDir) {
    throw new FilterSourceError(400, "invalid_script_path", "生成的过滤器脚本路径非法。");
  }

  if (fs.existsSync(scriptPath) && options.overwrite !== true) {
    const existingCode = fs.readFileSync(scriptPath, "utf8");
    return {
      scriptPath,
      command: "node",
      args: [scriptPath],
      sourceCode: existingCode,
    };
  }

  const sourceCode =
    options.direction === "outbound"
      ? buildOutboundScaffoldTemplate(trimmedName)
      : buildInboundScaffoldTemplate(trimmedName);

  const tmpCheckPath = path.join(
    filtersDir,
    `.world-scaffold-check-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.mjs`,
  );
  try {
    fs.writeFileSync(tmpCheckPath, sourceCode, "utf8");
    const syntaxRes = await runNodeSyntaxCheck(tmpCheckPath);
    if (!syntaxRes.ok) {
      throw new FilterSourceError(
        500,
        "scaffold_syntax_error",
        `生成的过滤器模板语法校验失败：${syntaxRes.message ?? "未知错误"}`,
      );
    }
  } finally {
    try {
      if (fs.existsSync(tmpCheckPath)) fs.unlinkSync(tmpCheckPath);
    } catch {
      // ignore temp cleanup failure
    }
  }

  atomicWriteScriptFile(scriptPath, sourceCode);
  return {
    scriptPath,
    command: "node",
    args: [scriptPath],
    sourceCode,
  };
}

export function isSafeScriptPath(candidate: string): boolean {
  return candidate.trim() !== "" && !candidate.includes("\0");
}

function hasParentTraversalSegment(raw: string): boolean {
  return raw.split(/[\\/]+/).some((seg) => seg === "..");
}

function resolveExistingScriptFile(raw: string, cwd?: string): string | null {
  const trimmed = raw.trim();
  if (!isSafeScriptPath(trimmed)) return null;
  if (!SCRIPT_EXTENSIONS.has(path.extname(trimmed).toLowerCase())) return null;
  const fullPath = cwd && !path.isAbsolute(trimmed) ? path.resolve(cwd, trimmed) : path.resolve(trimmed);
  try {
    return fs.existsSync(fullPath) && fs.statSync(fullPath).isFile() ? fullPath : null;
  } catch {
    return null;
  }
}

/** Finds the first existing script file path referenced by a `command` hook filter rule. */
export function resolveRuleScriptPath(rule: WorldHookFilterRule): string | null {
  if (rule.kind !== "command") return null;
  const cwd = asNonEmpty(rule.config.cwd);
  const args = Array.isArray(rule.config.args) ? rule.config.args : [];
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const found = resolveExistingScriptFile(arg, cwd);
    if (found) return found;
  }
  const cmd = asNonEmpty(rule.config.command);
  return cmd ? resolveExistingScriptFile(cmd, cwd) : null;
}

/** Computes lowercase hex SHA-256 of UTF-8 source text. */
export function sha256Text(sourceCode: string): string {
  return createHash("sha256").update(sourceCode, "utf8").digest("hex");
}

/** Atomically writes UTF-8 source code back to `targetPath` via a sibling temp file rename. */
export function atomicWriteScriptFile(targetPath: string, sourceCode: string): void {
  if (!isSafeScriptPath(targetPath)) throw new Error("无效的脚本路径。");
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, sourceCode, "utf8");
  fs.renameSync(tmpPath, resolved);
}

/** Runs `node --check <filePath>` with a sanitized zero-secret environment. */
export function runNodeSyntaxCheck(filePath: string): Promise<{ ok: boolean; message?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    const finish = (res: { ok: boolean; message?: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ["--check", filePath], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: sanitizeFilterChildEnv(process.env),
      });
    } catch (err) {
      finish({ ok: false, message: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ ok: false, message: `node --check timed out after ${SYNTAX_CHECK_TIMEOUT_MS}ms` });
    }, SYNTAX_CHECK_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 4096) stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, message: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? { ok: true } : { ok: false, message: stderr.trim() || `exit ${code}` });
    });
  });
}

function findRawRegisteredScriptCandidate(rule: WorldHookFilterRule): { raw: string; cwd?: string } | null {
  const cwd = asNonEmpty(rule.config.cwd);
  const args = Array.isArray(rule.config.args) ? rule.config.args : [];
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim();
    if (trimmed && SCRIPT_EXTENSIONS.has(path.extname(trimmed).toLowerCase())) {
      return { raw: trimmed, ...(cwd ? { cwd } : {}) };
    }
  }
  const cmd = asNonEmpty(rule.config.command);
  if (cmd && SCRIPT_EXTENSIONS.has(path.extname(cmd).toLowerCase())) {
    return { raw: cmd, ...(cwd ? { cwd } : {}) };
  }
  return null;
}

function resolveEditableRuleScriptPath(rule: WorldHookFilterRule): string {
  const candidate = findRawRegisteredScriptCandidate(rule);
  if (!candidate) {
    throw new FilterSourceError(
      400,
      "script_path_missing",
      `过滤器「${rule.name}」未注册可编辑的本地 JS/MJS/CJS 脚本路径。`,
    );
  }
  const { raw, cwd } = candidate;
  if (!isSafeScriptPath(raw) || hasParentTraversalSegment(raw)) {
    throw new FilterSourceError(
      400,
      "invalid_script_path",
      `过滤器「${rule.name}」的脚本路径包含非法字符或越权路径段。`,
    );
  }
  const ext = path.extname(raw).toLowerCase();
  if (!EDITABLE_SCRIPT_EXTENSIONS.has(ext)) {
    throw new FilterSourceError(
      400,
      "unsupported_script_extension",
      `仅支持在线编辑 .mjs、.js 或 .cjs 脚本（当前为 ${ext || "无扩展名"}）。`,
    );
  }
  const resolved = cwd && !path.isAbsolute(raw) ? path.resolve(cwd, raw) : path.resolve(raw);
  if (cwd && !path.isAbsolute(raw)) {
    const rel = path.relative(path.resolve(cwd), resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new FilterSourceError(400, "invalid_script_path", "脚本路径超出过滤器工作目录范围。");
    }
  }
  const registeredPath = resolveRuleScriptPath(rule);
  if (!registeredPath || path.resolve(registeredPath) !== resolved) {
    throw new FilterSourceError(
      404,
      "script_file_not_found",
      `过滤器「${rule.name}」绑定的本地脚本文件不存在或不可读。`,
    );
  }
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    const parentReal = fs.realpathSync(path.dirname(resolved));
    const targetReal = fs.realpathSync(resolved);
    const rel = path.relative(parentReal, targetReal);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new FilterSourceError(
        400,
        "symlink_escape_rejected",
        "拒绝访问指向父目录外部的符号链接脚本。",
      );
    }
  }
  if (!fs.statSync(resolved).isFile()) {
    throw new FilterSourceError(400, "script_not_file", "过滤器脚本路径不是有效普通文件。");
  }
  return resolved;
}

function lookupCommandRuleOrThrow(worldState: WorldState, name: string): WorldHookFilterRule {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new FilterSourceError(400, "invalid_filter_name", "过滤器名称不能为空。");
  }
  const rule = worldState.findInboundFilter(trimmed);
  if (!rule) {
    throw new FilterSourceError(
      404,
      "filter_not_found",
      `未找到名为「${trimmed}」的持久化过滤器规则。`,
    );
  }
  if (rule.kind !== "command") {
    throw new FilterSourceError(
      400,
      "filter_not_command",
      `过滤器「${rule.name}」类型为 ${rule.kind}，仅 command 脚本过滤器支持读写源码。`,
    );
  }
  return rule;
}

/** Reads the UTF-8 source code and metadata of a persisted `command` hook filter's registered script. */
export async function readFilterSource(
  deps: Pick<FilterSourceDeps, "worldState">,
  name: string,
): Promise<WorldFilterSourceRecord> {
  const rule = lookupCommandRuleOrThrow(deps.worldState, name);
  const scriptPath = resolveEditableRuleScriptPath(rule);
  const content = fs.readFileSync(scriptPath, "utf8");
  const sha256 = sha256Text(content);
  const active = deps.worldState.getActiveFilterRevision(rule.name);
  const latest = active ?? deps.worldState.listFilterRevisions(rule.name, 1)[0] ?? null;
  const stat = fs.statSync(scriptPath);
  return {
    name: rule.name,
    scriptPath,
    content,
    sha256,
    currentRevision: latest?.revision ?? 0,
    updatedAt: active?.createdAt ?? stat.mtime.toISOString(),
  };
}

/**
 * Validates syntax (`node --check`) on a temp file, atomically saves the edited source
 * to the rule's registered script path, records a new SQLite revision snapshot, and resets
 * the circuit breaker. Never modifies the file on disk if validation fails.
 */
export async function writeFilterSource(
  deps: FilterSourceDeps,
  name: string,
  content: string,
  note?: string,
): Promise<WriteFilterSourceResult> {
  if (typeof content !== "string") {
    throw new FilterSourceError(400, "invalid_source_content", "脚本内容 content 必须为字符串。");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_FILTER_SOURCE_BYTES) {
    throw new FilterSourceError(
      400,
      "filter_source_too_large",
      `过滤器脚本大小超过 ${Math.floor(MAX_FILTER_SOURCE_BYTES / 1024)} KB 上限。`,
    );
  }
  const rule = lookupCommandRuleOrThrow(deps.worldState, name);
  const scriptPath = resolveEditableRuleScriptPath(rule);
  const ext = path.extname(scriptPath).toLowerCase();
  const tmpCheckPath = path.join(
    path.dirname(scriptPath),
    `.world-syntax-check-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`,
  );

  try {
    fs.writeFileSync(tmpCheckPath, content, "utf8");
    const syntaxRes = await runNodeSyntaxCheck(tmpCheckPath);
    if (!syntaxRes.ok) {
      const cleaned = (syntaxRes.message ?? "语法检查失败")
        .split(tmpCheckPath)
        .join(path.basename(scriptPath))
        .slice(0, 600);
      throw new FilterSourceError(
        400,
        "filter_syntax_error",
        `脚本语法检查未通过，已放弃保存：${cleaned}`,
      );
    }
  } finally {
    try {
      if (fs.existsSync(tmpCheckPath)) fs.unlinkSync(tmpCheckPath);
    } catch {
      // ignore temp cleanup failure
    }
  }

  atomicWriteScriptFile(scriptPath, content);
  const sha256 = sha256Text(content);
  const revision = deps.worldState.recordFilterRevision({
    ruleName: rule.name,
    direction: rule.direction,
    contentSha256: sha256,
    sourceCode: content,
    sourcePath: scriptPath,
    note: note?.trim() || "local",
    status: "active",
  });
  deps.circuitBreaker?.reset(rule.name);
  deps.rehydrateFilters?.();
  deps.reportActivity?.({
    kind: "action",
    status: "ok",
    ...(rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
    summary: `已更新过滤器「${rule.name}」本地脚本源码（rev #${revision.revision}）`,
    detail: path.basename(scriptPath),
  });

  return {
    name: rule.name,
    scriptPath,
    content,
    sha256,
    currentRevision: revision.revision,
    updatedAt: revision.createdAt,
    revision,
  };
}
