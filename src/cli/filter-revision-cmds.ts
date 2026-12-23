/**
 * Hook filter dry-run testing, local revision history, rollback & local directory
 * sync CLI subcommands (`filter test|revisions|rollback|sync`).
 *
 * Strict DAG rule: imports ONLY `./http-client.js`.
 */
import {
  parseSubcommandArgs,
  requestWorldApi,
  VALID_FILTER_DIRECTIONS,
  type WorldCliIo,
  type WorldFilterRevisionRecord,
  type WorldFilterTestResult,
  type WorldHookFilterRule,
  type WorldServerRequestConfig,
} from "./http-client.js";

interface FilterRollbackApiResponse {
  ok?: boolean;
  ruleName?: string;
  restoredRevision?: number;
  scriptPath?: string;
  revision?: WorldFilterRevisionRecord;
  result?: {
    ok?: boolean;
    ruleName?: string;
    restoredRevision?: number;
    scriptPath?: string;
    revision?: WorldFilterRevisionRecord;
    errorCode?: string;
    detail?: string;
  };
}

interface FilterDirSyncErrorItem {
  file: string;
  stage: string;
  message: string;
}

interface FilterDirSyncApiResponse {
  ok?: boolean;
  dirPath?: string;
  syncedCount?: number;
  rules?: WorldHookFilterRule[];
  errors?: FilterDirSyncErrorItem[];
}

