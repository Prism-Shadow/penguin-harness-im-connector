/**
 * `penguin world [args...]` — standalone World CLI entrypoint with zero-config local
 * Penguin Server auto-discovery.
 *
 * Server URL resolution order:
 * 1. Explicit `--server <url>` CLI flag (highest priority)
 * 2. `PENGUIN_SERVER_URL` environment variable
 * 3. Automatic local Penguin Server discovery (probes `PENGUIN_WORLD_LOCAL_PORTS` or
 *    `[PORT, 7364, 7378]` via fast HTTP GET `/api/world/status` → `/api/world/runtime/status`
 *    → `/api/health`)
 *
 * Help invocations (`penguin world`, `--help`, `-h`, `help`, `<cmd> --help`) render
 * immediately offline without requiring a running server.
 *
 * Acyclic module layout (zero circular dependencies):
 * - `./http-client.ts`: shared types, option parsers, HTTP client, scope helpers
 * - `./formatters.ts`: human-readable output formatters
 * - `./stdin-secret.ts`: muted TTY/piped secret reader
 * - `./history-cursor-cmds.ts`: `ls`, `history`, `cursor`
 * - `./binding-cmds.ts`: `binding` / `hook`
 * - `./filter-cmds.ts`: `filter` / `filters`
 * - `./call-cmds.ts`: `call` (`send`, `reply`, `<action>`)
 * - `./ops-cmds.ts`: `status`, `sessions`, `stop`, `relay`, `ask`, `explain`
 * - `./worker-cmds.ts`: `handover`, `workers`
 * - `./auth-cmds.ts` & `./auth-qr.ts`: `auth` (`status`, `start`, `login`, `onetime`, `set`, `owners`, `claim-owner`)
 * - `./security-cmds.ts`: `controllers`, `security`, `guide` / `recipes`
 * - `./approvals-cmds.ts`: `approvals`
 */
import type { Command } from "commander";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { runApprovalsSubcommand } from "./approvals-cmds.js";
import { runAuthSubcommand } from "./auth-cmds.js";
import { runBindingSubcommand } from "./binding-cmds.js";
import { runCallSubcommand } from "./call-cmds.js";
import { runExtSubcommand } from "./ext-cmds.js";
import { runFilterSubcommand } from "./filter-cmds.js";
import {
  runCursorSubcommand,
  runHistorySubcommand,
  runLsSubcommand,
} from "./history-cursor-cmds.js";
import {
  extractGlobalServerFlags,
  normalizeServerBaseUrl,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./http-client.js";
import {
  runAskSubcommand,
  runExplainSubcommand,
  runRelaySubcommand,
  runSessionsSubcommand,
  runStatusSubcommand,
  runStopSubcommand,
} from "./ops-cmds.js";
import {
  runControllersSubcommand,
  runGuideSubcommand,
  runSecuritySubcommand,
} from "./security-cmds.js";
import { runHandoverSubcommand, runWorkersSubcommand } from "./worker-cmds.js";
import { worldZh, type WorldMessages } from "./world.messages.js";

export {
  deriveScopeParts,
  type DerivedScopeParts,
  type WorldCliIo,
} from "./http-client.js";

const DEFAULT_LOCAL_PORTS = [7364, 7378] as const;
const LOCAL_PROBE_TIMEOUT_MS = 800;

/** Options for probing a running local Penguin Server. */
export interface DiscoverLocalServerOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Result of probing local candidate URLs for a running Penguin Server. */
export interface LocalServerDiscoveryResult {
  url: string | null;
  probed: string[];
}

/** Parses a port number (`1..65535`) or `http(s)://` URL token into a normalized base URL. */
function parseLocalCandidateToken(rawToken: string): string | null {
  const token = rawToken.trim();
  if (!token) return null;
  if (token.startsWith("http://") || token.startsWith("https://")) {
    const normalized = normalizeServerBaseUrl(token);
    return "baseUrl" in normalized ? normalized.baseUrl : null;
  }
  if (/^\d+$/.test(token)) {
    const port = Number(token);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return `http://localhost:${port}`;
    }
  }
  return null;
}

