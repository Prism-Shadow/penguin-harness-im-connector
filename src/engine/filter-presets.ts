/**
 * Zero-Code Filter Script Presets (`@penguinharness/world`).
 *
 * Keeps ZERO business rules hardcoded inside the World runtime engine:
 * - Command-based presets materialize clean, well-commented, user-editable `.mjs`
 *   scripts under `<dataRoot>/world-filters/<safeName>.mjs` and register them via
 *   the standard `world_inbound_filters` command protocol (stdin JSON -> stdout JSON).
 * - Built-in burst coalescing (`burst_debounce_3s`) registers the native `debounce`
 *   filter with zero subprocess overhead.
 */
import fs from "node:fs";
import path from "node:path";
import type { UpsertWorldInboundFilterInput } from "../storage/index.js";
import type {
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldInboundFilterKind,
} from "../shared/vocabulary.js";

export type WorldFilterPresetId =
  | "group_sample_30"
  | "burst_debounce_3s"
  | "outbound_redact_secrets"
  | "outbound_drop_drafts";

export interface WorldFilterPresetSummary {
  id: WorldFilterPresetId;
  direction: WorldHookFilterDirection;
  title: string;
  description: string;
  defaultName: string;
  sampleBehavior: string;
  kind: WorldInboundFilterKind;
}

interface WorldFilterPresetDefinition extends WorldFilterPresetSummary {
  onError?: WorldHookFilterOnError;
  defaultWindowMs?: number;
  buildScript?: () => string;
}

export const WORLD_FILTERS_DIRNAME = "world-filters";
export const BUILTIN_DEBOUNCE_SCRIPT_PATH = "(built-in debounce)";

function buildGroupSample30Script(): string {
  return `#!/usr/bin/env node
/**
 * Penguin World Inbound Filter Preset: 30% 概率群内插嘴 (group_sample_30)
 *
 * Protocol: stdin JSON (WorldInboundFilterContext) -> stdout JSON (WorldInboundFilterDecision)
 * You can freely edit SAMPLE_RATE or add custom sender/keyword rules below.
 */
const SAMPLE_RATE = 0.3;

async function readStdinJson() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim() ? JSON.parse(raw) : {};
}

const ctx = await readStdinJson();
if (ctx.mentioned === true) {
  process.stdout.write(JSON.stringify({ action: "dispatch", reason: "preset_mentioned" }));
} else if (Math.random() < SAMPLE_RATE) {
  process.stdout.write(JSON.stringify({ action: "dispatch", reason: "preset_sampled_30" }));
} else {
  process.stdout.write(JSON.stringify({ action: "drop", reason: "preset_sample_skip" }));
}
`;
}

function buildOutboundRedactSecretsScript(): string {
  return `#!/usr/bin/env node
/**
 * Penguin World Outbound Filter Preset: 内网 IP / 密钥自动打码 (outbound_redact_secrets)
 *
 * Protocol: stdin JSON (WorldOutboundFilterContext) -> stdout JSON (WorldOutboundFilterDecision)
 * Fail-closed (onError: "drop"): if this script fails, raw unredacted text is NEVER sent.
 */
const PRIVATE_IPV4_RE =
  /\\b(?:10\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)|172\\.(?:1[6-9]|2\\d|3[0-1])\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)|192\\.168\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d))\\b/g;

const SECRET_IP_MARKER_RE = /\\bSECRET_IP_[A-Za-z0-9_.-]+\\b/g;

const TOKEN_PATTERNS = [
  /\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b/g,
  /\\bgithub_pat_[A-Za-z0-9_]{20,}\\b/g,
  /\\bsk-(?:proj-|ant-api\\d+-)?[A-Za-z0-9_-]{16,}\\b/g,
  /\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b/g,
  /\\bAIza[0-9A-Za-z_-]{20,}\\b/g,
];

const BEARER_RE = /\\bBearer\\s+[A-Za-z0-9._~+/=-]{16,}\\b/gi;
const KV_SECRET_RE =
  /(\\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|password)\\b\\s*[:=]\\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi;

async function readStdinJson() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim() ? JSON.parse(raw) : {};
}

const ctx = await readStdinJson();
const original = typeof ctx.text === "string" ? ctx.text : "";
let redacted = original
  .replace(PRIVATE_IPV4_RE, "[已打码内网地址]")
  .replace(SECRET_IP_MARKER_RE, "[已打码内网地址]")
  .replace(BEARER_RE, "Bearer [已脱敏凭据]")
  .replace(KV_SECRET_RE, "$1[已脱敏凭据]$3");

for (const re of TOKEN_PATTERNS) {
  redacted = redacted.replace(re, "[已脱敏凭据]");
}

if (redacted !== original) {
  process.stdout.write(
    JSON.stringify({
      action: "send",
      textOverride: redacted,
      reason: "preset_redacted",
    }),
  );
} else {
  process.stdout.write(JSON.stringify({ action: "send", reason: "preset_clean" }));
}
`;
}

