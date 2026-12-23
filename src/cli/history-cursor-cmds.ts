/**
 * Active-pull CLI subcommands (`ls`, `history`, `cursor`) for `penguin world`.
 *
 * Implements Quadrant 1 (Active Pull): reading bots, scopes, capability matrices,
 * paginated/incremental message histories, and persisted consumer progress cursors
 * without requiring any passive session binding.
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import {
  formatHistoryResponse,
  formatOverviewList,
  formatScopeDetail,
} from "./formatters.js";
import {
  parseSubcommandArgs,
  requestWorldApi,
  type WorldCliIo,
  type WorldCursorRecord,
  type WorldOverviewResponse,
  type WorldScopeMessagesResponse,
  type WorldServerRequestConfig,
} from "./http-client.js";

/**
 * Handles `penguin world ls [scopeKey] [--json]`:
 * lists bots and discovered/bound scopes, or prints a single scope's capability matrix.
 */
export async function runLsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] ls [scopeKey] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.positionals.length > 1) {
    io.stderr.write("ls 最多接受一个 scopeKey 参数。\n");
    return 1;
  }
  const targetScope = parsed.positionals[0]?.trim();
  const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (!targetScope) {
    io.stdout.write(
      parsed.booleans.json ? `${JSON.stringify(res.data, null, 2)}\n` : formatOverviewList(res.data),
    );
    return 0;
  }
  const scope = (res.data.scopes ?? []).find((s) => s.scopeKey === targetScope);
  if (!scope) {
    io.stderr.write(`未找到对应的 World 空间：${targetScope}\n`);
    return 1;
  }
  io.stdout.write(
    parsed.booleans.json ? `${JSON.stringify(scope, null, 2)}\n` : formatScopeDetail(scope),
  );
  return 0;
}

/** Validates and encodes pagination/incremental query flags for `history`. */
function buildHistoryQuery(
  strings: Readonly<Record<string, string>>,
  io: Pick<WorldCliIo, "stderr">,
): URLSearchParams | null {
  const query = new URLSearchParams();
  if (strings.limit !== undefined) {
    const limit = Number(strings.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      io.stderr.write("参数 --limit 必须为正整数。\n");
      return null;
    }
    query.set("limit", String(limit));
  } else {
    query.set("limit", "30");
  }
  if (strings.since !== undefined) {
    const since = Number(strings.since);
    if (!Number.isFinite(since)) {
      io.stderr.write("参数 --since 必须为毫秒时间戳数字。\n");
      return null;
    }
    query.set("since", String(Math.floor(since)));
  }
  const rawSinceSeq = strings["since-seq"] ?? strings["after-seq"];
  if (rawSinceSeq !== undefined) {
    const sinceSeq = Number(rawSinceSeq);
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      io.stderr.write("参数 --since-seq / --after-seq 必须为非负整数。\n");
      return null;
    }
    query.set("sinceSeq", String(sinceSeq));
  }
  if (strings["before-seq"] !== undefined) {
    const beforeSeq = Number(strings["before-seq"]);
    if (!Number.isInteger(beforeSeq) || beforeSeq < 1) {
      io.stderr.write("参数 --before-seq 必须为正整数。\n");
      return null;
    }
    query.set("beforeSeq", String(beforeSeq));
  }
  return query;
}

/**
 * Handles `penguin world history <scopeKey>`:
 * pulls remote or retained local message history with optional sequence cursors.
 */
