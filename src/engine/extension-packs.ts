/**
 * Bundled Curated World Extension Packs & 1-Step `capabilities` Introspection (C15).
 *
 * Strict L4 DAG rule: imports ONLY `node:*`, `../shared/vocabulary.js`,
 * `../capabilities/index.js`, `./extension-packages.js`, `./extension-restricted-host.js`,
 * `./extension-manager.js`, and `./runtime-bridge.js`. Zero circular imports, zero external runtime dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getPlatformManifest,
  platformSupportsCommandMenuSync,
  platformSupportsInteractiveButtons,
} from "../capabilities/index.js";
import type {
  WorldExtensionCapabilitiesReport,
  WorldExtensionPackInfo,
  WorldExtensionPlatformActionMatrix,
  WorldExtensionRecord,
  WorldPlatform,
} from "../shared/vocabulary.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { listPackageSourceFiles, readPackageSourceFile } from "./extension-packages.js";
import { probeRestrictedIsolationInfo } from "./extension-restricted-host.js";
import { WorldControllerError } from "./runtime-bridge.js";

export type CuratedExtensionPackDef = Omit<WorldExtensionPackInfo, "installed" | "enabled">;

export interface InstallCuratedPackResult {
  ok: true;
  alreadyInstalled: boolean;
  extension: WorldExtensionRecord;
  pack: WorldExtensionPackInfo;
}

export interface BuildExtensionCapabilitiesArgs {
  extMgr: WorldExtensionManager;
  listAccounts?: () => Array<{ platform: WorldPlatform; status?: string; connected?: boolean }>;
  inspectPlatformActions?: (platform: WorldPlatform) => string[];
}

const CAPABILITY_PLATFORMS_ORDER: readonly WorldPlatform[] = [
  "feishu",
  "discord",
  "telegram",
  "qq",
  "wechat",
  "github",
];

export const EXTENSION_COLD_START_RECOMMENDATION =
  '优先先看 curatedPacks，若 3 秒一键 install_pack 或微调配置与按群启停策略（scopePolicy / set_scope_policy）即可满足则勿重造轮子；长尾个性需求再通过 save_package 创建分层包（静态模板统一使用 ctx.template 避免 node:fs），并用 steps + mockSessionText + mockAttachment 完成多步试跑。受限模式运行在 Node --permission 底层硬隔离 Worker 中，跨机分享优先使用隐私剥离的 export_bundle / inspect_import / import_bundle 闭环。用户用自然语言请求已安装扩展能力时，直接调用 world_extension(action="run", commandText="/...", deliver=true) 按真实身份代执行，勿自行编造替代。';

/** First-party bundled curated packs shipped under `examples/extensions/`. */
export const CURATED_EXTENSION_PACKS: readonly CuratedExtensionPackDef[] = [
  {
    id: "group-digest",
    name: "group-digest",
    title: "群聊梳理与分析",
    description:
      "群聊梳理与分析 — 0 Token 统计 + 隔离提炼 + JSON/MD/HTML 解耦视图 + 交互按钮",
    packageKind: "directory",
    category: "productivity",
    tags: ["digest", "summary", "html", "buttons", "schedule"],
    commands: ["/群梳理", "/digest", "/summary"],
    hooks: ["onCommand", "onEvent", "onSchedule"],
    highlights: [
      "0 Token 纯 JS 统计与最少消息阈值门控",
      "隔离 Agent 提炼核心议题、结论与待办事项",
      "JSON/MD 数据与多主题 HTML 视图解耦沉淀",
      "支持原生交互按钮切换视图与每日定时梳理",
    ],
  },
  {
    id: "feed-catcher",
    name: "feed-catcher",
    title: "多源链接与资讯捕手",
    description:
      "多源链接与资讯捕手 — 免 @ 识别 URL + RSS 订阅 + 跨群 0 Token 去重缓存 + 知识库沉淀",
    packageKind: "directory",
    category: "curation",
    tags: ["rss", "url", "digest", "cache", "knowledge"],
    commands: ["/订阅", "/feed", "/rss"],
    hooks: ["onEvent", "onCommand", "onSchedule"],
    highlights: [
      "免 @ 自动捕获群内链接并生成省流摘要卡片",
      "支持 RSS/Atom 订阅源增删查与定时拉取",
      "跨群 0 Token URL 去重缓存避免重复消耗",
      "自动沉淀结构化群知识库数据文件",
    ],
  },
  {
    id: "room-sense",
    name: "room-sense",
    title: "AI 读空气",
    description:
      "AI 读空气氛围感知 — 静默时段与冷却 0 Token 门控 + NO_REPLY/贴表情/简短干货三路响应",
    packageKind: "directory",
    category: "engagement",
    tags: ["ambient", "reaction", "quiet-hours", "cooldown"],
    commands: ["/读空气", "/sense"],
    hooks: ["onEvent", "onCommand"],
    highlights: [
      "夜间免打扰时段与同群冷却 0 Token 确定性门控",
      "支持 /读空气 status | mute | resume 即时控制",
      "隔离 Agent 三路响应：NO_REPLY / 贴表情 / 简短干货",
    ],
  },
  {
    id: "point-checkin",
    name: "point-checkin",
    title: "每日群签到与积分榜",
    description: "每日群签到与积分榜 — /签到 /积分 /排行 + 隔离 KV 0 Token 秒回",
    packageKind: "single_file",
    category: "engagement",
    tags: ["checkin", "points", "leaderboard", "zero-token"],
    commands: ["/签到", "/积分", "/排行"],
    hooks: ["onCommand"],
    highlights: [
      "单文件 0 Token 秒回 /签到、/积分、/排行 指令",
      "同一自然日防重复签到并累计连续签到天数",
      "按群空间隔离存储于 SQLite KV 持久化积分榜",
    ],
  },
];

