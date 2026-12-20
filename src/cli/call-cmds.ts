/**
 * Active-push `call` CLI subcommand handlers (`call send`, `call reply`, `call <action>`)
 * for `penguin world --server <url>`.
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseSubcommandArgs,
  requestWorldApi,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./http-client.js";

function formatCallActionResultLines(action: string, result: Record<string, unknown>): string[] {
  if (action === "github.pr.files" && Array.isArray(result.files)) {
    const files = result.files.filter(
      (f): f is Record<string, unknown> => f !== null && typeof f === "object" && !Array.isArray(f),
    );
    const out = [`  变更文件（${files.length} 个）：`];
    for (const f of files.slice(0, 30)) {
      const name = typeof f.filename === "string" ? f.filename : "(unknown)";
      const status = typeof f.status === "string" ? f.status : "modified";
      const add = typeof f.additions === "number" ? f.additions : 0;
      const del = typeof f.deletions === "number" ? f.deletions : 0;
      out.push(`    - ${name} [${status}] (+${add}/-${del})`);
    }
    if (files.length > 30) {
      out.push(`    ... 其余 ${files.length - 30} 个文件已省略（加 --json 查看完整输出）`);
    }
    return out;
  }

  if (action === "github.pr.checks") {
    const out: string[] = [];
    const summaryState =
      typeof result.state === "string"
        ? result.state
        : typeof result.conclusion === "string"
          ? result.conclusion
          : undefined;
    if (summaryState) {
      out.push(`  总体检查状态：${summaryState}`);
    }
    const checks = Array.isArray(result.checkRuns)
      ? result.checkRuns
      : Array.isArray(result.checks)
        ? result.checks
        : [];
    const validChecks = checks.filter(
      (c): c is Record<string, unknown> => c !== null && typeof c === "object" && !Array.isArray(c),
    );
    if (validChecks.length > 0) {
      out.push(`  检查项（${validChecks.length} 个）：`);
      for (const c of validChecks.slice(0, 20)) {
        const name = typeof c.name === "string" ? c.name : "(check)";
        const status = typeof c.status === "string" ? c.status : "";
        const conclusion = typeof c.conclusion === "string" ? c.conclusion : "";
        out.push(`    - ${name}: ${conclusion || status || "unknown"}`);
      }
      return out;
    }
  }

  if (action === "discord.commands.sync") {
    const scope = typeof result.scope === "string" ? result.scope : "global";
    const guildPart = typeof result.guildId === "string" ? ` (Guild: ${result.guildId})` : "";
    const cmds = Array.isArray(result.commands)
      ? result.commands.filter((c): c is string => typeof c === "string")
      : [];
    return [
      `  注册范围：${scope}${guildPart}`,
      `  已同步斜杠命令（${cmds.length}）：${cmds.map((c) => `/${c}`).join("、") || "无"}`,
    ];
  }

  if (action === "github.issue.create") {
    const out: string[] = [];
    if (result.number !== undefined) out.push(`  新 Issue 编号：#${String(result.number)}`);
    if (typeof result.htmlUrl === "string" || typeof result.url === "string") {
      out.push(`  链接：${String(result.htmlUrl ?? result.url)}`);
    }
    if (typeof result.scopeKey === "string") out.push(`  空间标识：${result.scopeKey}`);
    if (out.length > 0) return out;
  }

  return [`  返回结果：${JSON.stringify(result, null, 2)}`];
}

async function runCallReply(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "to", "text", "session"],
    booleanFlags: ["markdown", "json"],
    negatableBooleans: ["markdown"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  const replyToMessageId = parsed.strings.to?.trim();
  const text = parsed.strings.text ?? "";
  if (!scopeKey) {
    io.stderr.write("call reply 缺少目标空间 <scopeKey>。\n");
    return 1;
  }
  if (!replyToMessageId) {
    io.stderr.write("call reply 缺少必填参数 --to <eventId>。\n");
    return 1;
  }
  if (!text.trim()) {
    io.stderr.write("call reply 缺少必填参数 --text <msg>。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    scopeKey,
    text,
    replyToMessageId,
    ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
    ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
  };
  const res = await requestWorldApi<{
    ok: boolean;
    code?: string;
    reason: string;
    receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
    delivery?: { state: string; stateLabel?: string };
  }>(config, "POST", "/api/world/runtime/send", payload);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const rec = res.data.receipt;
    const dlv = res.data.delivery;
    io.stdout.write(
      [
        `✅ 已原路引用回复至 ${scopeKey}（目标消息：${replyToMessageId}）`,
        `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
        ...(rec?.id
          ? [
              `  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`,
            ]
          : []),
        `  说明：${res.data.reason}`,
        "",
      ].join("\n"),
    );
  } else {
    io.stderr.write(`原路回复被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
  }
  return res.data.ok ? 0 : 1;
}

async function runCallSend(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "text", "session"],
    repeatableStringFlags: ["image", "file"],
    booleanFlags: ["markdown", "json"],
    negatableBooleans: ["markdown"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  const text = parsed.strings.text ?? "";
  const rawImages = parsed.stringLists.image ?? [];
  const rawFiles = parsed.stringLists.file ?? [];
  if (!scopeKey) {
    io.stderr.write("call send 缺少目标空间 <scopeKey>。\n");
    return 1;
  }
  if (!text.trim() && rawImages.length === 0 && rawFiles.length === 0) {
    io.stderr.write("call send 需要至少提供 --text <msg>、--image <path> 或 --file <path> 之一。\n");
    return 1;
  }

  const baseCwd = io.cwd ?? process.cwd();
  const attachments: Array<{ kind: "image" | "file"; filePath: string; fileName: string }> = [];
  for (const imgPath of rawImages) {
    const resolved = path.isAbsolute(imgPath) ? imgPath : path.resolve(baseCwd, imgPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      io.stderr.write(`图片路径不存在或不是有效文件：${imgPath}\n`);
      return 1;
    }
    attachments.push({ kind: "image", filePath: resolved, fileName: path.basename(resolved) });
  }
  for (const filePath of rawFiles) {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseCwd, filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      io.stderr.write(`文件路径不存在或不是有效文件：${filePath}\n`);
      return 1;
    }
    attachments.push({ kind: "file", filePath: resolved, fileName: path.basename(resolved) });
  }

  const payload: Record<string, unknown> = {
    scopeKey,
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
    ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
  };
  const res = await requestWorldApi<{
    ok: boolean;
    code?: string;
    reason: string;
    receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
    delivery?: { state: string; stateLabel?: string };
  }>(config, "POST", "/api/world/runtime/send", payload);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const rec = res.data.receipt;
    const dlv = res.data.delivery;
    io.stdout.write(
      [
        `✅ 已发送消息至 ${scopeKey}`,
        `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
        ...(rec?.id
          ? [
              `  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`,
            ]
          : []),
        `  说明：${res.data.reason}`,
        "",
      ].join("\n"),
    );
  } else {
    io.stderr.write(`发送被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
  }
  return res.data.ok ? 0 : 1;
}

async function runCallAction(
  actionName: string,
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "args", "event"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      `用法：penguin world --server <url> call ${actionName} <scopeKey> [--args '<json>'] [--event <id>] [--json]\n`,
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write(`call ${actionName} 缺少目标空间 <scopeKey>。\n`);
    return 1;
  }
  let actionArgs: Record<string, unknown> | undefined;
  if (parsed.strings.args !== undefined) {
    try {
      const parsedJson = JSON.parse(parsed.strings.args) as unknown;
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        io.stderr.write('参数 --args 必须是 JSON 对象，例如：--args \'{"emoji":"1"}\'\n');
        return 1;
      }
      actionArgs = parsedJson as Record<string, unknown>;
    } catch (err) {
      io.stderr.write(
        `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  const res = await requestWorldApi<{
    ok: boolean;
    status: string;
    action: string;
    scopeKey: string;
    viaTransport?: boolean;
    result?: Record<string, unknown>;
    reason: string;
    unlockHint?: string;
    errorCode?: string;
  }>(config, "POST", "/api/world/runtime/action", {
    scopeKey,
    action: actionName,
    ...(actionArgs ? { args: actionArgs } : {}),
    ...(parsed.strings.event?.trim() ? { eventId: parsed.strings.event.trim() } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `✅ 已执行动作 ${res.data.action}（${res.data.scopeKey}）${res.data.viaTransport ? " [实网通道]" : ""}`,
      `  说明：${res.data.reason}`,
    ];
    if (res.data.result && Object.keys(res.data.result).length > 0) {
      lines.push(...formatCallActionResultLines(res.data.action, res.data.result));
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    const lines = [
      `动作 ${res.data.action} 未执行（${res.data.errorCode ?? res.data.status}）：${res.data.reason}`,
    ];
    if (res.data.unlockHint) {
      lines.push(`解锁提示：${res.data.unlockHint}`);
    }
    io.stderr.write(`${lines.join("\n")}\n`);
  }
  return res.data.ok ? 0 : 1;
}

export async function runCallSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call <action> <scopeKey> [--args '<json>'] [--event <id>] [--json]",
        "",
        "示例：",
        "  penguin world --server <url> call reply qq/bot1/group/10001 --to ev_12 --text '补充回答...'",
        "  penguin world --server <url> call github.pr.files github/<botId>/repo/<owner>/<repo>/pr/12",
        "  penguin world --server <url> call github.pr.checks github/<botId>/repo/<owner>/<repo>/pr/12",
        '  penguin world --server <url> call github.issue.create github/<botId>/repo/<owner>/<repo> --args \'{"title":"Bug","body":"..."}\'',
        "  penguin world --server <url> call discord.commands.sync discord/<botId>/group/<channelId>",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const [actionName, ...subRest] = rest;
  if (!actionName) {
    io.stderr.write(
      "call 缺少动作名，例如：call send <scopeKey> --text ...、call reply <scopeKey> --to <eventId> --text ... 或 call qq.group.state <scopeKey>。\n",
    );
    return 1;
  }
  if (actionName === "reply") return await runCallReply(subRest, config, io);
  if (actionName === "send") return await runCallSend(subRest, config, io);
  return await runCallAction(actionName, subRest, config, io);
}
