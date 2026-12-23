/**
 * Pure presentation metadata, starter template fallbacks, scope matchers,
 * and formatting helpers for World Extensions & Slash Commands UI.
 */
import type {
  WorldCommandPermission,
  WorldExtensionDataFileInfo,
  WorldExtensionDecision,
  WorldExtensionHookName,
  WorldExtensionImportCapabilities,
  WorldExtensionImportInspection,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionStatus,
  WorldExtensionSecuritySeverity,
  WorldExtensionTemplateInfo,
  WorldRegisteredCommandInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { friendlyWorldError } from "../../api-meta";

export const DEFAULT_WORLD_EXTENSION_TEMPLATES: readonly WorldExtensionTemplateInfo[] = [
  {
    id: "checkin",
    name: "group-checkin",
    title: "签到积分指令",
    description: "提供 /签到、/积分、/排行 指令，免 @ 秒回不消耗大模型。",
    hooks: ["onCommand"],
    sampleTrigger: "/签到",
  },
  {
    id: "keyword-reply",
    name: "keyword-reply",
    title: "关键词秒回",
    description: "命中群内常用关键词时直接回复固定答案，0 Token 消耗。",
    hooks: ["onEvent"],
    sampleTrigger: "文档在哪",
  },
  {
    id: "welcome",
    name: "member-welcome",
    title: "新人入群欢迎",
    description: "检测到新成员入群通知时自动发送欢迎词与群规提示。",
    hooks: ["onEvent"],
    sampleTrigger: "新人入群通知",
  },
  {
    id: "group-digest",
    name: "group-digest",
    title: "定时群聊摘要",
    description: "按计划检查近期群消息，有新讨论时自动转交 AI 生成摘要。",
    hooks: ["onSchedule"],
    sampleTrigger: "定时触发",
  },
];

export function resolveEffectiveExtensionTemplates(
  remote?: readonly WorldExtensionTemplateInfo[],
): readonly WorldExtensionTemplateInfo[] {
  return Array.isArray(remote) && remote.length > 0 ? remote : DEFAULT_WORLD_EXTENSION_TEMPLATES;
}

export const EXTENSION_HOOK_LABELS: Readonly<Record<WorldExtensionHookName, string>> = {
  onEvent: "事件监听",
  onCommand: "斜杠指令",
  onBeforeAgent: "唤醒前处理",
  onBeforeSend: "出站改写",
  onAfterSend: "发送后回调",
  onSchedule: "定时任务",
};

export const COMMAND_PERMISSION_LABELS: Readonly<Record<WorldCommandPermission, string>> = {
  anyone: "所有人",
  trusted_owner: "可信主人",
  private_only: "仅私聊",
};

export const EXT_REVISION_STATUS_META: Readonly<
  Record<WorldExtensionRevisionStatus, { label: string; short: string; tone: "success" | "neutral" | "danger" }>
> = {
  active: { label: "当前", short: "当前", tone: "success" },
  history: { label: "历史", short: "历史", tone: "neutral" },
  tripped: { label: "已熔断（连续报错 3 次）", short: "已熔断", tone: "danger" },
};

/** Checks whether a scope pattern (`*`, prefix wildcard `feishu/*`, or exact key) matches `scopeKey`. */
export function matchesExtensionScope(pattern: string, scopeKey: string): boolean {
  const pat = pattern.trim();
  if (!pat || pat === "*") return true;
  if (pat === scopeKey) return true;
  if (pat.endsWith("*")) {
    return scopeKey.startsWith(pat.slice(0, -1));
  }
  return false;
}

/** Filters enabled extension commands that apply to a given chat scope. */
export function filterScopeExtensionCommands(
  commands: readonly WorldRegisteredCommandInfo[] | undefined,
  scopeKey: string,
): WorldRegisteredCommandInfo[] {
  if (!Array.isArray(commands) || !scopeKey) return [];
  return commands.filter(
    (cmd) => cmd.source === "extension" && matchesExtensionScope(cmd.scopeKey, scopeKey),
  );
}

/** Formats concise command trigger preview (e.g. `/签到 · /积分 · /排行`). */
export function formatCommandPreview(
  commands: readonly WorldRegisteredCommandInfo[],
  maxItems = 5,
): string {
  const shown = commands.slice(0, maxItems).map((c) => `/${c.name}`);
  const suffix = commands.length > maxItems ? ` 等 ${commands.length} 条` : "";
  return `${shown.join(" · ")}${suffix}`;
}

/** Formats concise factual status (tone + Chinese label) for an extension row. */
export function resolveExtensionStatus(
  ext: WorldExtensionRecord,
): { label: string; tone: "success" | "neutral" | "danger" } {
  if (ext.status === "tripped") return { label: "已熔断", tone: "danger" };
  if (ext.status === "error") return { label: "加载异常", tone: "danger" };
  if (!ext.enabled || ext.status === "disabled") return { label: "停用", tone: "neutral" };
  return { label: "启用", tone: "success" };
}

/** Formats human-readable trigger summary for an extension table cell. */
export function formatExtensionTriggers(ext: WorldExtensionRecord): string {
  const parts: string[] = [];
  const cmds = ext.manifest?.commands ?? [];
  if (cmds.length > 0) {
    const names = cmds.slice(0, 3).map((c) => `/${c.name}`);
    parts.push(cmds.length > 3 ? `${names.join(" ")} +${cmds.length - 3}` : names.join(" "));
  }
  const hooks = ext.manifest?.hooks ?? [];
  for (const h of hooks) {
    if (h === "onCommand" && cmds.length > 0) continue;
    const label = EXTENSION_HOOK_LABELS[h] ?? h;
    if (!parts.includes(label)) parts.push(label);
  }
  return parts.length > 0 ? parts.join(" · ") : "事件监听";
}

/** Formats revision dropdown option label (`rev #2 · v2.0.0 · 当前`). */
export function formatExtensionRevisionOption(rev: WorldExtensionRevisionRecord): string {
  const meta = EXT_REVISION_STATUS_META[rev.status] ?? EXT_REVISION_STATUS_META.history;
  const ver = rev.version ? ` · v${rev.version}` : "";
  return `rev #${rev.revision}${ver} · ${meta.short}`;
}

/** Formats timestamp (`YYYY-MM-DD HH:mm`) safely for revision and KV views. */
export function formatExtensionTimestamp(raw?: string): string {
  if (!raw) return "";
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

/** Formats revision row subtitle combining changelog note, changed files, source origin, and timestamp. */
export function formatExtensionRevisionDescription(rev: WorldExtensionRevisionRecord): string {
  const sourceLabels: Record<string, string> = {
    local: "本地保存",
    ai: "AI 更新",
    rollback: "回滚恢复",
    template: "模板创建",
  };
  const sourceLabel = sourceLabels[rev.source] ?? rev.source;
  const rawNote = rev.note?.trim() || "";
  const note = rawNote === "reload" ? "热重载同步" : rawNote;
  const changed =
    rev.changedFiles && rev.changedFiles.length > 0
      ? `变更 ${rev.changedFiles.length} 文件（${rev.changedFiles.slice(0, 3).join("、")}${rev.changedFiles.length > 3 ? " 等" : ""}）`
      : "";
  const time = formatExtensionTimestamp(rev.createdAt);
  return [note, changed, sourceLabel, time].filter(Boolean).join(" · ");
}

export type ExtensionRevisionFileDiffStatus = "added" | "modified" | "removed" | "unchanged";

export interface ExtensionRevisionFileDiffItem {
  relPath: string;
  status: ExtensionRevisionFileDiffStatus;
  before: string;
  after: string;
  addedLines: number;
  removedLines: number;
}

/** Detects syntax highlight language for `DiffViewer` from a package file relative path. */
export function detectExtensionDiffLanguage(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".css")) return "css";
  return "javascript";
}