const RUNTIME_HOOKS_CATALOG: WorldExtensionCapabilitiesReport["hooks"] = [
  {
    name: "onEvent",
    stage: "1-2: pre_gate",
    description:
      "入站原始事件钩子（消息/入群/退群/撤回/表情/wext: 交互按钮 event.kind==='interaction' && event.subType==='button'）；按 manifest.priority 升序执行（默认 100），支持 observe: true 旁路观察不短路下游。",
  },
  {
    name: "onCommand",
    stage: "1: pre_gate_command",
    description:
      "统一斜杠指令钩子（命中 manifest.commands 声明的主命令或别名时触发，适合 0 Token 直回或触发隔离会话）；不可覆盖系统保留指令。",
  },
  {
    name: "onBeforeAgent",
    stage: "3: before_agent",
    description:
      "通过绑定/提及门控后、进入主 AI 会话前的钩子；按 priority 升序执行，支持 observe: true 旁路与链式 modify 改写输入文本。",
  },
  {
    name: "onBeforeSend",
    stage: "4: before_send",
    description:
      "出站回复前严格 fail-closed 钩子（脱敏/草稿拦截/格式改写）；任意异常或超时自动 drop 阻断外发防泄密。",
  },
  {
    name: "onAfterSend",
    stage: "5: after_send",
    description: "出站消息成功投递后的异步观察钩子（fire-and-forget，适合统计审计与后置联动）。",
  },
  {
    name: "onSchedule",
    stage: "6: schedule",
    description:
      "定时任务钩子（manifest.schedules 支持 intervalMs 或 cron 表达式，常配合 ctx.scopes() 与 ctx.send() 主动巡检播报）。",
  },
];