/** Dry-runs a persisted filter rule in a zero-side-effect sandbox (`POST /api/world/filters/:name/test`). */
export async function runFilterTest(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "event", "scope", "json-sample"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] filter test <name> [--event <id>] [--scope <scopeKey>] [--json-sample '<json>'] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("filter test 缺少必填参数 <name>。\n");
    return 1;
  }

  let sample: Record<string, unknown> | undefined;
  if (parsed.strings["json-sample"] !== undefined) {
    try {
      const decoded = JSON.parse(parsed.strings["json-sample"]) as unknown;
      if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
        io.stderr.write("参数 --json-sample 必须为合法的 JSON 对象。\n");
        return 1;
      }
      sample = decoded as Record<string, unknown>;
    } catch (err) {
      io.stderr.write(
        `参数 --json-sample JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  const eventId = parsed.strings.event?.trim() || undefined;
  const scopeKey = parsed.strings.scope?.trim() || undefined;
  const res = await requestWorldApi<{ ok?: boolean; result?: WorldFilterTestResult }>(
    config,
    "POST",
    `/api/world/filters/${encodeURIComponent(name)}/test`,
    {
      ...(eventId ? { eventId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(sample ? { sample } : {}),
    },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }

  const result = res.data.result;
  const passed = res.data.ok !== false && result?.ok !== false;
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return passed ? 0 : 1;
  }

  const lines: string[] = [
    `${passed ? "✅" : "❌"} 过滤器试运行：${result?.ruleName ?? name} [${result?.direction ?? "inbound"}] (${result?.durationMs ?? 0}ms)`,
  ];
  if (result?.decision) {
    lines.push(`  决策：${JSON.stringify(result.decision)}`);
  }
  if (result?.errorCode || result?.detail) {
    lines.push(`  错误：${[result.errorCode, result.detail].filter(Boolean).join(" — ")}`);
  }
  if (result?.stderr?.trim()) {
    lines.push(`  stderr：${result.stderr.trim()}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return passed ? 0 : 1;
}

/** Lists local SQLite script revision snapshots for a filter (`GET /api/world/filters/:name/revisions`). */
export async function runFilterRevisions(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "limit"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] filter revisions <name> [--limit <n>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("filter revisions 缺少必填参数 <name>。\n");
    return 1;
  }

  const query = new URLSearchParams();
  if (parsed.strings.limit !== undefined) {
    const n = Number(parsed.strings.limit);
    if (!Number.isInteger(n) || n < 1) {
      io.stderr.write("参数 --limit 必须为正整数。\n");
      return 1;
    }
    query.set("limit", String(n));
  }
  const qs = query.toString() ? `?${query.toString()}` : "";
  const res = await requestWorldApi<{
    ruleName?: string;
    revisions?: WorldFilterRevisionRecord[];
  }>(config, "GET", `/api/world/filters/${encodeURIComponent(name)}/revisions${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }

  const revisions = res.data.revisions ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(
      `${JSON.stringify({ ruleName: res.data.ruleName ?? name, revisions, count: revisions.length }, null, 2)}\n`,
    );
    return 0;
  }
  if (revisions.length === 0) {
    io.stdout.write(`过滤器 ${name} 暂无本地版本快照。\n`);
    return 0;
  }
  const lines = [`过滤器 ${res.data.ruleName ?? name} 本地版本快照（${revisions.length}）：`];
  for (const rev of revisions) {
    const sha = rev.contentSha256 ? rev.contentSha256.slice(0, 8) : "-";
    const notePart = rev.note ? ` · ${rev.note}` : "";
    lines.push(`- rev #${rev.revision} [${rev.status} · ${rev.direction}] sha=${sha} ${rev.createdAt}${notePart}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Rolls back a filter rule to a historical local revision (`POST /api/world/filters/:name/rollback`). */
export async function runFilterRollback(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name", "rev", "revision"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] filter rollback <name> <rev> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  const rawRev = parsed.positionals[1]?.trim() || parsed.strings.rev?.trim() || parsed.strings.revision?.trim();
  if (!name) {
    io.stderr.write("filter rollback 缺少必填参数 <name>。\n");
    return 1;
  }
  const revision = Number(rawRev);
  if (!rawRev || !Number.isInteger(revision) || revision < 1) {
    io.stderr.write("filter rollback 缺少或无效的版本号 <rev>（必须为正整数）。\n");
    return 1;
  }

  const res = await requestWorldApi<FilterRollbackApiResponse>(
    config,
    "POST",
    `/api/world/filters/${encodeURIComponent(name)}/rollback`,
    { revision },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const restored = res.data.restoredRevision ?? res.data.result?.restoredRevision ?? revision;
  const scriptPath = res.data.scriptPath ?? res.data.result?.scriptPath;
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(
      `✅ 已回滚过滤器 ${name} 至本地版本 rev #${restored}${scriptPath ? `（${scriptPath}）` : ""}\n`,
    );
  }
  return 0;
}

/** Atomically validates & syncs all `*.mjs` filter scripts from a local directory (`POST /api/world/filters/sync`). */
export async function runFilterSync(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["dir", "scope", "direction"],
    booleanFlags: ["disabled", "enabled", "json"],
    negatableBooleans: ["enabled"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] filter sync <dir> [--scope <scopeKey>] [--direction inbound|outbound] [--disabled] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const dirPath = parsed.positionals[0]?.trim() || parsed.strings.dir?.trim();
  if (!dirPath) {
    io.stderr.write("filter sync 缺少必填参数 <dir>。\n");
    return 1;
  }
  const rawDir = parsed.strings.direction?.trim().toLowerCase();
  if (rawDir !== undefined && !VALID_FILTER_DIRECTIONS.has(rawDir)) {
    io.stderr.write("参数 --direction 必须为 inbound 或 outbound。\n");
    return 1;
  }
  const scopeKey = parsed.strings.scope?.trim() || undefined;
  const enabled =
    parsed.booleans.disabled === true
      ? false
      : parsed.booleans.enabled !== undefined
        ? parsed.booleans.enabled
        : undefined;

  const res = await requestWorldApi<FilterDirSyncApiResponse>(
    config,
    "POST",
    "/api/world/filters/sync",
    {
      dirPath,
      ...(scopeKey ? { scopeKey } : {}),
      ...(rawDir ? { direction: rawDir } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    const errPayload = res.data as FilterDirSyncApiResponse | undefined;
    if (Array.isArray(errPayload?.errors) && errPayload.errors.length > 0) {
      for (const item of errPayload.errors) {
        io.stderr.write(`  - [${item.stage}] ${item.file}: ${item.message}\n`);
      }
    }
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const rules = res.data.rules ?? [];
  const count = res.data.syncedCount ?? rules.length;
  const lines = [`✅ 已从本地目录同步 ${count} 条过滤器规则（${res.data.dirPath ?? dirPath}）：`];
  for (const r of rules) {
    lines.push(`- ${r.name} [${r.direction} · ${r.enabled ? "已启用" : "已禁用"}] scope=${r.scopeKey}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}
