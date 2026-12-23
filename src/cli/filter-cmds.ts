/**
 * Dual-direction hook filter (`filter` / `filters`) CLI subcommands for `penguin world`.
 *
 * Manages persisted inbound (`debounce` / `command`) and outbound (`command`, fail-closed)
 * filter rules, plus listing zero-code built-in filter presets (`filter presets`).
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import {
  runFilterRevisions,
  runFilterRollback,
  runFilterSync,
  runFilterTest,
} from "./filter-revision-cmds.js";
import {
  parseSubcommandArgs,
  requestWorldApi,
  VALID_FILTER_DIRECTIONS,
  VALID_FILTER_KINDS,
  VALID_FILTER_ON_ERRORS,
  type WorldCliIo,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldServerRequestConfig,
} from "./http-client.js";

interface FilterPresetItem {
  id: string;
  label?: string;
  title?: string;
  direction?: string;
  kind?: string;
  description?: string;
  summary?: string;
}

/** Lists persisted inbound/outbound filter rules with optional direction/binding/scope filters. */
async function runFilterLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["direction", "binding", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const rawDir = parsed.strings.direction?.trim().toLowerCase();
  if (rawDir !== undefined && !VALID_FILTER_DIRECTIONS.has(rawDir)) {
    io.stderr.write("参数 --direction 必须为 inbound 或 outbound。\n");
    return 1;
  }
  const bindingName = parsed.strings.binding?.trim();
  const scopeKey = parsed.strings.scope?.trim();
  const query = new URLSearchParams();
  if (rawDir) query.set("direction", rawDir);
  if (bindingName) query.set("bindingName", bindingName);
  if (scopeKey) query.set("scopeKey", scopeKey);
  const qs = query.toString() ? `?${query.toString()}` : "";

  const res = await requestWorldApi<
    { filters?: WorldHookFilterRule[]; count?: number } | WorldHookFilterRule[]
  >(config, "GET", `/api/world/filters${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const filters = Array.isArray(res.data) ? res.data : (res.data.filters ?? []);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ filters, count: filters.length }, null, 2)}\n`);
  } else if (filters.length === 0) {
    io.stdout.write("暂无持久化双端过滤规则。\n");
  } else {
    const lines = [`持久化双端过滤规则（${filters.length}）：`];
    for (const f of filters) {
      const dir = f.direction ?? "inbound";
      const st = f.enabled ? "已启用" : "已禁用";
      const bindPart = f.bindingName ? ` binding=${f.bindingName}` : "";
      const errPart = f.onError ? ` onError=${f.onError}` : "";
      lines.push(`- ${f.name} [${dir} · ${f.kind} · ${st}] scope=${f.scopeKey}${bindPart}${errPart}`);
      lines.push(`  配置：${JSON.stringify(f.config ?? {})}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/** Lists built-in zero-code filter presets from `/api/world/filters/presets`. */
async function runFilterPresets(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] filter presets [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<{ presets?: FilterPresetItem[] } | FilterPresetItem[]>(
    config,
    "GET",
    "/api/world/filters/presets",
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const presets = Array.isArray(res.data) ? res.data : (res.data.presets ?? []);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ presets, count: presets.length }, null, 2)}\n`);
  } else if (presets.length === 0) {
    io.stdout.write("暂无内置过滤预设。\n");
  } else {
    const lines = [`内置零代码过滤预设（${presets.length}）：`];
    for (const p of presets) {
      const meta = [p.direction, p.kind].filter(Boolean).join(" · ");
      const title = p.label || p.title || p.id;
      const desc = p.description || p.summary;
      lines.push(`- ${p.id}${meta ? ` [${meta}]` : ""} — ${title}`);
      if (desc) lines.push(`  ${desc}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

/** Validates `--on-error` against the chosen filter direction (inbound vs outbound). */
function validateFilterOnError(
  rawOnError: string | undefined,
  direction: WorldHookFilterDirection,
  io: Pick<WorldCliIo, "stderr">,
): { ok: true; onError?: WorldHookFilterOnError } | { ok: false } {
  if (rawOnError === undefined) return { ok: true };
  if (!VALID_FILTER_ON_ERRORS.has(rawOnError)) {
    io.stderr.write("参数 --on-error 必须为 drop、dispatch 或 send。\n");
    return { ok: false };
  }
  if (direction === "outbound" && rawOnError === "dispatch") {
    io.stderr.write("出站过滤（--direction outbound）的 --on-error 仅支持 drop 或 send。\n");
    return { ok: false };
  }
  if (direction === "inbound" && rawOnError === "send") {
    io.stderr.write("入站过滤（--direction inbound）的 --on-error 仅支持 drop 或 dispatch。\n");
    return { ok: false };
  }
  return { ok: true, onError: rawOnError as WorldHookFilterOnError };
}

/** Builds and validates the `config` object for `debounce` or `command` filter kinds. */
function buildFilterKindConfig(
  kind: string,
  strings: Readonly<Record<string, string>>,
  io: Pick<WorldCliIo, "stderr">,
): Record<string, unknown> | null {
  const filterConfig: Record<string, unknown> = {};
  if (kind === "debounce") {
    if (strings["window-ms"] !== undefined) {
      const n = Number(strings["window-ms"]);
      if (!Number.isFinite(n) || n <= 0) {
        io.stderr.write("参数 --window-ms 必须为正整数（毫秒）。\n");
        return null;
      }
      filterConfig.windowMs = Math.floor(n);
    }
    if (strings["max-wait-ms"] !== undefined) {
      const n = Number(strings["max-wait-ms"]);
      if (!Number.isFinite(n) || n <= 0) {
        io.stderr.write("参数 --max-wait-ms 必须为正整数（毫秒）。\n");
        return null;
      }
      filterConfig.maxWaitMs = Math.floor(n);
    }
    return filterConfig;
  }

  const command = strings.command?.trim();
  if (!command) {
    io.stderr.write("command 类型过滤器缺少必填参数 --command <cmd>。\n");
    return null;
  }
  filterConfig.command = command;

  if (strings.args !== undefined) {
    try {
      const parsedArgs = JSON.parse(strings.args) as unknown;
      if (!Array.isArray(parsedArgs) || parsedArgs.some((item) => typeof item !== "string")) {
        io.stderr.write(
          '参数 --args 必须是 JSON 字符串数组，例如：--args \'["script.mjs","--strict"]\'\n',
        );
        return null;
      }
      filterConfig.args = parsedArgs;
    } catch (err) {
      io.stderr.write(
        `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return null;
    }
  }
  if (strings["timeout-ms"] !== undefined) {
    const n = Number(strings["timeout-ms"]);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr.write("参数 --timeout-ms 必须为正整数（毫秒）。\n");
      return null;
    }
    filterConfig.timeoutMs = Math.floor(n);
  }
  return filterConfig;
}