const CTX_PRIMITIVES_CATALOG: WorldExtensionCapabilitiesReport["ctxPrimitives"] = [
  {
    name: "ctx.reply",
    signature: "ctx.reply(text | { text, markdown?, replyToOrigin?, updateOrigin?, reason?, files?, buttons? })",
    description:
      "0 Token 即时回复触发空间；支持 dataFile 附件、wext: 原生交互按钮，以及按钮点击时 updateOrigin: true 原地更新卡片/消息。",
  },
  {
    name: "ctx.downloadAttachment",
    signature: "ctx.downloadAttachment(att)",
    description:
      "按需懒加载下载入站多模态附件（图片/语音/文件）至本机缓存，返回 localPath/mimeType/size（dry_run 支持 mockAttachment）。",
  },
  {
    name: "ctx.send",
    signature: "ctx.send(scopeKey, text | { text, markdown?, files? })",
    description: "主动向指定 scopeKey 发送文本或附件（dry_run 中记录日志且无副作用）。",
  },
  {
    name: "ctx.history",
    signature: "ctx.history(scopeKey?, { hours?, limit? })",
    description: "读取本机留存的近期聊天记录（默认当前空间，支持 hours 时间窗与 limit 上限）。",
  },
  {
    name: "ctx.action",
    signature: "ctx.action(scopeKey, actionName, args?)",
    description: "调用在线平台真实原子动作（如 reaction.add、message.edit；restricted 模式下禁止）。",
  },
  {
    name: "ctx.session.run",
    signature: "ctx.session.run({ prompt, skill?, isolate?: true, json?, timeoutMs? })",
    description:
      "拉起隔离 Agent 执行归纳分析（自动注入包内 SKILL.md，不污染主会话；json: true 自动剥离围栏解析结构化 JSON 并自动容错重试 1 次，运行期提供 👀 进度反馈与 /stop 中止；dry_run 支持 mockSessionText）。",
  },
  {
    name: "ctx.session.handoff",
    signature: "ctx.session.handoff(prompt, reason?)",
    description: "将定制提示词直接转交给当前空间已绑定的主 AI 会话处理。",
  },
  {
    name: "ctx.kv.get/set/del/list/incr",
    signature:
      "ctx.kv.get(key, scope?) / set(key, val, scope?) / del(key, scope?) / list(prefix?, scope?) / incr(key, delta?, scope?) -> Promise<number>",
    description: "按扩展与空间隔离的 SQLite KV 存储（含原子自增 incr 直接返回新数值 number；dry_run 中为独立内存态）。",
  },
  {
    name: "ctx.config.get",
    signature: "ctx.config.get(key?)",
    description: "读取合并后的生效配置（configSchema 默认值 → '*' 全局配置 → 当前 scopeKey 覆盖）。",
  },
  {
    name: "ctx.files.read/write/list/url",
    signature: "ctx.files.read(rel) / write(rel, data) / list(prefix?) / url(rel)",
    description: "读写扩展受控 data/ 目录文件（JSON/MD/HTML/CSV 等）并生成安全下载 URL（HTML 强制 script-src 'none'）。",
  },
  {
    name: "ctx.template",
    signature: "ctx.template(relPath)",
    description:
      "只读读取包内 templates/* 静态模板（无需导入 node:fs，天然兼容 Node --permission 受限硬隔离 Worker 与静态安全预检；越界路径将被拒绝）。",
  },
  {
    name: "ctx.scopes",
    signature: "ctx.scopes(filter?: { platform?, enabledOnly? })",
    description: "列出已知的已绑定/已发现聊天空间及在线状态，便于定时任务批量遍历。",
  },
  {
    name: "ctx.ask",
    signature: "ctx.ask({ question, options, scopeKey? })",
    description: "发送 2–4 选 1 交互决策卡（飞书/Discord/Telegram 原生按钮，其余平台编号回退）。",
  },
  {
    name: "ctx.waitNextMessage",
    signature: "ctx.waitNextMessage({ timeoutMs?, scopeKey?, senderId? })",
    description: "挂起多步指令等待该用户下一条消息，不阻塞其他群友或会话。",
  },
  {
    name: "ctx.fetch",
    signature: "ctx.fetch(url, init?)",
    description:
      "发起出站 HTTP 请求（restricted 模式运行于 Node --permission 硬隔离 Worker，直接拦截外网并抛出 EXTENSION_RESTRICTED_NETWORK）。",
  },
  {
    name: "ctx.log",
    signature: "ctx.log(...args)",
    description: "写入结构化诊断日志，自动捕获至 dry_run 返回值与运行时 logs 环形缓冲。",
  },
];

const DECISION_ACTIONS_CATALOG: WorldExtensionCapabilitiesReport["decisionActions"] = [
  { action: "next", description: "继续交由下一优先级扩展或默认管线处理。" },
  { action: "modify", description: "改写入站或出站文本（textOverride / markdown）并继续向后流转。" },
  { action: "reply", description: "直接 0 Token 回复当前空间（支持 files 与 buttons）并短路后续主会话。" },
  { action: "handoff", description: "将定制 prompt 转交给已绑定的主 AI 会话继续处理。" },
  { action: "drop", description: "静默丢弃事件或拦截出站消息（0 Token、不回复）。" },
  { action: "defer", description: "延迟 delayMs 毫秒后再重新投递处理。" },
];

/** Safely locates bundled `examples/extensions` whether running from `src/` or bundled `dist/index.js`. */
export function resolveCuratedPacksDir(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  let cursor = currentDir;
  for (let depth = 1; depth <= 3; depth += 1) {
    cursor = path.resolve(cursor, "..");
    candidates.push(path.join(cursor, "examples", "extensions"));
  }
  candidates.push(path.resolve(process.cwd(), "examples", "extensions"));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // continue checking fallback depth
    }
  }
  return null;
}

