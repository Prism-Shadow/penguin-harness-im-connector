/**
 * Runtime operations & control-plane CLI subcommands for `penguin world`:
 * - status
 * - sessions
 * - stop
 * - relay
 * - ask
 * - explain
 *
 * Worker delegation (`handover`, `workers`) lives in `./worker-cmds.ts`.
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import { formatExplainResult, formatRuntimeStatus } from "./formatters.js";
import {
  parseSubcommandArgs,
  requestWorldApi,
  type CliWorldRelaySessionResult,
  type CliWorldStopTurnResult,
  type WorldActiveSessionsResponse,
  type WorldAskResponse,
  type WorldCliIo,
  type WorldExplainResponse,
  type WorldQuestionOption,
  type WorldRuntimeStatus,
  type WorldServerRequestConfig,
} from "./http-client.js";

/** Prints live World runtime status, receiver health, and worker concurrency counters. */
export async function runStatusSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> status [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.positionals.length > 0) {
    io.stderr.write(`status 不接受额外位置参数：${parsed.positionals.join(" ")}\n`);
    return 1;
  }
  const res = await requestWorldApi<WorldRuntimeStatus>(config, "GET", "/api/world/runtime/status");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatRuntimeStatus(res.data));
  }
  return 0;
}

/** Aborts an active turn in a scope while preserving the bound session context. */
export async function runStopSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "reason"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> stop <scopeKey> [--session <id>] [--reason <text>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write(
      "stop 缺少必填参数 <scopeKey>，例如：penguin world --server <url> stop qq/bot1/group/10001\n",
    );
    return 1;
  }
  const sessionId = parsed.strings.session?.trim();
  const reason = parsed.strings.reason?.trim();

  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    ...(reason ? { reason } : {}),
  };

  const res = await requestWorldApi<CliWorldStopTurnResult>(
    config,
    "POST",
    "/api/world/runtime/stop",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const header = res.data.aborted
      ? `⏹️ 已中止当前轮次：${res.data.scopeKey}`
      : `ℹ️ 当前空间无运行中轮次：${res.data.scopeKey}`;
    const lines = [
      header,
      ...(res.data.sessionId ? [`  会话：${res.data.sessionId}`] : []),
      ...(typeof res.data.clearedQueued === "number"
        ? [`  清理排队消息：${res.data.clearedQueued} 条`]
        : []),
      ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `stop 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

export async function runRelaySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["from", "to"],
    booleanFlags: ["force", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> relay <fromScopeKey> <toScopeKey> [--force] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const fromScopeKey = parsed.positionals[0]?.trim() || parsed.strings.from?.trim();
  const toScopeKey = parsed.positionals[1]?.trim() || parsed.strings.to?.trim();
  if (!fromScopeKey || !toScopeKey) {
    io.stderr.write(
      "relay 缺少必填参数 <fromScopeKey> <toScopeKey>，例如：penguin world --server <url> relay telegram/tg1/private/u_1 telegram/tg1/group/-1001\n",
    );
    return 1;
  }
  if (fromScopeKey === toScopeKey) {
    io.stderr.write("来源空间与目标空间相同，无需执行会话接力。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    fromScopeKey,
    toScopeKey,
    ...(parsed.booleans.force ? { force: true } : {}),
  };

  const res = await requestWorldApi<CliWorldRelaySessionResult>(
    config,
    "POST",
    "/api/world/runtime/relay",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `🔀 已完成会话接力迁移：${res.data.fromScopeKey} -> ${res.data.toScopeKey}`,
      `  迁移会话：${res.data.sessionId}`,
      ...(res.data.createdBindingName ? [`  新建规则：${res.data.createdBindingName}`] : []),
      ...(res.data.removedBindingNames?.length
        ? [`  移除旧规则：${res.data.removedBindingNames.join(", ")}`]
        : []),
    ];
    if (res.data.notifiedScopes?.length) {
      lines.push("  空间通知：");
      for (const n of res.data.notifiedScopes) {
        const icon = n.delivered ? "✅" : "⚠️";
        const detail = n.reason ? ` (${n.reason})` : "";
        lines.push(`    ${icon} ${n.scopeKey}${detail}`);
      }
    }
    if (res.data.summary) {
      lines.push(`  说明：${res.data.summary}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `relay 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

export async function runAskSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "question", "options", "session", "timeout-sec"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> ask <scopeKey> --question <text> --options <a,b,c> [--session <id>] [--timeout-sec <n>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  const question = parsed.strings.question?.trim();
  const rawOptions = parsed.strings.options?.trim();
  if (!scopeKey) {
    io.stderr.write("ask 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  if (!question) {
    io.stderr.write("ask 缺少必填参数 --question <text>。\n");
    return 1;
  }
  if (!rawOptions) {
    io.stderr.write("ask 缺少必填参数 --options <a,b,c>（需提供 2 至 4 个逗号分隔的选项）。\n");
    return 1;
  }

  const labels = rawOptions
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (labels.length < 2 || labels.length > 4) {
    io.stderr.write("参数 --options 必须提供 2 至 4 个非空选项（以逗号分隔）。\n");
    return 1;
  }
  const options: WorldQuestionOption[] = labels.map((label, idx) => ({
    id: `opt_${idx + 1}`,
    label,
  }));

  let timeoutSec: number | undefined;
  if (parsed.strings["timeout-sec"] !== undefined) {
    const n = Number(parsed.strings["timeout-sec"]);
    if (!Number.isInteger(n) || n < 10) {
      io.stderr.write("参数 --timeout-sec 必须为不小于 10 的整数。\n");
      return 1;
    }
    timeoutSec = n;
  }

  const sessionId = parsed.strings.session?.trim();
  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    question,
    options,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };

  const res = await requestWorldApi<WorldAskResponse>(
    config,
    "POST",
    "/api/world/runtime/ask",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const { question: q, delivery } = res.data;
    const renderLabel =
      delivery.renderMode === "buttons" ? "原生按钮卡片 (buttons)" : "编号文本回退 (text)";
    const optList = q.options.map((o, idx) => `${idx + 1}. ${o.label} (${o.id})`).join(" | ");
    const header = delivery.delivered
      ? `❓ 已发送互动提问卡：${q.id}`
      : `⚠️ 已创建互动提问卡（未自动送达）：${q.id}`;
    const lines = [
      header,
      `  空间：${q.scopeKey}`,
      `  问题：${q.question}`,
      `  选项：${optList}`,
      `  渲染方式：${renderLabel} | 送达：${delivery.delivered ? "已送达" : "未送达"}${delivery.messageId ? ` | 消息ID：${delivery.messageId}` : ""}`,
      `  状态：${q.status} | 过期时间：${q.expiresAt}`,
      ...(delivery.reason ? [`  提示：${delivery.reason}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

export async function runSessionsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["account"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> sessions [--account <name>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const account = parsed.strings.account?.trim();
  const qs = account ? `?account=${encodeURIComponent(account)}` : "";
  const res = await requestWorldApi<WorldActiveSessionsResponse>(
    config,
    "GET",
    `/api/world/runtime/sessions${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const {
      sessions = [],
      activeWorkerCount = 0,
      maxConcurrentWorkers = 3,
      queuedDispatchCount = 0,
    } = res.data;
    const lines = [
      `活跃 World 会话总览（${sessions.length} 个会话 | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers} | 排队任务：${queuedDispatchCount}）：`,
    ];
    if (sessions.length === 0) {
      lines.push("  （暂无活跃绑定会话）");
    } else {
      for (const s of sessions) {
        const tags = [
          s.activeTurn ? "[运行中]" : "",
          s.isPassThrough ? "[直通 Pass-Through]" : "",
          s.workerStatus ? `[Worker:${s.workerStatus}]` : "",
        ]
          .filter(Boolean)
          .join(" ");
        const tagPart = tags ? ` ${tags}` : "";
        const branchPart = s.workerBranch ? ` | 分支：${s.workerBranch}` : "";
        lines.push(`- ${s.sessionId} <- ${s.scopeKey} (${s.chatLabel})${tagPart}`);
        lines.push(
          `  平台：${s.platform}/${s.botId} | 触发：on=${s.on} | 发回：back=${s.back}${branchPart}`,
        );
        if (s.prUrl) {
          lines.push(`  PR：${s.prUrl}`);
        }
      }
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

export async function runExplainSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: [
      "preset",
      "scope",
      "text",
      "platform",
      "chat-kind",
      "topic",
      "consumer",
      "event-type",
      "sender",
      "action",
    ],
    booleanFlags: ["mention", "mentioned", "json"],
    negatableBooleans: ["mention", "mentioned"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> explain [--preset <p>] [--scope <scopeKey>] [--text <text>] [--mention] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  const mentioned =
    parsed.booleans.mention !== undefined ? parsed.booleans.mention : parsed.booleans.mentioned;

  const payload: Record<string, unknown> = {
    ...(parsed.strings.preset?.trim() ? { preset: parsed.strings.preset.trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings.text !== undefined ? { text: parsed.strings.text } : {}),
    ...(mentioned !== undefined ? { mentioned } : {}),
    ...(parsed.strings.platform?.trim() ? { platform: parsed.strings.platform.trim() } : {}),
    ...(parsed.strings["chat-kind"]?.trim() ? { chatKind: parsed.strings["chat-kind"].trim() } : {}),
    ...(parsed.strings.topic?.trim() ? { topicLabel: parsed.strings.topic.trim() } : {}),
    ...(parsed.strings.consumer?.trim() ? { consumer: parsed.strings.consumer.trim() } : {}),
    ...(parsed.strings["event-type"]?.trim()
      ? { eventType: parsed.strings["event-type"].trim() }
      : {}),
    ...(parsed.strings.sender?.trim() ? { senderId: parsed.strings.sender.trim() } : {}),
    ...(parsed.strings.action?.trim() ? { action: parsed.strings.action.trim() } : {}),
  };

  const res = await requestWorldApi<WorldExplainResponse>(
    config,
    "POST",
    "/api/world/runtime/explain",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatExplainResult(res.data));
  }
  return 0;
}
