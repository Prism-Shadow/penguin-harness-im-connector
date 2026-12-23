/**
 * Zero-Execution Static Security Inspector for World Extension Bundles (C23).
 *
 * Runs `node --check` syntax validation, static AST/pattern threat scanning,
 * capability extraction, and reserved/existing command conflict checks without
 * ever importing or executing untrusted bundle code.
 *
 * Strict L4 DAG: imports ONLY `../shared/vocabulary.js`, `./command-registry.js`,
 * and `./extension-manager.js` (type-only).
 */
import type {
  WorldExtensionBundle,
  WorldExtensionCommandSpec,
  WorldExtensionImportCapabilities,
  WorldExtensionImportInspection,
  WorldExtensionSecurityFinding,
} from "../shared/vocabulary.js";
import { SYSTEM_RESERVED_COMMANDS } from "./command-registry.js";
import type { WorldExtensionManager } from "./extension-manager.js";

const FORBIDDEN_PROCESS_MODULES = new Set([
  "child_process",
  "worker_threads",
  "vm",
  "cluster",
  "inspector",
]);

const FORBIDDEN_NETWORK_MODULES = new Set([
  "dgram",
  "net",
  "tls",
  "http",
  "https",
  "http2",
]);

const PROCESS_ACCESS_RE =
  /\bprocess\s*(?:\.\s*(?:env|binding|dlopen|mainModule)\b|\[\s*["'`](?:env|binding|dlopen|mainModule)["'`]\s*\])/;
const DYNAMIC_EXEC_RE =
  /\beval\s*\(|(?:\bglobalThis|\bwindow|\bself)\s*\.\s*(?:eval|Function)\b|\bnew\s+Function\b|(?<![.\w$])Function\s*\(/;
const DIRECT_NETWORK_API_RE =
  /(?:\bglobalThis|\bwindow|\bself)\s*(?:\.\s*(?:fetch|WebSocket|EventSource)\b|\[\s*["'`](?:fetch|WebSocket|EventSource)["'`]\s*\])|\bnew\s+(?:(?:globalThis|window|self)\s*\.\s*)?(?:WebSocket|EventSource)\s*\(|(?<![.\w$])fetch\s*\(/;
const STATIC_QUOTED_LITERAL_RE = /^"(?:[^"\\]|\\.)*"$|^'(?:[^'\\]|\\.)*'$/;
const STATIC_SAFE_TEMPLATE_RE = /^`(?:[^`\\$]|\\.|\$(?!\{))*`$/;

function extractDynamicImportArgs(code: string): string[] {
  const args: string[] = [];
  const re = /(?<![.\w$])import\s*\(/g;
  let match = re.exec(code);
  while (match) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    if (depth === 0) args.push(code.slice(start, i - 1).trim());
    match = re.exec(code);
  }
  return args;
}

function hasForbiddenDynamicNodeImport(code: string): boolean {
  for (const arg of extractDynamicImportArgs(code)) {
    if (!arg) continue;
    if (/^["'`]\s*node:/i.test(arg)) return true;
    const isStaticLiteral = STATIC_QUOTED_LITERAL_RE.test(arg) || STATIC_SAFE_TEMPLATE_RE.test(arg);
    if (!isStaticLiteral) return true;
  }
  return false;
}

function collectModuleSpecifiers(code: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /(?:^|[^\w$])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"'\n]+)["']/gm,
    /\bimport\s*\(\s*["'`]([^"'`\n]+)["'`]\s*\)/g,
    /\brequire\s*\(\s*["'`]([^"'`\n]+)["'`]\s*\)/g,
    /\bgetBuiltinModule\s*\(\s*["'`]([^"'`\n]+)["'`]\s*\)/g,
  ];
  for (const re of patterns) {
    let m = re.exec(code);
    while (m) {
      if (m[1]) specs.add(m[1].trim());
      m = re.exec(code);
    }
  }
  return [...specs];
}

function scanScriptFileSecurity(
  file: string,
  code: string,
  capabilities: WorldExtensionImportCapabilities,
  findings: WorldExtensionSecurityFinding[],
): void {
  for (const spec of collectModuleSpecifiers(code)) {
    const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
    const rootMod = bare.split("/")[0]!;
    if (FORBIDDEN_PROCESS_MODULES.has(rootMod)) {
      capabilities.usesProcessModules = true;
      findings.push({ severity: "block", file, code: "forbidden_process_module", message: `禁止导入高危进程/执行模块「${spec}」。` });
      continue;
    }
    if (FORBIDDEN_NETWORK_MODULES.has(rootMod)) {
      capabilities.usesNetworkModules = true;
      findings.push({ severity: "block", file, code: "forbidden_network_module", message: `禁止绕过受控 ctx.fetch 直接导入底层网络模块「${spec}」。` });
      continue;
    }
    if (rootMod === "fs") {
      capabilities.usesFs = true;
      findings.push({
        severity: "warn",
        file,
        code: "direct_fs_import",
        message: "代码尝试直接导入文件系统模块 node:fs，建议改用受控的 ctx.files 或 ctx.template；在受限模式下将被底层权限引擎拦截。",
      });
    }
  }

  if (PROCESS_ACCESS_RE.test(code)) {
    capabilities.usesProcessModules = true;
    findings.push({
      severity: "block",
      file,
      code: "forbidden_process_access",
      message: "禁止直接读取 process.env / process.binding / process.dlopen / process.mainModule 等宿主敏感接口。",
    });
  }
  if (DYNAMIC_EXEC_RE.test(code)) {
    findings.push({
      severity: "block",
      file,
      code: "dynamic_code_execution",
      message: "禁止使用 eval() 或 Function() 动态执行任意代码。",
    });
  }
  if (hasForbiddenDynamicNodeImport(code)) {
    findings.push({
      severity: "block",
      file,
      code: "forbidden_dynamic_node_import",
      message: "禁止使用非静态字面量的动态 import(...) 或动态加载 node: 内置模块，以防绕过静态安全预检。",
    });
  }
  if (DIRECT_NETWORK_API_RE.test(code)) {
    capabilities.usesFetch = true;
    findings.push({
      severity: "warn",
      file,
      code: "direct_network_api",
      message: "代码直接调用了全局 fetch / WebSocket / EventSource，受限模式下将被底层直接拦截；建议在标准模式下改用受控的 ctx.fetch。",
    });
  }
  if (/\bctx\s*\.\s*fetch\b/.test(code)) capabilities.usesFetch = true;
  if (/\bctx\s*\.\s*action\b/.test(code)) capabilities.usesAction = true;
  if (/\bctx\s*\.\s*session\s*\.\s*run\b/.test(code)) capabilities.usesSessionRun = true;
}

const ASCII_SLASH_MENU_VERB_RE = /^[a-z0-9_-]{1,32}$/i;

/**
 * Returns non-blocking `warn` findings for commands that lack any ASCII menu verb/alias
 * compatible with Telegram (`[a-z0-9_]`) and Discord (`[a-z0-9_-]`) native `/` menus.
 */
export function collectNonAsciiCommandWarnings(
  commands?: readonly WorldExtensionCommandSpec[],
): WorldExtensionSecurityFinding[] {
  const warnings: WorldExtensionSecurityFinding[] = [];
  if (!Array.isArray(commands)) return warnings;
  for (const spec of commands) {
    const primary = typeof spec?.name === "string" ? spec.name.trim().replace(/^\/+/, "") : "";
    if (!primary) continue;
    const aliases = (spec.aliases ?? [])
      .map((a: string) => (typeof a === "string" ? a.trim().replace(/^\/+/, "") : ""))
      .filter(Boolean);
    const hasAsciiVerb =
      ASCII_SLASH_MENU_VERB_RE.test(primary) ||
      aliases.some((a: string) => ASCII_SLASH_MENU_VERB_RE.test(a));
    if (!hasAsciiVerb) {
      warnings.push({
        severity: "warn",
        file: "manifest.json",
        code: "non_ascii_command_no_alias",
        message: `指令 /${primary} 不含 ASCII 别名，将无法同步至 Telegram/Discord 原生 / 菜单，建议添加英文别名（如 aliases: ["daily"]）。`,
      });
    }
  }
  return warnings;
}

function inspectCommandConflicts(
  extMgr: WorldExtensionManager,
  bundle: WorldExtensionBundle,
  findings: WorldExtensionSecurityFinding[],
): { commands: string[]; conflictingCommands: string[] } {
  const existingCmds = new Map<string, string>();
  for (const cmd of extMgr.listCommands()) {
    if (cmd.source !== "extension" || cmd.extensionName === bundle.name) continue;
    existingCmds.set(cmd.name.toLowerCase(), cmd.extensionName ?? "other");
    for (const alias of cmd.aliases) existingCmds.set(alias.toLowerCase(), cmd.extensionName ?? "other");
  }

  const commands: string[] = [];
  const conflictingCommands = new Set<string>();
  const checkedVerbs = new Set<string>();

  for (const spec of bundle.manifest.commands ?? []) {
    const primary = spec.name.trim().replace(/^\/+/, "");
    if (primary) commands.push(`/${primary}`);
    const verbs = [primary, ...(spec.aliases ?? []).map((a) => a.trim().replace(/^\/+/, ""))].filter(Boolean);
    for (const verb of verbs) {
      const norm = verb.toLowerCase();
      if (checkedVerbs.has(norm)) continue;
      checkedVerbs.add(norm);
      if (SYSTEM_RESERVED_COMMANDS.has(norm)) {
        conflictingCommands.add(`/${norm}`);
        findings.push({ severity: "block", file: "manifest.json", code: "reserved_command_conflict", message: `指令 /${norm} 为系统保留控制指令，扩展禁止覆盖或劫持。` });
      } else if (existingCmds.has(norm)) {
        conflictingCommands.add(`/${norm}`);
        findings.push({ severity: "warn", file: "manifest.json", code: "command_conflict", message: `指令 /${norm} 与已安装扩展「${existingCmds.get(norm)}」冲突，请留意生效空间范围。` });
      }
    }
  }
  findings.push(...collectNonAsciiCommandWarnings(bundle.manifest.commands));
  return { commands, conflictingCommands: [...conflictingCommands] };
}

/**
 * Performs ZERO-execution syntax validation, static security scanning,
 * capability extraction, and command/name conflict checks for a bundle.
 */
export function inspectExtensionBundle(
  extMgr: WorldExtensionManager,
  bundle: WorldExtensionBundle,
): WorldExtensionImportInspection {
  const findings: WorldExtensionSecurityFinding[] = [];
  const capabilities: WorldExtensionImportCapabilities = {
    usesFetch: false,
    usesAction: false,
    usesSessionRun: false,
    usesFs: false,
    usesNetworkModules: false,
    usesProcessModules: false,
  };

  const files: Array<{ relPath: string; size: number; content: string }> = [];
  for (const relPath of Object.keys(bundle.files).sort()) {
    const content = bundle.files[relPath] ?? "";
    files.push({ relPath, size: Buffer.byteLength(content, "utf8"), content });
    if (!relPath.endsWith(".mjs") && !relPath.endsWith(".js")) continue;
    try {
      extMgr.validateExtensionSyntax(content, relPath);
    } catch (err) {
      findings.push({ severity: "block", file: relPath, code: "syntax_error", message: err instanceof Error ? err.message : String(err) });
    }
    scanScriptFileSecurity(relPath, content, capabilities, findings);
  }

  const conflictingExtension = extMgr.findExtension(bundle.name) !== null;
  if (conflictingExtension) {
    findings.push({ severity: "warn", file: "manifest.json", code: "extension_conflict", message: `本机已存在同名扩展「${bundle.name}」，导入时需确认覆盖。` });
  }
  const { commands, conflictingCommands } = inspectCommandConflicts(extMgr, bundle, findings);

  if (capabilities.usesFetch) findings.push({ severity: "info", file: "index.mjs", code: "cap_fetch", message: "扩展使用了外部网络请求（ctx.fetch），受限模式下默认禁止外网。" });
  if (capabilities.usesAction) findings.push({ severity: "info", file: "index.mjs", code: "cap_action", message: "扩展调用了平台动作接口（ctx.action），受限模式下默认拦截。" });
  if (capabilities.usesSessionRun) findings.push({ severity: "info", file: "index.mjs", code: "cap_session_run", message: "扩展调用了隔离 AI 会话能力（ctx.session.run）。" });

  const blocked = findings.some((f) => f.severity === "block");
  return {
    ok: !blocked,
    blocked,
    name: bundle.name,
    title: bundle.manifest.title || bundle.name,
    version: bundle.manifest.version || "1.0.0",
    description: bundle.manifest.description || "",
    packageKind: bundle.packageKind,
    ...(bundle.sourceUrl ? { sourceUrl: bundle.sourceUrl } : {}),
    sha256: bundle.sha256,
    hooks: [...bundle.manifest.hooks],
    commands,
    schedules: (bundle.manifest.schedules ?? []).map((s) => s.id),
    conflictingExtension,
    conflictingCommands,
    capabilities,
    findings,
    files,
    bundle,
  };
}