/** Creates or updates a persisted inbound/outbound filter rule. */
async function runFilterSet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: [
      "name",
      "scope",
      "kind",
      "type",
      "direction",
      "binding",
      "on-error",
      "window-ms",
      "max-wait-ms",
      "command",
      "args",
      "timeout-ms",
    ],
    booleanFlags: ["disabled", "enabled", "json"],
    negatableBooleans: ["enabled"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world [--server <url>] filter set <name> --scope <scopeKey|*> --kind debounce|command [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send] [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("filter set 缺少必填参数 <name>。\n");
    return 1;
  }
  const rawDir = parsed.strings.direction?.trim().toLowerCase();
  if (rawDir !== undefined && !VALID_FILTER_DIRECTIONS.has(rawDir)) {
    io.stderr.write("参数 --direction 必须为 inbound 或 outbound。\n");
    return 1;
  }
  const direction: WorldHookFilterDirection = rawDir === "outbound" ? "outbound" : "inbound";
  const kind = (parsed.strings.kind ?? parsed.strings.type)?.trim().toLowerCase();
  if (!kind || !VALID_FILTER_KINDS.has(kind)) {
    io.stderr.write("filter set 缺少或无效的参数 --kind / --type（必须为 debounce 或 command）。\n");
    return 1;
  }
  if (direction === "outbound" && kind === "debounce") {
    io.stderr.write(
      "出站过滤（--direction outbound）不支持 debounce 防抖模式，仅支持 command 外部脚本过滤。\n",
    );
    return 1;
  }

  const onErrorCheck = validateFilterOnError(
    parsed.strings["on-error"]?.trim().toLowerCase(),
    direction,
    io,
  );
  if (!onErrorCheck.ok) return 1;

  const filterConfig = buildFilterKindConfig(kind, parsed.strings, io);
  if (!filterConfig) return 1;

  const scopeKey = parsed.strings.scope?.trim() || "*";
  const bindingName = parsed.strings.binding?.trim();
  const enabled =
    parsed.booleans.disabled === true
      ? false
      : parsed.booleans.enabled !== undefined
        ? parsed.booleans.enabled
        : true;

  const res = await requestWorldApi<
    { filter?: WorldHookFilterRule } & Partial<WorldHookFilterRule>
  >(config, "POST", "/api/world/filters", {
    name,
    scopeKey,
    direction,
    ...(bindingName ? { bindingName } : {}),
    kind,
    config: filterConfig,
    ...(onErrorCheck.onError !== undefined ? { onError: onErrorCheck.onError } : {}),
    enabled,
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const saved = res.data.filter ?? (res.data as WorldHookFilterRule);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const savedDir = saved.direction ?? direction;
    const dirLabel = savedDir === "outbound" ? "出站" : "入站";
    const bindPart = (saved.bindingName ?? bindingName)
      ? ` binding=${saved.bindingName ?? bindingName}`
      : "";
    const errPart = (saved.onError ?? onErrorCheck.onError)
      ? ` onError=${saved.onError ?? onErrorCheck.onError}`
      : "";
    io.stdout.write(
      `✅ 已保存${dirLabel}前置过滤器：${saved.name ?? name} [${savedDir} · ${saved.kind ?? kind} · ${(saved.enabled ?? enabled) ? "已启用" : "已禁用"}] scope=${saved.scopeKey ?? scopeKey}${bindPart}${errPart}\n`,
    );
  }
  return 0;
}

/** Deletes a named filter rule. */
async function runFilterRm(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world [--server <url>] filter rm <name> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write("filter rm 缺少必填参数 <name>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    ok?: boolean;
    deleted?: boolean;
    removed?: boolean;
    name?: string;
  }>(config, "DELETE", `/api/world/filters/${encodeURIComponent(name)}`);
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
        ? `提示：未找到过滤器 ${name}。\n`
        : `✅ 已删除入站前置过滤器：${res.data.name ?? name}\n`,
    );
  }
  return 0;
}

