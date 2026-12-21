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
