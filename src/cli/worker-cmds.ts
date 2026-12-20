/**
 * Isolated Worker & Pass-Through Handover CLI subcommands (`handover`, `workers`)
 * for `penguin world`.
 *
 * Manages Router-to-Worker scope handovers (isolated Git Worktree sessions, concurrency
 * limit feedback, and `--release` fallback to Router) and worker run inspection.
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import {
  parseSubcommandArgs,
  requestWorldApi,
  VALID_BACK_MODES,
  VALID_ON_MODES,
  VALID_WORKER_STATUSES,
  type WorldBindingRecord,
  type WorldCliIo,
  type WorldServerRequestConfig,
  type WorldWorkerRunRecord,
} from "./http-client.js";

interface HandoverLimitInfo {
  code?: string;
  reason?: string;
  summary?: string;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
}

interface HandoverApiResponse {
  ok: boolean;
  action?: "handover" | "release";
  scopeKey?: string;
  isPassThrough?: boolean;
  reusedExisting?: boolean;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  binding?: WorldBindingRecord | null;
  workerRun?: WorldWorkerRunRecord | null;
  removedBindingName?: string;
  fallbackSessionId?: string;
  summary?: string;
  code?: string;
  reason?: string;
}

/** Extracts concurrency-limit diagnostics from a 429 or failed handover API response body. */
function extractHandoverLimitInfo(data: unknown): HandoverLimitInfo | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const errObj =
    obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const code =
    typeof obj.code === "string"
      ? obj.code
      : typeof errObj?.code === "string"
        ? errObj.code
        : undefined;
  const reason =
    typeof obj.reason === "string"
      ? obj.reason
      : typeof errObj?.message === "string"
        ? errObj.message
        : typeof obj.message === "string"
          ? obj.message
          : undefined;
  const summary = typeof obj.summary === "string" ? obj.summary : undefined;
  const activeWorkerCount =
    typeof obj.activeWorkerCount === "number" ? obj.activeWorkerCount : undefined;
  const maxConcurrentWorkers =
    typeof obj.maxConcurrentWorkers === "number" ? obj.maxConcurrentWorkers : undefined;
  const activeWorkers = Array.isArray(obj.activeWorkers)
    ? (obj.activeWorkers as WorldWorkerRunRecord[])
    : undefined;
  if (
    code !== "worker_concurrency_limit" &&
    activeWorkerCount === undefined &&
    maxConcurrentWorkers === undefined &&
    activeWorkers === undefined
  ) {
    return null;
  }
  return {
    ...(code ? { code } : {}),
    ...(reason ? { reason } : {}),
    ...(summary ? { summary } : {}),
    ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    ...(activeWorkers ? { activeWorkers } : {}),
  };
}