function buildOutboundDropDraftsScript(): string {
  return `#!/usr/bin/env node
/**
 * Penguin World Outbound Filter Preset: 草稿标记静默拦截 (outbound_drop_drafts)
 *
 * Protocol: stdin JSON (WorldOutboundFilterContext) -> stdout JSON (WorldOutboundFilterDecision)
 * Fail-closed (onError: "drop"): blocks any outbound text carrying internal draft markers.
 */
const DRAFT_MARKERS = ["[INTERNAL_DRAFT]", "[NO_SEND]", "[R22-SUPPRESS]"];

async function readStdinJson() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim() ? JSON.parse(raw) : {};
}

const ctx = await readStdinJson();
const text = typeof ctx.text === "string" ? ctx.text : "";
const upper = text.toUpperCase();
const matched = DRAFT_MARKERS.find((marker) => upper.includes(marker));

if (matched) {
  process.stdout.write(
    JSON.stringify({
      action: "drop",
      reason: \`preset_draft_blocked:\${matched}\`,
    }),
  );
} else {
  process.stdout.write(JSON.stringify({ action: "send", reason: "preset_draft_clean" }));
}
`;
}

const FILTER_PRESETS: ReadonlyArray<WorldFilterPresetDefinition> = [
  {
    id: "group_sample_30",
    direction: "inbound",
    title: "30% 概率群内插嘴",
    description: "群聊被 @ 时必回；普通未 @ 消息按 30% 概率抽样放行，其余静默丢弃（0 Token）。",
    defaultName: "preset-group-sample-30",
    sampleBehavior: "@机器人 -> dispatch；非 @ 群消息 -> 30% dispatch / 70% drop",
    kind: "command",
    onError: "drop",
    buildScript: buildGroupSample30Script,
  },
  {
    id: "burst_debounce_3s",
    direction: "inbound",
    title: "连发 3 秒防抖合批",
    description: "同一群/频道内 3 秒内连续发送的多条短消息自动合并为单次完整上下文再唤醒会话（原生零子进程开销）。",
    defaultName: "preset-burst-debounce-3s",
    sampleBehavior: "3000ms 内连发多条消息 -> 静默 defer 合批 -> 合并为单次 dispatch",
    kind: "debounce",
    defaultWindowMs: 3_000,
  },
  {
    id: "outbound_redact_secrets",
    direction: "outbound",
    title: "内网 IP / 密钥自动打码",
    description: "外发前自动识别私有 IPv4（10.x / 172.16-31.x / 192.168.x）、SECRET_IP_* 与常见 Token 并打码替换，脚本异常严格拦截（fail-closed）。",
    defaultName: "preset-outbound-redact",
    sampleBehavior: "192.168.1.42 / SECRET_IP_* -> [已打码内网地址]；API Token -> [已脱敏凭据]",
    kind: "command",
    onError: "drop",
    buildScript: buildOutboundRedactSecretsScript,
  },
  {
    id: "outbound_drop_drafts",
    direction: "outbound",
    title: "草稿标记静默拦截",
    description: "检测外发正文中包含 [INTERNAL_DRAFT]、[NO_SEND] 或 [R22-SUPPRESS] 时立即静默丢弃，防止草稿误发进群（fail-closed）。",
    defaultName: "preset-outbound-drop-drafts",
    sampleBehavior: "含 [INTERNAL_DRAFT] / [NO_SEND] / [R22-SUPPRESS] -> drop；其余 -> send",
    kind: "command",
    onError: "drop",
    buildScript: buildOutboundDropDraftsScript,
  },
];