/**
 * Dispatches `penguin world filter|filters <ls|presets|set|add|rm|test|revisions|rollback|sync>` subcommands.
 */
export async function runFilterSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world [--server <url>] filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]",
        "  penguin world [--server <url>] filter presets [--json]",
        "  penguin world [--server <url>] filter set <name> --scope <scopeKey|*> --kind debounce|command",
        "                                 [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send]",
        "                                 [--window-ms <n>] [--max-wait-ms <n>]",
        "                                 [--command <cmd>] [--args '<json>'] [--timeout-ms <n>]",
        "                                 [--disabled] [--json]",
        "  penguin world [--server <url>] filter rm <name> [--json]",
        "  penguin world [--server <url>] filter test <name> [--event <id>] [--scope <scopeKey>] [--json-sample '<json>'] [--json]",
        "  penguin world [--server <url>] filter revisions <name> [--limit <n>] [--json]",
        "  penguin world [--server <url>] filter rollback <name> <rev> [--json]",
        "  penguin world [--server <url>] filter sync <dir> [--scope <scopeKey>] [--direction inbound|outbound] [--disabled] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runFilterLs(subRest, config, io);
  if (sub === "presets") return await runFilterPresets(subRest, config, io);
  if (sub === "set" || sub === "add") return await runFilterSet(subRest, config, io);
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    return await runFilterRm(subRest, config, io);
  }
  if (sub === "test") return await runFilterTest(subRest, config, io);
  if (sub === "revisions" || sub === "rev") return await runFilterRevisions(subRest, config, io);
  if (sub === "rollback") return await runFilterRollback(subRest, config, io);
  if (sub === "sync") return await runFilterSync(subRest, config, io);

  io.stderr.write(`未知的 filter 子命令：${sub}（支持 ls、presets、set、rm、test、revisions、rollback、sync）。\n`);
  return 1;
}