function estimateLineDelta(before: string, after: string): { addedLines: number; removedLines: number } {
  if (before === after) return { addedLines: 0, removedLines: 0 };
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const aCounts = new Map<string, number>();
  for (const line of a) aCounts.set(line, (aCounts.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of b) {
    const left = aCounts.get(line) ?? 0;
    if (left > 0) {
      aCounts.set(line, left - 1);
      matched += 1;
    }
  }
  return { addedLines: Math.max(0, b.length - matched), removedLines: Math.max(0, a.length - matched) };
}

/** Computes per-file diffs across two extension revisions (supports multi-file directory packages and single-file fallback). */
export function computeExtensionRevisionFileDiffs(
  revA: WorldExtensionRevisionRecord | undefined,
  revB: WorldExtensionRevisionRecord,
  isSingleRevision = false,
): ExtensionRevisionFileDiffItem[] {
  const mapB: Record<string, string> =
    revB.files && Object.keys(revB.files).length > 0
      ? revB.files
      : { "index.mjs": revB.sourceCode };
  const mapA: Record<string, string> = isSingleRevision
    ? {}
    : revA?.files && Object.keys(revA.files).length > 0
      ? revA.files
      : revA
        ? { "index.mjs": revA.sourceCode }
        : {};

  const keys = [...new Set([...Object.keys(mapA), ...Object.keys(mapB)])].sort((a, b) =>
    a.localeCompare(b),
  );
  const items = keys.map((relPath) => {
    const hasA = Object.prototype.hasOwnProperty.call(mapA, relPath);
    const hasB = Object.prototype.hasOwnProperty.call(mapB, relPath);
    const before = hasA ? mapA[relPath]! : "";
    const after = hasB ? mapB[relPath]! : "";
    const status: ExtensionRevisionFileDiffStatus = !hasA
      ? "added"
      : !hasB
        ? "removed"
        : before === after
          ? "unchanged"
          : "modified";
    const { addedLines, removedLines } = estimateLineDelta(before, after);
    return { relPath, status, before, after, addedLines, removedLines };
  });
  return items.sort((a, b) => {
    const aChanged = a.status !== "unchanged" ? 0 : 1;
    const bChanged = b.status !== "unchanged" ? 0 : 1;
    return aChanged - bChanged || a.relPath.localeCompare(b.relPath);
  });
}

/** Maps a dry-run `WorldExtensionDecision` to a crisp Chinese label and status tone. */
export function resolveExtensionDecisionSummary(
  decision: WorldExtensionDecision,
): { label: string; tone: "success" | "attention" | "danger" | "neutral" } {
  switch (decision.action) {
    case "reply":
      return { label: "0 Token 秒回", tone: "success" };
    case "handoff":
      return { label: "转交 AI 处理", tone: "success" };
    case "modify":
      return { label: "改写正文", tone: "success" };
    case "drop":
      return { label: "拦截丢弃", tone: "danger" };
    case "defer":
      return { label: `暂缓 ${decision.delayMs}ms`, tone: "attention" };
    default:
      return { label: "继续后续链路", tone: "neutral" };
  }
}

/** Formats arbitrary KV values into compact single-line preview strings. */
export function formatKvValuePreview(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Extracts exact error message (preserving syntax/runtime diagnostics) with Chinese fallback. */
export function extractExactExtensionError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return friendlyWorldError(err, fallback);
}

/** Formats a byte count into a compact human-readable size label (`512 B`, `2.4 KB`, `1.2 MB`). */
export function formatExtensionFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const TEXT_PREVIEW_EXT_RE = /\.(md|markdown|json|jsonl|txt|log|csv|yml|yaml)$/i;

/** Returns true when an extension data file is safe and appropriate for inline text preview. */
export function isExtensionTextPreviewable(
  file: Pick<WorldExtensionDataFileInfo, "relPath" | "mimeType">,
): boolean {
  if (TEXT_PREVIEW_EXT_RE.test(file.relPath)) return true;
  const mime = (file.mimeType || "").toLowerCase();
  if (mime === "application/json" || mime === "application/x-ndjson") return true;
  return mime.startsWith("text/") && !mime.startsWith("text/html");
}

/** Splits comma- or newline-separated text into a clean trimmed `string[]`. */
export function parseStringListInput(raw: string): string[] {
  return raw
    .split(/[\r\n,，]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Serializes a `string_list` value into newline-separated editor text. */
export function formatStringListInput(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "").trim()).filter(Boolean).join("\n");
  }
  if (typeof value === "string") return value;
  return "";
}