function toPackInfo(
  def: CuratedExtensionPackDef,
  installedExt?: WorldExtensionRecord,
): WorldExtensionPackInfo {
  return {
    ...def,
    tags: [...def.tags],
    commands: [...def.commands],
    hooks: [...def.hooks],
    highlights: [...def.highlights],
    installed: Boolean(installedExt),
    ...(installedExt ? { enabled: installedExt.enabled } : {}),
  };
}

/** Lists all bundled curated packs cross-referenced with currently installed extensions. */
export function listCuratedPacks(extMgr: WorldExtensionManager): WorldExtensionPackInfo[] {
  const installedByName = new Map(extMgr.listExtensions().map((ext) => [ext.name, ext]));
  return CURATED_EXTENSION_PACKS.map((def) => toPackInfo(def, installedByName.get(def.name)));
}

function readDirectoryPackAssets(
  packsDir: string,
  packDef: CuratedExtensionPackDef,
): {
  manifest: Record<string, unknown>;
  entrySource: string;
  skillMd?: string;
  files: Record<string, string>;
} {
  const packDir = path.join(packsDir, packDef.id);
  if (!fs.existsSync(packDir) || !fs.statSync(packDir).isDirectory()) {
    throw new WorldControllerError(
      404,
      "curated_pack_assets_missing",
      `内置精选包「${packDef.id}」的源码目录不存在：${packDir}`,
    );
  }
  const manifestRaw = readPackageSourceFile(packDir, "manifest.json").content;
  const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
  const entryRel =
    typeof manifest.entry === "string" && manifest.entry.trim()
      ? manifest.entry.trim()
      : "index.mjs";
  const entrySource = readPackageSourceFile(packDir, entryRel).content;
  const skillPath = path.join(packDir, "SKILL.md");
  const skillMd =
    fs.existsSync(skillPath) && fs.statSync(skillPath).isFile()
      ? fs.readFileSync(skillPath, "utf8")
      : undefined;

  const files: Record<string, string> = {};
  for (const item of listPackageSourceFiles(packDir)) {
    if (item.relPath === "manifest.json" || item.relPath === entryRel || item.relPath === "SKILL.md") {
      continue;
    }
    files[item.relPath] = readPackageSourceFile(packDir, item.relPath).content;
  }
  return {
    manifest,
    entrySource,
    ...(skillMd !== undefined ? { skillMd } : {}),
    files,
  };
}

/** Installs a first-party curated extension pack idempotently into the World Extension Runtime. */
export async function installCuratedPack(
  extMgr: WorldExtensionManager,
  packId: string,
  opts?: { scopeKey?: string; overwrite?: boolean },
): Promise<InstallCuratedPackResult> {
  const needle = typeof packId === "string" ? packId.trim() : "";
  const packDef = CURATED_EXTENSION_PACKS.find((p) => p.id === needle || p.name === needle);
  if (!packDef) {
    const known = CURATED_EXTENSION_PACKS.map((p) => p.id).join(", ");
    throw new WorldControllerError(
      404,
      "curated_pack_not_found",
      `未找到内置精选包「${needle}」（可选：${known}）。`,
    );
  }

  const existing = extMgr.findExtension(packDef.name);
  if (existing && !opts?.overwrite) {
    return {
      ok: true,
      alreadyInstalled: true,
      extension: existing,
      pack: toPackInfo(packDef, existing),
    };
  }

  const packsDir = resolveCuratedPacksDir();
  if (!packsDir) {
    throw new WorldControllerError(
      500,
      "curated_packs_dir_unavailable",
      "未找到内置精选包目录（examples/extensions），请检查插件安装完整性。",
    );
  }

  const scopeKey = opts?.scopeKey?.trim() || "*";
  const note = `install_pack:${packDef.id}`;

  if (packDef.packageKind === "directory") {
    const assets = readDirectoryPackAssets(packsDir, packDef);
    const saved = await extMgr.saveDirectoryPackage({
      name: packDef.name,
      manifest: assets.manifest,
      entrySource: assets.entrySource,
      ...(assets.skillMd !== undefined ? { skillMd: assets.skillMd } : {}),
      files: assets.files,
      scopeKey,
      enabled: true,
      source: "template",
      note,
    });
    return {
      ok: true,
      alreadyInstalled: false,
      extension: saved.extension,
      pack: toPackInfo(packDef, saved.extension),
    };
  }

  const filePath = path.join(packsDir, `${packDef.id}.mjs`);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new WorldControllerError(
      404,
      "curated_pack_assets_missing",
      `内置精选包「${packDef.id}」的源码文件不存在：${filePath}`,
    );
  }
  const sourceCode = fs.readFileSync(filePath, "utf8");
  const saved = await extMgr.saveExtensionSource({
    name: packDef.name,
    sourceCode,
    scopeKey,
    enabled: true,
    source: "template",
    note,
  });
  return {
    ok: true,
    alreadyInstalled: false,
    extension: saved.extension,
    pack: toPackInfo(packDef, saved.extension),
  };
}