/**
 * Builds the deduplicated list of candidate local Penguin Server URLs in probe priority order:
 * - When `PENGUIN_WORLD_LOCAL_PORTS` is defined, parses its comma-separated ports/URLs exclusively.
 * - Otherwise combines `[PORT, 7364, 7378]`.
 */
export function resolveLocalServerCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const pushToken = (raw: string | undefined) => {
    if (!raw) return;
    const url = parseLocalCandidateToken(raw);
    if (url && !seen.has(url)) {
      seen.add(url);
      candidates.push(url);
    }
  };

  if (env.PENGUIN_WORLD_LOCAL_PORTS !== undefined) {
    for (const part of env.PENGUIN_WORLD_LOCAL_PORTS.split(",")) {
      pushToken(part);
    }
    return candidates;
  }

  pushToken(env.PORT);
  for (const port of DEFAULT_LOCAL_PORTS) {
    pushToken(String(port));
  }
  return candidates;
}

/**
 * Probes a single local URL to verify it hosts a live Penguin Server (with World plugin).
 * Checks `/api/world/status` (200/401/403), then `/api/world/runtime/status` (200/401/403),
 * then `/api/health` (200). Returns immediately on connection/timeout errors.
 */
async function probeLocalCandidate(
  candidateUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  const worldEndpoints = ["/api/world/status", "/api/world/runtime/status"];
  for (const endpoint of worldEndpoints) {
    try {
      const res = await fetchImpl(`${candidateUrl}${endpoint}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 200) {
        return true;
      }
      if (res.status === 401 || res.status === 403) {
        const body = await res.text().catch(() => "");
        if (!/not served on the preview host/i.test(body)) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }

  try {
    const health = await fetchImpl(`${candidateUrl}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return health.status === 200;
  } catch {
    return false;
  }
}

/**
 * Probes local candidate ports in order and returns the first reachable Penguin Server URL.
 */
export async function discoverLocalPenguinServer(
  options: DiscoverLocalServerOptions = {},
): Promise<LocalServerDiscoveryResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS;
  const candidates = resolveLocalServerCandidates(env);
  const probed: string[] = [];

  for (const candidate of candidates) {
    probed.push(candidate);
    if (await probeLocalCandidate(candidate, fetchImpl, timeoutMs)) {
      return { url: candidate, probed };
    }
  }

  return { url: null, probed };
}

/** Formats comprehensive Chinese usage help for `penguin world`. */
export function formatServerHelp(): string {
  return [
    "Penguin World 命令行工具（本机运行 Penguin Server 时自动探测连接，也可指定 --server <url> 或 PENGUIN_SERVER_URL）",
    "",
    "用法：",
    "  penguin world [--server <url>] [--token <token>] [--cookie <cookie>] <子命令> [参数...]",
    "",
    "一、主动通道（Active Pull / Active Push，无绑定解耦，不走被动过滤脚本）：",
    "  ls [scopeKey] [--json]                           列出机器人与空间，或查看单个空间能力矩阵",
    "  history <scopeKey> [--limit N] [--since <ms>]    查看空间历史消息（支持 --since-seq / --before-seq 增量拉取与 latestSeq）",
    "          [--since-seq <n>] [--before-seq <n>] [--json]",
    "  cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]  列出持久化消费进度游标",
    "  cursor get <consumer> <scopeKey> [--json]        查询单个消费进度游标",
    "  cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]  更新消费进度游标",
    "  cursor rm <consumer> <scopeKey> [--json]         删除消费进度游标",
    "  call send <scopeKey> [--text <msg>]              向已授权或在线账号空间主动发送消息/图片/文件（走 sendChecked 复核）",
    "       [--image <path>] [--file <path>] [--markdown | --no-markdown] [--session <id>] [--json]",
    "  call reply <scopeKey> --to <eventId> --text <msg> [--markdown | --no-markdown] [--session <id>] [--json]  显式原路引用回复指定消息（back=off 也可用）",
    "  call <action> <scopeKey>                         调用平台动作（如 qq.group.state、github.pr.files、github.pr.checks、github.issue.create、discord.commands.sync）",
    "       [--args '<json>'] [--event <id>] [--json]",
    "",
    "二、被动绑定与双端过滤脚本（Binding + Inbound/Outbound Hook）：",
    "  binding ls [--json]                              列出空间挂载规则（含 [直通 Pass-Through] 与脚本 Hook，兼容别名：hook ls）",
    "  binding set --scope <scopeKey> --session <id>    新增或更新空间挂载规则（兼容别名：hook set）",
    "              [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private]",
    "              [--chat-label <label>] [--topic <t>] [--on off|mention|all]",
    "              [--back off|reply|send] [--emit final|each] [--observe] [--split]",
    "              [--markdown] [--retain-history] [--allow-proactive-tool] [--sync-desktop-output]",
    "              [--offline-catchup skip_to_now|digest_batch|replay_recent]",
    "              [--inbound-filter <name>] [--outbound-filter <name>]",
    "              [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]",
    "  binding rm <name> [--purge-history] [--json]     删除空间挂载规则（兼容别名：hook rm）",
    "  filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]  列出双端过滤脚本规则",
    "  filter presets [--json]                          查看内置零代码过滤脚本预设",
    "  filter set <name> --scope <scopeKey|*> --kind debounce|command  配置持久化入站/出站过滤脚本（兼容 --type）",
    "         [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send]",
    "         [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]",
    "  filter rm <name> [--json]                        删除指定过滤脚本规则",
    "  filter test <name> [--event <id>] [--scope <scopeKey>] [--json-sample '<json>'] [--json]  无副作用沙盒试运行过滤脚本",
    "  filter revisions <name> [--limit <n>] [--json]   查看过滤脚本本地 SQLite 版本快照",
    "  filter rollback <name> <rev> [--json]            原子回滚过滤脚本至指定历史版本",
    "  filter sync <dir> [--scope <scopeKey>] [--direction inbound|outbound] [--disabled] [--json]  校验并同步本地目录 *.mjs 脚本",
    "  ext ls|templates|create|read|save|test|reload|revisions|rollback|toggle|mode|delete|commands|kv  管理零依赖 ESM World 扩展插件与指令表",
    "  explain [--preset <p>] [--scope <scopeKey>]      无副作用预演消息路由与可用动作",
    "          [--text <text>] [--mention] [--json]",
    "",
    "三、运行时、会话编排与控制面：",
    "  status [--json]                                  查看 World 实时运行时状态",
    "  sessions [--account <name>] [--json]             查看所有活跃绑定会话、运行状态、Worker 分支与并发负载",
    "  stop <scopeKey> [--session <id>] [--reason <text>] [--json]  中止指定空间当前运行中的轮次并保留会话上下文",
    "  relay <fromScopeKey> <toScopeKey> [--force] [--json]         会话接力迁移（如私聊调通后无缝搬进团队群）",
    "  ask <scopeKey> --question <text> --options <a,b,c>           发送 2–4 选 1 互动选择卡（原生按钮或编号文本回退）",
    "      [--session <id>] [--timeout-sec <n>] [--json]",
    "  handover <scopeKey> [--session <id>] [--title <t>] [--prompt <task>] [--repo <path>] [--branch <name>]  精确 Scope 直通接管 / 派发隔离 Worker 或 --release 摘绑回落 Router",
    "           [--notify <scopeKey>] [--force-new] [--cleanup-worktree] [--release] [--json]",
    "  workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]  列出已派发 Worker 运行状态",
    "  workers status <sessionId> [--json]              查看单个 Worker 详情（worktree / 分支 / 摘要 / PR 链接）",
    "",
    "四、接入认证、安全治理与配方指南：",
    "  auth status [--json]                             查看所有外部平台机器人接入与在线状态",
    "  auth start <platform> [--json]                   获取指定平台标准接入引导流（扫码/安全录入/CLI，密钥不入聊天）",
    "  auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]  终端扫码登录并轮询完成",
    "  auth onetime <platform> [--json]                 生成 5 分钟单次有效本机安全提交短链（纯 IM 降级用）",
    "  auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--app-id <id>] [--app-secret <sec>]  保存账号凭据并探活（--prompt 隐蔽 stdin 读取，零回显明文密钥）",
    "       [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
    "       [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
    "  auth owners [--json]                             查看等待首消息认主的发送者列表",
    "  auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]  首消息认主并可选自动绑定私聊",
    "  controllers ls <accountName> [--json]            查看机器人可信主人与最近发言成员",
    "  controllers grant <accountName> <senderId>       授予可信主人权限（立即生效并持久化）",
    "              [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
    "  controllers revoke <accountName> <senderId>      撤销可信主人权限（立即失效）",
    "  security get <accountName> [--json]              查看普通群友本机工具安全档位",
    "  security set <accountName> --policy <policy>     切换安全档位（chat_only|web_readonly|workspace_readonly|inherit）",
    "  approvals ls [--status pending|approved|rejected] [--json]  查看本机审批列表",
    "  approvals approve <id> [--version <n>] [--note <text>] [--json]  批准敏感操作并查看通知送达明细",
    "  approvals reject <id> [--version <n>] [--note <text>] [--json]   拒绝敏感操作",
    "  guide [topic] [--json]                           查阅内置协作配方（兼容别名：recipes）",
    "",
    "连接与鉴权：",
    "  --server <url> / PENGUIN_SERVER_URL（省略时自动探测本机运行中的 Penguin Server：PORT / 7364 / 7378）",
    "  --token <token> / PENGUIN_AUTH_TOKEN（Bearer Token 或含 '=' 的 Cookie）",
    "  --cookie <cookie> / PENGUIN_COOKIE（直接作为 Cookie 请求头发送）",
    "",
  ].join("\n");
}

/** Returns true when args represent a top-level or direct subcommand help request. */
function isHelpInvocation(rest: readonly string[]): boolean {
  if (rest.length === 0) return true;
  const first = rest[0]!;
  if (first === "--help" || first === "-h" || first === "help") return true;
  const second = rest[1];
  return second === "--help" || second === "-h" || second === "help";
}

/** Dispatches a parsed subcommand against the resolved Penguin Server HTTP API. */
async function runWorldServerCommand(
  args: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin" | "cwd">,
  messages?: WorldMessages,
): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    io.stdout.write(formatServerHelp());
    return 0;
  }

  const [cmd, ...rest] = args;

  switch (cmd) {
    case "status":
      return await runStatusSubcommand(rest, config, io);
    case "ls":
      return await runLsSubcommand(rest, config, io);
    case "history":
      return await runHistorySubcommand(rest, config, io);
    case "binding":
    case "bindings":
    case "hook":
      return await runBindingSubcommand(cmd, rest, config, io, (subRest) =>
        runExplainSubcommand(subRest, config, io),
      );
    case "cursor":
    case "cursors":
      return await runCursorSubcommand(rest, config, io);
    case "auth":
      return await runAuthSubcommand(rest, config, io);
    case "filter":
    case "filters":
      return await runFilterSubcommand(rest, config, io);
    case "ext":
    case "extension":
    case "extensions":
      return await runExtSubcommand(rest, config, io);
    case "guide":
    case "recipes":
      return await runGuideSubcommand(rest, config, io);
    case "handover":
      return await runHandoverSubcommand(rest, config, io);
    case "workers":
    case "worker":
      return await runWorkersSubcommand(rest, config, io);
    case "stop":
      return await runStopSubcommand(rest, config, io);
    case "relay":
      return await runRelaySubcommand(rest, config, io);
    case "ask":
      return await runAskSubcommand(rest, config, io);
    case "sessions":
    case "session":
      return await runSessionsSubcommand(rest, config, io);
    case "explain":
      return await runExplainSubcommand(rest, config, io);
    case "call":
      return await runCallSubcommand(rest, config, io);
    case "controllers":
    case "controller":
      return await runControllersSubcommand(rest, config, io);
    case "security":
      return await runSecuritySubcommand(rest, config, io);
    case "approvals":
    case "approval":
      return await runApprovalsSubcommand(rest, config, io);
    default: {
      const msg = (messages?.world ?? worldZh.world).unsupportedServerSubcommand(cmd ?? "");
      io.stderr.write(`${msg}\n`);
      return 1;
    }
  }
}