const PRESET_BY_ID = new Map<string, WorldFilterPresetDefinition>(
  FILTER_PRESETS.map((preset) => [preset.id, preset]),
);

export function listWorldFilterPresets(): WorldFilterPresetSummary[] {
  return FILTER_PRESETS.map(
    ({ id, direction, title, description, defaultName, sampleBehavior, kind }) => ({
      id,
      direction,
      title,
      description,
      defaultName,
      sampleBehavior,
      kind,
    }),
  );
}

export function getWorldFilterPreset(presetId: string): WorldFilterPresetSummary | null {
  const found = PRESET_BY_ID.get(presetId.trim());
  if (!found) return null;
  const { id, direction, title, description, defaultName, sampleBehavior, kind } = found;
  return { id, direction, title, description, defaultName, sampleBehavior, kind };
}

export function sanitizeFilterPresetFilename(rawName: string, fallback: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

export interface MaterializeWorldFilterPresetInput {
  presetId: string;
  dataRoot: string;
  scopeKey: string;
  name?: string;
  enabled?: boolean;
  windowMs?: number;
}

export interface MaterializeWorldFilterPresetResult {
  preset: WorldFilterPresetSummary;
  ruleInput: UpsertWorldInboundFilterInput;
  scriptPath: string;
}

/**
 * Validates `presetId`, writes an editable `.mjs` script under `<dataRoot>/world-filters/<safeName>.mjs`
 * for command presets (or builds a native `debounce` config for `burst_debounce_3s`), and returns
 * the persistence payload ready for `worldState.upsertInboundFilter` / `controller.upsertPersistedFilter`.
 */
export function materializeWorldFilterPreset(
  input: MaterializeWorldFilterPresetInput,
): MaterializeWorldFilterPresetResult {
  const def = PRESET_BY_ID.get(input.presetId.trim());
  if (!def) {
    throw Object.assign(
      new Error(
        `未知的过滤器预设「${input.presetId}」（支持：${FILTER_PRESETS.map((p) => p.id).join("、")}）。`,
      ),
      { statusCode: 400, code: "unknown_filter_preset" },
    );
  }

  const scopeKey = input.scopeKey.trim();
  if (!scopeKey) {
    throw Object.assign(new Error("scopeKey 不能为空。"), {
      statusCode: 400,
      code: "invalid_scope_key",
    });
  }

  const ruleName = input.name?.trim() || def.defaultName;
  const enabled = input.enabled ?? true;
  const summary: WorldFilterPresetSummary = {
    id: def.id,
    direction: def.direction,
    title: def.title,
    description: def.description,
    defaultName: def.defaultName,
    sampleBehavior: def.sampleBehavior,
    kind: def.kind,
  };

  if (def.kind === "debounce") {
    const rawWindow = input.windowMs ?? def.defaultWindowMs ?? 3_000;
    const windowMs =
      typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0
        ? Math.max(100, Math.min(60_000, Math.floor(rawWindow)))
        : 3_000;
    return {
      preset: summary,
      scriptPath: BUILTIN_DEBOUNCE_SCRIPT_PATH,
      ruleInput: {
        name: ruleName,
        scopeKey,
        direction: def.direction,
        kind: "debounce",
        config: { windowMs, presetId: def.id },
        enabled,
      },
    };
  }

  const safeName = sanitizeFilterPresetFilename(ruleName, def.defaultName);
  const filtersDir = path.join(path.resolve(input.dataRoot), WORLD_FILTERS_DIRNAME);
  fs.mkdirSync(filtersDir, { recursive: true });
  const scriptPath = path.join(filtersDir, `${safeName}.mjs`);
  const scriptContent = def.buildScript!();
  fs.writeFileSync(scriptPath, scriptContent, { encoding: "utf8", mode: 0o755 });

  return {
    preset: summary,
    scriptPath,
    ruleInput: {
      name: ruleName,
      scopeKey,
      direction: def.direction,
      kind: "command",
      config: {
        command: process.execPath,
        args: [scriptPath],
        presetId: def.id,
        scriptPath,
      },
      ...(def.onError ? { onError: def.onError } : {}),
      enabled,
    },
  };
}
