/**
 * Passive binding (`binding` / `hook`) CLI subcommands for `penguin world`.
 *
 * Manages Scope-to-Session mount rules (`ls`, `set`, `rm`, `explain`), including
 * automatic creation of attached inbound/outbound script hooks (`--inbound-script`,
 * `--outbound-script`).
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import { formatBindingsList } from "./formatters.js";
import {
  deriveScopeParts,
  parseCommandScriptString,
  parseSubcommandArgs,
  requestWorldApi,
  VALID_BACK_MODES,
  VALID_CHAT_KINDS,
  VALID_EMIT_MODES,
  VALID_OFFLINE_CATCHUP_MODES,
  VALID_ON_MODES,
  VALID_PLATFORMS,
  type ParsedSubcommandArgs,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldCliIo,
  type WorldCompatibilityResult,
  type WorldEmitMode,
  type WorldHookFilterDirection,
  type WorldHookFilterRule,
  type WorldOfflineCatchUpMode,
  type WorldOnMode,
  type WorldOverviewResponse,
  type WorldServerRequestConfig,
} from "./http-client.js";

/** Generates a deterministic binding name when attaching inline script filters without `--name`. */
function deriveAutoBindingName(scopeKey: string): string {
  const slug = scopeKey
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 72);
  return `bind_${slug || "scope"}`;
}

/** Creates or updates a command-type inbound/outbound script filter attached to a binding. */
async function upsertBindingScriptFilter(
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stderr">,
  params: {
    bindingName: string;
    scopeKey: string;
    direction: WorldHookFilterDirection;
    rawScript: string;
  },
): Promise<string | null> {
  const parsedCmd = parseCommandScriptString(params.rawScript);
  const flagName = params.direction === "inbound" ? "--inbound-script" : "--outbound-script";
  const label = params.direction === "inbound" ? "入站" : "出站";
  if (!parsedCmd) {
    io.stderr.write(`参数 ${flagName} 不能为空。\n`);
    return null;
  }
  const filterName = `${params.bindingName}:${params.direction}`;
  const fRes = await requestWorldApi<{ filter?: WorldHookFilterRule }>(
    config,
    "POST",
    "/api/world/filters",
    {
      name: filterName,
      scopeKey: params.scopeKey,
      direction: params.direction,
      bindingName: params.bindingName,
      kind: "command",
      config: {
        command: parsedCmd.command,
        ...(parsedCmd.args.length > 0 ? { args: parsedCmd.args } : {}),
      },
      onError: "drop",
      enabled: true,
    },
  );
  if (!fRes.ok) {
    io.stderr.write(`创建${label}绑定脚本过滤规则失败：${fRes.message}\n`);
    return null;
  }
  return filterName;
}