export async function runHistorySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["limit", "since", "since-seq", "after-seq", "before-seq", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] history <scopeKey> [--limit N] [--since <ms>] [--since-seq <n>] [--before-seq <n>] [--json]\n",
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
      "history 缺少必填参数 <scopeKey>，例如：penguin world history qq/bot1/group/123\n",
    );
    return 1;
  }
  const query = buildHistoryQuery(parsed.strings, io);
  if (!query) return 1;

  const encodedScope = encodeURIComponent(scopeKey);
  const res = await requestWorldApi<WorldScopeMessagesResponse>(
    config,
    "GET",
    `/api/world/scopes/${encodedScope}/messages?${query.toString()}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  io.stdout.write(
    parsed.booleans.json
      ? `${JSON.stringify(res.data, null, 2)}\n`
      : formatHistoryResponse(res.data),
  );
  return 0;
}

/** Lists persisted message progress cursors with optional consumer/scope filters. */
async function runCursorLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["consumer", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const query = new URLSearchParams();
  if (parsed.strings.consumer?.trim()) query.set("consumer", parsed.strings.consumer.trim());
  if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
  const qs = query.toString() ? `?${query.toString()}` : "";
  const res = await requestWorldApi<
    { cursors?: WorldCursorRecord[]; count?: number } | WorldCursorRecord[]
  >(config, "GET", `/api/world/cursors${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const cursors = Array.isArray(res.data) ? res.data : (res.data.cursors ?? []);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ cursors, count: cursors.length }, null, 2)}\n`);
  } else if (cursors.length === 0) {
    io.stdout.write("暂无持久化消息游标。\n");
  } else {
    const lines = [`消息进度游标（${cursors.length}）：`];
    for (const cur of cursors) {
      lines.push(`- [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq} (更新于 ${cur.updatedAt})`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/** Fetches a single consumer/scope progress cursor record. */
async function runCursorGet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["consumer", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] cursor get <consumer> <scopeKey> [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
  const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
  if (!consumer || !scopeKey) {
    io.stderr.write("cursor get 缺少必填参数：<consumer> <scopeKey>。\n");
    return 1;
  }
  const qs = new URLSearchParams({ consumer, scopeKey }).toString();
  const res = await requestWorldApi<{
    cursor?: WorldCursorRecord | null;
    cursors?: WorldCursorRecord[];
  }>(config, "GET", `/api/world/cursors?${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const cursor =
    res.data.cursor !== undefined
      ? res.data.cursor
      : ((res.data.cursors ?? []).find((c) => c.consumer === consumer && c.scopeKey === scopeKey) ??
        null);
  if (parsed.booleans.json) {
    io.stdout.write(
      `${JSON.stringify({ consumer, scopeKey, found: cursor !== null, cursor }, null, 2)}\n`,
    );
  } else if (!cursor) {
    io.stdout.write(`未找到游标：[${consumer}] ${scopeKey}（尚未记录进度，可视为 seq=0）。\n`);
  } else {
    const lines = [
      `游标详情：[${cursor.consumer}] ${cursor.scopeKey}`,
      `  当前 seq：${cursor.cursorSeq}`,
      `  更新时间：${cursor.updatedAt}`,
    ];
    if (cursor.metadata && Object.keys(cursor.metadata).length > 0) {
      lines.push(`  元信息：${JSON.stringify(cursor.metadata)}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/** Parses optional `--meta` JSON object payload for `cursor set`. */
function parseCursorMeta(
  rawMeta: string | undefined,
  io: Pick<WorldCliIo, "stderr">,
): { ok: true; metadata?: Record<string, unknown> } | { ok: false } {
  if (rawMeta === undefined) return { ok: true };
  try {
    const parsedMeta = JSON.parse(rawMeta) as unknown;
    if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
      io.stderr.write('参数 --meta 必须是 JSON 对象，例如：--meta \'{"note":"ok"}\'\n');
      return { ok: false };
    }
    return { ok: true, metadata: parsedMeta as Record<string, unknown> };
  } catch (err) {
    io.stderr.write(
      `参数 --meta JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
    );
    return { ok: false };
  }
}

/** Creates or updates a consumer/scope progress cursor sequence number. */
async function runCursorSet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["consumer", "scope", "seq", "meta"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
  const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
  if (!consumer || !scopeKey) {
    io.stderr.write("cursor set 缺少必填参数：<consumer> <scopeKey>。\n");
    return 1;
  }
  if (parsed.strings.seq === undefined) {
    io.stderr.write("cursor set 缺少必填参数 --seq <n>。\n");
    return 1;
  }
  const cursorSeq = Number(parsed.strings.seq);
  if (!Number.isInteger(cursorSeq) || cursorSeq < 0) {
    io.stderr.write("参数 --seq 必须为非负整数。\n");
    return 1;
  }
  const metaResult = parseCursorMeta(parsed.strings.meta, io);
  if (!metaResult.ok) return 1;

  const res = await requestWorldApi<{ ok?: boolean; cursor: WorldCursorRecord }>(
    config,
    "PUT",
    "/api/world/cursors",
    { consumer, scopeKey, cursorSeq, ...(metaResult.metadata ? { metadata: metaResult.metadata } : {}) },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const cur = res.data.cursor;
    io.stdout.write(`✅ 已更新游标 [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq}\n`);
  }
  return 0;
}

/** Deletes a persisted consumer/scope progress cursor. */
async function runCursorRm(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["consumer", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] cursor rm <consumer> <scopeKey> [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
  const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
  if (!consumer || !scopeKey) {
    io.stderr.write("cursor rm 缺少必填参数：<consumer> <scopeKey>。\n");
    return 1;
  }
  const qs = new URLSearchParams({ consumer, scopeKey }).toString();
  const res = await requestWorldApi<{
    ok?: boolean;
    deleted?: boolean;
    removed?: boolean;
    consumer?: string;
    scopeKey?: string;
  }>(config, "DELETE", `/api/world/cursors?${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const wasRemoved = res.data.deleted ?? res.data.removed ?? true;
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(
      !wasRemoved
        ? `提示：未找到游标 [${consumer}] ${scopeKey}。\n`
        : `✅ 已删除游标 [${consumer}] ${scopeKey}\n`,
    );
  }
  return 0;
}

/**
 * Dispatches `penguin world cursor <ls|get|set|rm>` subcommands
 * for managing incremental consumer progress cursors.
 */
export async function runCursorSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world [--server <url>] cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]",
        "  penguin world [--server <url>] cursor get <consumer> <scopeKey> [--json]",
        "  penguin world [--server <url>] cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]",
        "  penguin world [--server <url>] cursor rm <consumer> <scopeKey> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runCursorLs(subRest, config, io);
  if (sub === "get") return await runCursorGet(subRest, config, io);
  if (sub === "set") return await runCursorSet(subRest, config, io);
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    return await runCursorRm(subRest, config, io);
  }

  io.stderr.write(`未知的 cursor 子命令：${sub}（支持 ls、get、set、rm）。\n`);
  return 1;
}