function defaultPlatformActions(platform: WorldPlatform): string[] {
  const manifest = getPlatformManifest(platform);
  return [
    ...new Set([
      ...manifest.requiredActions,
      ...manifest.optionalActions,
      ...manifest.platformSpecificActions,
    ]),
  ];
}

function isAccountOnline(acc: { status?: string; connected?: boolean }): boolean {
  if (acc.connected === true) return true;
  const s = acc.status?.trim().toLowerCase();
  return s === "connected" || s === "online";
}

/**
 * Builds the 1-step (< 5ms) extension runtime capabilities report covering lifecycle hooks,
 * flat `ctx` primitives, decision actions, reserved commands, per-platform action matrix,
 * bundled curated packs, and installed extensions.
 */
export function buildExtensionCapabilitiesReport(
  args: BuildExtensionCapabilitiesArgs,
): WorldExtensionCapabilitiesReport {
  const { extMgr, listAccounts, inspectPlatformActions } = args;
  const accounts = listAccounts ? listAccounts() : [];
  const onlineByPlatform = new Map<WorldPlatform, number>();
  for (const acc of accounts) {
    if (isAccountOnline(acc)) {
      onlineByPlatform.set(acc.platform, (onlineByPlatform.get(acc.platform) ?? 0) + 1);
    }
  }

  const platforms: WorldExtensionPlatformActionMatrix[] = CAPABILITY_PLATFORMS_ORDER.map(
    (platform) => ({
      platform,
      onlineAccounts: onlineByPlatform.get(platform) ?? 0,
      nativeButtons: platformSupportsInteractiveButtons(platform),
      commandMenuSync: platformSupportsCommandMenuSync(platform),
      actions: inspectPlatformActions
        ? [...inspectPlatformActions(platform)]
        : defaultPlatformActions(platform),
    }),
  );

  const reservedCommands = [
    ...new Set(
      extMgr
        .getCommandRegistry()
        .listCommands()
        .filter((cmd) => cmd.source === "builtin" || cmd.reserved === true)
        .map((cmd) => `/${cmd.name.replace(/^\/+/, "")}`),
    ),
  ];

  const extensions = extMgr.listExtensions();
  const installedByName = new Map(extensions.map((ext) => [ext.name, ext]));
  const curatedPacks = CURATED_EXTENSION_PACKS.map((def) =>
    toPackInfo(def, installedByName.get(def.name)),
  );

  const installedExtensions = extensions.map((ext) => ({
    name: ext.name,
    title: ext.title,
    packageKind: ext.packageKind ?? ("single_file" as const),
    enabled: ext.enabled,
    status: ext.status,
    scopeKey: ext.scopeKey,
    ...(ext.scopePolicy ? { scopePolicy: ext.scopePolicy } : {}),
    priority:
      typeof ext.manifest.priority === "number" && Number.isFinite(ext.manifest.priority)
        ? ext.manifest.priority
        : 100,
    observe: ext.manifest.observe === true,
    commands: (ext.manifest.commands ?? []).map((c) => `/${c.name.replace(/^\/+/, "")}`),
    hooks: [...ext.manifest.hooks],
  }));

  return {
    runtimeVersion: "world-ext-v2",
    hooks: RUNTIME_HOOKS_CATALOG.map((h) => ({ ...h })),
    ctxPrimitives: CTX_PRIMITIVES_CATALOG.map((p) => ({ ...p })),
    decisionActions: DECISION_ACTIONS_CATALOG.map((d) => ({ ...d })),
    reservedCommands,
    platforms,
    curatedPacks,
    installedExtensions,
    coldStartRecommendation: EXTENSION_COLD_START_RECOMMENDATION,
    restrictedIsolation: probeRestrictedIsolationInfo(),
  };
}