/** Formats human-readable guidance when the global concurrent worker limit is reached. */
function formatWorkerConcurrencyLimit(info: HandoverLimitInfo): string {
  const active =
    info.activeWorkerCount ??
    (Array.isArray(info.activeWorkers) ? info.activeWorkers.length : undefined);
  const max = info.maxConcurrentWorkers;
  const capText =
    active !== undefined && max !== undefined
      ? `（活跃 Worker：${active} / ${max}）`
      : max !== undefined
        ? `（上限：${max}）`
        : "";
  const lines = [`⚠️ 已达到全局并发 Worker 上限（worker_concurrency_limit）${capText}`];
  const detail = info.summary || info.reason;
  if (detail) {
    lines.push(`  原因：${detail}`);
  }
  const list = info.activeWorkers ?? [];
  if (list.length > 0) {
    lines.push(`  当前活跃 Worker（${list.length}）：`);
    for (const w of list) {
      const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
      const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
      lines.push(`    - [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
    }
  }
  lines.push("  建议：等待现有 Worker 完成，或执行 `handover <scopeKey> --release` 释放名额后再派工。");
  return `${lines.join("\n")}\n`;
}

/** Formats human-readable stdout lines for a successful handover or release response. */
function formatHandoverSuccess(
  data: HandoverApiResponse,
  scopeKey: string,
  isRelease: boolean,
): string {
  if (isRelease) {
    const lines = [
      `✅ 已释放精确直通绑定：${data.scopeKey ?? scopeKey}`,
      ...(data.removedBindingName ? [`  移除规则：${data.removedBindingName}`] : []),
      ...(data.fallbackSessionId ? [`  回落默认 Router 会话：${data.fallbackSessionId}`] : []),
      ...(data.summary ? [`  说明：${data.summary}`] : []),
    ];
    return `${lines.join("\n")}\n`;
  }

  const b = data.binding;
  const w = data.workerRun;
  const capLine =
    typeof data.activeWorkerCount === "number" && typeof data.maxConcurrentWorkers === "number"
      ? `  活跃 Worker：${data.activeWorkerCount} / ${data.maxConcurrentWorkers}`
      : undefined;

  if (data.reusedExisting || data.code === "worker_already_running") {
    const lines = [
      `♻️ 目标空间已有运行中的 Worker，已复用现有任务（worker_already_running）：${data.scopeKey ?? scopeKey}`,
      ...(w
        ? [`  现有 Worker 会话：${w.sessionId} [${w.status}]`]
        : b
          ? [`  现有挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`]
          : []),
      ...(w?.branch
        ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`]
        : []),
      ...(capLine ? [capLine] : []),
      ...(data.summary ? [`  说明：${data.summary}`] : []),
      "  提示：如需强制新开 Worker，请附加 `--force-new`。",
    ];
    return `${lines.join("\n")}\n`;
  }

  const lines = [
    `✅ 已建立精确直通接管（Pass-Through）：${data.scopeKey ?? scopeKey}`,
    ...(b ? [`  挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`] : []),
    ...(w?.branch ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`] : []),
    ...(w?.notifyScopeKey ? [`  完成通知：${w.notifyScopeKey}`] : []),
    ...(w?.status ? [`  Worker 状态：${w.status}`] : []),
    ...(capLine ? [capLine] : []),
    ...(data.summary ? [`  说明：${data.summary}`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Handles `penguin world handover <scopeKey>`:
 * establishes Pass-Through worker delegation or releases a binding back to Router.
 */
export async function runHandoverSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "title", "prompt", "repo", "branch", "notify", "on", "back"],
    booleanFlags: ["release", "retain-history", "cleanup-worktree", "force-new", "json"],
    negatableBooleans: ["retain-history", "cleanup-worktree"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      [
        "用法：",
        "  penguin world [--server <url>] handover <scopeKey> [--session <id>] [--title <t>]",
        "                                          [--prompt <task>] [--repo <path>] [--branch <name>]",
        "                                          [--notify <scopeKey>] [--on off|mention|all] [--back off|reply|send]",
        "                                          [--retain-history] [--force-new] [--cleanup-worktree] [--release] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write("handover 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  const isRelease = parsed.booleans.release === true;
  const rawOn = parsed.strings.on?.trim().toLowerCase();
  if (rawOn !== undefined && !VALID_ON_MODES.has(rawOn)) {
    io.stderr.write("参数 --on 必须为 off、mention 或 all。\n");
    return 1;
  }
  const rawBack = parsed.strings.back?.trim().toLowerCase();
  if (rawBack !== undefined && !VALID_BACK_MODES.has(rawBack)) {
    io.stderr.write("参数 --back 必须为 off、reply 或 send。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    action: isRelease ? "release" : "handover",
    release: isRelease,
    scopeKey,
    ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
    ...(parsed.strings.title?.trim() ? { title: parsed.strings.title.trim() } : {}),
    ...(parsed.strings.prompt?.trim() ? { prompt: parsed.strings.prompt.trim() } : {}),
    ...(parsed.strings.repo?.trim() ? { repoPath: parsed.strings.repo.trim() } : {}),
    ...(parsed.strings.branch?.trim() ? { branch: parsed.strings.branch.trim() } : {}),
    ...(parsed.strings.notify?.trim() ? { notifyScopeKey: parsed.strings.notify.trim() } : {}),
    ...(parsed.booleans["cleanup-worktree"] !== undefined
      ? { cleanupWorktree: parsed.booleans["cleanup-worktree"] }
      : {}),
    ...(parsed.booleans["force-new"] ? { forceNew: true } : {}),
    ...(rawOn ? { on: rawOn } : {}),
    ...(rawBack ? { back: rawBack } : {}),
    ...(parsed.booleans["retain-history"] !== undefined
      ? { retainHistory: parsed.booleans["retain-history"] }
      : {}),
  };

  const res = await requestWorldApi<HandoverApiResponse>(
    config,
    "POST",
    "/api/world/runtime/handover",
    payload,
  );
  if (!res.ok) {
    const limitInfo = extractHandoverLimitInfo(res.data);
    if (res.status === 429 || limitInfo?.code === "worker_concurrency_limit") {
      if (parsed.booleans.json) {
        io.stdout.write(
          `${JSON.stringify(res.data ?? { ok: false, code: "worker_concurrency_limit", reason: res.message }, null, 2)}\n`,
        );
      } else {
        io.stderr.write(
          formatWorkerConcurrencyLimit(
            limitInfo ?? { code: "worker_concurrency_limit", reason: res.message },
          ),
        );
      }
      return 1;
    }
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    io.stdout.write(formatHandoverSuccess(res.data, scopeKey, isRelease));
  } else if (res.data.code === "worker_concurrency_limit") {
    io.stderr.write(formatWorkerConcurrencyLimit(res.data));
  } else {
    io.stderr.write(
      `handover 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

/** Lists dispatched worker runs with optional scope and status filters. */
async function runWorkersLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "status"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const status = parsed.strings.status?.trim();
  if (status !== undefined && !VALID_WORKER_STATUSES.has(status)) {
    io.stderr.write("参数 --status 必须为 running、completed、failed 或 awaiting_human。\n");
    return 1;
  }
  const query = new URLSearchParams();
  if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
  if (status) query.set("status", status);
  const qs = query.toString() ? `?${query.toString()}` : "";
  const res = await requestWorldApi<
    | {
        workers?: WorldWorkerRunRecord[];
        count?: number;
        activeWorkerCount?: number;
        maxConcurrentWorkers?: number;
      }
    | WorldWorkerRunRecord[]
  >(config, "GET", `/api/world/runtime/workers${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const workers = Array.isArray(res.data) ? res.data : (res.data.workers ?? []);
  const activeWorkerCount =
    !Array.isArray(res.data) && typeof res.data.activeWorkerCount === "number"
      ? res.data.activeWorkerCount
      : workers.filter((w) => w.status === "running").length;
  const maxConcurrentWorkers =
    !Array.isArray(res.data) && typeof res.data.maxConcurrentWorkers === "number"
      ? res.data.maxConcurrentWorkers
      : undefined;
  if (parsed.booleans.json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          workers,
          count: workers.length,
          ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
          ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (workers.length === 0) {
    const capSuffix =
      maxConcurrentWorkers !== undefined
        ? `（活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}）`
        : "";
    io.stdout.write(`暂无已派发的 Worker 任务记录${capSuffix}。\n`);
  } else {
    const capPart =
      maxConcurrentWorkers !== undefined
        ? ` | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}`
        : ` | 活跃 Worker：${activeWorkerCount}`;
    const lines = [`Worker 任务列表（${workers.length}${capPart}）：`];
    for (const w of workers) {
      const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
      const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
      lines.push(`- [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
      if (w.summary) lines.push(`  摘要：${w.summary}`);
      if (w.prUrl) lines.push(`  PR：${w.prUrl}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/** Shows detailed worktree, branch, summary, and PR status for a single worker session. */
async function runWorkersStatus(
  sub: string,
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["session"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] workers status <sessionId> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const sessionId = parsed.positionals[0]?.trim() || parsed.strings.session?.trim();
  if (!sessionId) {
    io.stderr.write(`workers ${sub} 缺少必填参数 <sessionId>。\n`);
    return 1;
  }
  const res = await requestWorldApi<
    { worker?: WorldWorkerRunRecord | null } & Partial<WorldWorkerRunRecord>
  >(config, "GET", `/api/world/runtime/workers/${encodeURIComponent(sessionId)}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const worker =
    "worker" in res.data
      ? (res.data.worker ?? null)
      : res.data.sessionId
        ? (res.data as WorldWorkerRunRecord)
        : null;
  if (!worker) {
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ found: false, sessionId, worker: null }, null, 2)}\n`);
    } else {
      io.stderr.write(`未找到 Worker 会话：${sessionId}\n`);
    }
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const lines = [
      `Worker 状态详情：${worker.sessionId}`,
      `  状态：${worker.status}`,
      `  空间：${worker.scopeKey}`,
      ...(worker.parentSessionId ? [`  父 Router 会话：${worker.parentSessionId}`] : []),
      ...(worker.notifyScopeKey ? [`  完成通知空间：${worker.notifyScopeKey}`] : []),
      ...(worker.repoPath ? [`  仓库路径：${worker.repoPath}`] : []),
      ...(worker.worktreePath ? [`  Worktree：${worker.worktreePath}`] : []),
      ...(worker.branch ? [`  分支：${worker.branch}`] : []),
      ...(worker.promptPreview ? [`  任务预览：${worker.promptPreview}`] : []),
      ...(worker.summary ? [`  摘要：${worker.summary}`] : []),
      ...(worker.prUrl ? [`  PR 链接：${worker.prUrl}`] : []),
      `  开始时间：${worker.startedAt} | 更新时间：${worker.updatedAt}`,
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/**
 * Dispatches `penguin world workers <ls|status>` subcommands.
 */
export async function runWorkersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world [--server <url>] workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]",
        "  penguin world [--server <url>] workers status <sessionId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runWorkersLs(subRest, config, io);
  if (sub === "status" || sub === "get" || sub === "show") {
    return await runWorkersStatus(sub, subRest, config, io);
  }
  io.stderr.write(`未知的 workers 子命令：${sub}（支持 ls、status）。\n`);
  return 1;
}