/** Lists all configured Scope-to-Session bindings from `/api/world/overview`. */
async function runBindingLs(
  cmd: string,
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write(`用法：penguin world [--server <url>] ${cmd} ls [--json]\n`);
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const bindings = res.data.bindings ?? [];
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ bindings, count: bindings.length }, null, 2)}\n`);
  } else {
    io.stdout.write(formatBindingsList(bindings));
  }
  return 0;
}

interface ValidatedBindingSetInput {
  scopeKey: string;
  sessionId: string;
  platform: string;
  botId: string;
  chatKind: WorldChatKind;
  effectiveBindingName?: string;
  chatLabel?: string;
  topicLabel?: string;
  rawOn?: WorldOnMode;
  rawBack?: WorldBackMode;
  rawEmit?: WorldEmitMode;
  rawOfflineCatchUp?: WorldOfflineCatchUpMode;
  rawInboundScript?: string;
  rawOutboundScript?: string;
  inboundFilterName?: string;
  outboundFilterName?: string;
}

function parseOptionalEnumFlag<T extends string>(
  raw: string | undefined,
  allowed: ReadonlySet<string>,
  errorMessage: string,
  io: Pick<WorldCliIo, "stderr">,
): { ok: true; value?: T } | { ok: false } {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === undefined) return { ok: true };
  if (!allowed.has(normalized)) {
    io.stderr.write(`${errorMessage}\n`);
    return { ok: false };
  }
  return { ok: true, value: normalized as T };
}

function omitUndefinedFields<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

/** Validates required and enum flags for `binding set` and derives scope metadata. */
function validateBindingSetArgs(
  parsed: ParsedSubcommandArgs,
  io: Pick<WorldCliIo, "stderr">,
): ValidatedBindingSetInput | null {
  const scopeKey = parsed.strings.scope?.trim();
  const sessionId = parsed.strings.session?.trim();
  if (!scopeKey) {
    io.stderr.write("binding set 缺少必填参数 --scope <scopeKey>。\n");
    return null;
  }
  if (!sessionId) {
    io.stderr.write("binding set 缺少必填参数 --session <sessionId>。\n");
    return null;
  }

  const derived = deriveScopeParts(scopeKey);
  const platform = parsed.strings.platform?.trim().toLowerCase() || derived.platform;
  if (!platform || (!VALID_PLATFORMS.has(platform) && platform !== "board")) {
    io.stderr.write(
      "无法识别平台类型：请通过 --platform 指定 qq/feishu/telegram/discord/wechat/github，或使用 <platform>/<botId>/<group|private|repo>/<id> 格式的 --scope。\n",
    );
    return null;
  }

  const chatKindRes = parseOptionalEnumFlag<WorldChatKind>(
    parsed.strings["chat-kind"], VALID_CHAT_KINDS, "参数 --chat-kind 必须为 group 或 private。", io,
  );
  const onRes = parseOptionalEnumFlag<WorldOnMode>(
    parsed.strings.on, VALID_ON_MODES, "参数 --on 必须为 off、mention 或 all。", io,
  );
  const backRes = parseOptionalEnumFlag<WorldBackMode>(
    parsed.strings.back, VALID_BACK_MODES, "参数 --back 必须为 off、reply 或 send。", io,
  );
  const emitRes = parseOptionalEnumFlag<WorldEmitMode>(
    parsed.strings.emit, VALID_EMIT_MODES, "参数 --emit 必须为 final 或 each。", io,
  );
  const catchUpRes = parseOptionalEnumFlag<WorldOfflineCatchUpMode>(
    parsed.strings["offline-catchup"],
    VALID_OFFLINE_CATCHUP_MODES,
    "参数 --offline-catchup 必须为 skip_to_now、digest_batch 或 replay_recent。",
    io,
  );
  if (!chatKindRes.ok || !onRes.ok || !backRes.ok || !emitRes.ok || !catchUpRes.ok) return null;

  const explicitName = parsed.strings.name?.trim() || parsed.positionals[0]?.trim();
  const rawInboundScript = parsed.strings["inbound-script"]?.trim() || undefined;
  const rawOutboundScript = parsed.strings["outbound-script"]?.trim() || undefined;
  const effectiveBindingName =
    explicitName || (rawInboundScript || rawOutboundScript ? deriveAutoBindingName(scopeKey) : undefined);

  return omitUndefinedFields<ValidatedBindingSetInput>({
    scopeKey,
    sessionId,
    platform,
    botId: parsed.strings.bot?.trim() || parsed.strings["bot-id"]?.trim() || derived.botId || "default",
    chatKind: chatKindRes.value ?? derived.chatKind ?? "group",
    effectiveBindingName,
    chatLabel: parsed.strings["chat-label"]?.trim() || derived.chatLabel,
    topicLabel: parsed.strings.topic?.trim() || derived.topicLabel,
    rawOn: onRes.value,
    rawBack: backRes.value,
    rawEmit: emitRes.value,
    rawOfflineCatchUp: catchUpRes.value,
    rawInboundScript,
    rawOutboundScript,
    inboundFilterName: parsed.strings["inbound-filter"]?.trim() || undefined,
    outboundFilterName: parsed.strings["outbound-filter"]?.trim() || undefined,
  });
}

/** Formats human-readable confirmation output after saving a binding rule. */
function formatBindingSavedOutput(
  data: { binding?: WorldBindingRecord; compatibility?: WorldCompatibilityResult },
  inboundFilterName?: string,
  outboundFilterName?: string,
): string {
  const b = data.binding;
  if (!b) return "已保存空间挂载规则。\n";
  const kind = b.chatKind === "private" ? "私聊" : "群聊";
  const filterParts: string[] = [];
  const inF = b.inboundFilter ?? inboundFilterName;
  const outF = b.outboundFilter ?? outboundFilterName;
  if (inF) filterParts.push(`入站脚本=${inF}`);
  if (outF) filterParts.push(`出站脚本=${outF}`);
  const catchUpPart = b.offlineCatchUp ? ` | 离线追平=${b.offlineCatchUp}` : "";
  const lines = [
    `已保存空间挂载规则：${b.name}`,
    `  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${b.topicLabel ? ` / ${b.topicLabel}` : ""})`,
    `  会话：${b.sessionId}`,
    `  策略：on=${b.on}${b.observe ? " (全量观察)" : ""} | back=${b.back} | emit=${b.emit} | split=${b.split ? "开" : "关"} | markdown=${b.markdown ? "开" : "关"} | 历史留存=${b.retainHistory ? "开" : "关"} | 主动工具=${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报=${b.syncDesktopOutput ? "开" : "关"}${catchUpPart}`,
    ...(filterParts.length > 0 ? [`  脚本 Hook：${filterParts.join(" | ")}`] : []),
  ];
  const warnings = data.compatibility?.warnings ?? b.compatibility?.warnings ?? [];
  for (const w of warnings) {
    lines.push(`  注意：${w}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Creates or updates a Scope-to-Session binding rule and optional attached script hooks. */
async function runBindingSet(
  cmd: string,
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: [
      "scope",
      "session",
      "name",
      "platform",
      "bot",
      "bot-id",
      "chat-kind",
      "chat-label",
      "topic",
      "on",
      "back",
      "emit",
      "inbound-filter",
      "outbound-filter",
      "inbound-script",
      "outbound-script",
      "offline-catchup",
    ],
    booleanFlags: [
      "observe",
      "split",
      "markdown",
      "retain-history",
      "allow-proactive-tool",
      "sync-desktop-output",
      "json",
    ],
    negatableBooleans: [
      "observe",
      "split",
      "markdown",
      "retain-history",
      "allow-proactive-tool",
      "sync-desktop-output",
    ],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      `用法：penguin world [--server <url>] ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--allow-proactive-tool|--no-allow-proactive-tool] [--sync-desktop-output|--no-sync-desktop-output] [--offline-catchup skip_to_now|digest_batch|replay_recent] [--inbound-filter <name>] [--outbound-filter <name>] [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]\n`,
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  const input = validateBindingSetArgs(parsed, io);
  if (!input) return 1;

  let inboundFilterName = input.inboundFilterName;
  let outboundFilterName = input.outboundFilterName;

  if (input.rawInboundScript) {
    const created = await upsertBindingScriptFilter(config, io, {
      bindingName: input.effectiveBindingName!,
      scopeKey: input.scopeKey,
      direction: "inbound",
      rawScript: input.rawInboundScript,
    });
    if (!created) return 1;
    inboundFilterName = created;
  }
  if (input.rawOutboundScript) {
    const created = await upsertBindingScriptFilter(config, io, {
      bindingName: input.effectiveBindingName!,
      scopeKey: input.scopeKey,
      direction: "outbound",
      rawScript: input.rawOutboundScript,
    });
    if (!created) return 1;
    outboundFilterName = created;
  }

  const payload: Record<string, unknown> = {
    scopeKey: input.scopeKey,
    sessionId: input.sessionId,
    platform: input.platform,
    botId: input.botId,
    chatKind: input.chatKind,
    ...(input.effectiveBindingName ? { name: input.effectiveBindingName } : {}),
    ...(input.chatLabel ? { chatLabel: input.chatLabel } : {}),
    ...(input.topicLabel ? { topicLabel: input.topicLabel } : {}),
    ...(input.rawOn ? { on: input.rawOn } : {}),
    ...(input.rawBack ? { back: input.rawBack } : {}),
    ...(input.rawEmit ? { emit: input.rawEmit } : {}),
    ...(parsed.booleans.observe !== undefined ? { observe: parsed.booleans.observe } : {}),
    ...(parsed.booleans.split !== undefined ? { split: parsed.booleans.split } : {}),
    ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
    ...(parsed.booleans["retain-history"] !== undefined
      ? { retainHistory: parsed.booleans["retain-history"] }
      : {}),
    ...(parsed.booleans["allow-proactive-tool"] !== undefined
      ? { allowProactiveTool: parsed.booleans["allow-proactive-tool"] }
      : {}),
    ...(parsed.booleans["sync-desktop-output"] !== undefined
      ? { syncDesktopOutput: parsed.booleans["sync-desktop-output"] }
      : {}),
    ...(inboundFilterName ? { inboundFilter: inboundFilterName } : {}),
    ...(outboundFilterName ? { outboundFilter: outboundFilterName } : {}),
    ...(input.rawOfflineCatchUp ? { offlineCatchUp: input.rawOfflineCatchUp } : {}),
  };

  const res = await requestWorldApi<{
    binding?: WorldBindingRecord;
    compatibility?: WorldCompatibilityResult;
  }>(config, "POST", "/api/world/bindings", payload);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  io.stdout.write(
    parsed.booleans.json
      ? `${JSON.stringify(res.data, null, 2)}\n`
      : formatBindingSavedOutput(res.data, inboundFilterName, outboundFilterName),
  );
  return 0;
}

/** Removes a named binding rule and optionally purges its local retained history. */
async function runBindingRm(
  cmd: string,
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["name"],
    booleanFlags: ["purge-history", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      `用法：penguin world [--server <url>] ${cmd} rm <name> [--purge-history] [--json]\n`,
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
  if (!name) {
    io.stderr.write(`${cmd} rm 缺少必填参数 <name>。\n`);
    return 1;
  }
  const suffix = parsed.booleans["purge-history"] ? "?purgeHistory=true" : "";
  const res = await requestWorldApi<{ ok?: boolean; name?: string }>(
    config,
    "DELETE",
    `/api/world/bindings/${encodeURIComponent(name)}${suffix}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  io.stdout.write(
    parsed.booleans.json
      ? `${JSON.stringify(res.data, null, 2)}\n`
      : `已删除空间挂载规则：${res.data.name ?? name}\n`,
  );
  return 0;
}

/**
 * Dispatches `penguin world binding|hook <ls|set|rm|explain>` subcommands.
 */
export async function runBindingSubcommand(
  cmd: string,
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
  onExplain?: (subRest: readonly string[]) => Promise<number>,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        `用法：penguin world [--server <url>] ${cmd} <ls|set|rm|explain> [参数...]`,
        `  ${cmd} ls [--json]`,
        `  ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--offline-catchup skip_to_now|digest_batch|replay_recent] [--inbound-filter <name>] [--outbound-filter <name>] [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]`,
        `  ${cmd} rm <name> [--purge-history] [--json]`,
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runBindingLs(cmd, subRest, config, io);
  if (sub === "set") return await runBindingSet(cmd, subRest, config, io);
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    return await runBindingRm(cmd, subRest, config, io);
  }
  if (sub === "explain" && onExplain) return await onExplain(subRest);

  io.stderr.write(`未知的 ${cmd} 子命令：${sub}（支持 ls、set、rm、explain）。\n`);
  return 1;
}