/** Resolves header dot tone and Chinese summary label for a security inspection card. */
export function resolveImportStatusMeta(
  inspection: WorldExtensionImportInspection,
): { tone: "danger" | "attention" | "success"; label: string } {
  if (inspection.blocked) {
    return { tone: "danger", label: "已拦截（含高危代码，禁止导入）" };
  }
  const warnCount = inspection.findings.filter((f) => f.severity === "warn").length;
  if (warnCount > 0) {
    return { tone: "attention", label: `需留意（发现 ${warnCount} 项提醒）` };
  }
  return { tone: "success", label: "体检通过（未发现高危代码）" };
}

/** Maps a security finding severity to its native Penguin UI `Dot` tone. */
export function resolveFindingDotTone(
  severity: WorldExtensionSecuritySeverity,
): "danger" | "attention" | "neutral" {
  if (severity === "block") return "danger";
  if (severity === "warn") return "attention";
  return "neutral";
}

/** Extracts active capability declarations into concise Chinese badge labels. */
export function collectImportCapabilityLabels(
  caps: WorldExtensionImportCapabilities,
): string[] {
  const labels: string[] = [];
  if (caps.usesFetch) labels.push("外网请求");
  if (caps.usesAction) labels.push("平台动作");
  if (caps.usesSessionRun) labels.push("隔离 AI");
  if (caps.usesFs) labels.push("文件读取");
  if (caps.usesNetworkModules) labels.push("底层网络模块");
  if (caps.usesProcessModules) labels.push("系统进程模块");
  return labels;
}