/**
 * Runs `penguin world`:
 * 1. Uses `--server <url>` or `PENGUIN_SERVER_URL` when explicitly provided.
 * 2. Renders help offline immediately for empty / `--help` / `-h` / `help` / `<cmd> --help`.
 * 3. Otherwise auto-discovers a running local Penguin Server (`PORT`, `7364`, `7378`, or
 *    `PENGUIN_WORLD_LOCAL_PORTS`) and prints clear guidance with exit code 1 if none is found.
 */
export async function runWorldCli(
  args: readonly string[],
  io: WorldCliIo = {
    stdout: { write: (text) => void process.stdout.write(text) },
    stderr: { write: (text) => void process.stderr.write(text) },
  },
  messages?: WorldMessages,
): Promise<number> {
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? fetch;
  const extracted = extractGlobalServerFlags(args, env);

  if (extracted.error) {
    io.stderr.write(`${extracted.error}\n`);
    return 1;
  }

  if (extracted.serverUrl) {
    const normalized = normalizeServerBaseUrl(extracted.serverUrl);
    if ("error" in normalized) {
      io.stderr.write(`${normalized.error}\n`);
      return 1;
    }
    return await runWorldServerCommand(
      extracted.rest,
      {
        baseUrl: normalized.baseUrl,
        ...(extracted.token ? { token: extracted.token } : {}),
        ...(extracted.cookie ? { cookie: extracted.cookie } : {}),
        fetchImpl,
      },
      io,
      messages,
    );
  }

  if (isHelpInvocation(extracted.rest)) {
    return await runWorldServerCommand(
      extracted.rest,
      { baseUrl: "http://127.0.0.1:7364", fetchImpl },
      io,
      messages,
    );
  }

  const discovered = await discoverLocalPenguinServer({ env, fetchImpl });
  if (!discovered.url) {
    const textGroup = messages?.world ?? worldZh.world;
    io.stderr.write(`${textGroup.localServerNotFound(discovered.probed)}\n`);
    return 1;
  }

  return await runWorldServerCommand(
    extracted.rest,
    {
      baseUrl: discovered.url,
      ...(extracted.token ? { token: extracted.token } : {}),
      ...(extracted.cookie ? { cookie: extracted.cookie } : {}),
      fetchImpl,
    },
    io,
    messages,
  );
}

/**
 * Registers `penguin world` on a Commander node, supporting both explicit `--server` /
 * `PENGUIN_SERVER_URL` targeting and automatic local Penguin Server discovery.
 */
export function registerWorldCliCommand(
  world: Command,
  messages?: WorldMessages,
  ctx?: Pick<CliCommandContext<WorldMessages>, "stdout" | "stderr" | "exit">,
): void {
  world
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .passThroughOptions(true)
    .argument("[args...]")
    .action(async (args: string[] = []) => {
      const code = await runWorldCli(
        args,
        {
          stdout: ctx?.stdout ?? { write: (text) => void process.stdout.write(text) },
          stderr: ctx?.stderr ?? { write: (text) => void process.stderr.write(text) },
        },
        messages,
      );
      if (ctx) {
        ctx.exit(code);
      } else {
        process.exitCode = code;
      }
    });
}