/** Formats registered commands, hooks, and schedules from an import inspection. */
export function formatImportTriggers(
  inspection: Pick<WorldExtensionImportInspection, "commands" | "hooks" | "schedules">,
): string {
  const parts: string[] = [];
  if (inspection.commands.length > 0) {
    parts.push(inspection.commands.map((c) => (c.startsWith("/") ? c : `/${c}`)).join(" · "));
  }
  for (const h of inspection.hooks) {
    if (h === "onCommand" && inspection.commands.length > 0) continue;
    const label = EXTENSION_HOOK_LABELS[h] ?? h;
    if (!parts.includes(label)) parts.push(label);
  }
  if (inspection.schedules.length > 0 && !parts.includes("定时任务")) {
    parts.push(`定时 ${inspection.schedules.length} 项`);
  }
  return parts.join(" · ") || "无触发器";
}

/** Deduplicates scopes and orders bound scopes before discovered-only ones. */
export function sortScopesBoundFirst(scopes: readonly WorldScopeNode[]): WorldScopeNode[] {
  const seen = new Set<string>();
  const out: WorldScopeNode[] = [];
  for (const s of scopes) {
    if (!s.scopeKey || seen.has(s.scopeKey)) continue;
    seen.add(s.scopeKey);
    out.push(s);
  }
  return out.sort((a, b) => Number(Boolean(a.discovered)) - Number(Boolean(b.discovered)));
}

/** Encodes a binary `ArrayBuffer` into a Base64 string without stack-overflowing on large buffers. */
export function encodeArrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length))));
  }
  return btoa(chunks.join(""));
}
