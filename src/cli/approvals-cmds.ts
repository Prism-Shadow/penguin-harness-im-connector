/**
 * Local approval queue CLI subcommands for `penguin world --server <url>`:
 * - approvals ls / approve / reject
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import {
  parseSubcommandArgs,
  requestWorldApi,
  VALID_APPROVAL_STATUSES,
  type WorldApprovalDeliveryResult,
  type WorldApprovalRecord,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./http-client.js";

async function runApprovalsLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["status"],
    booleanFlags: ["json"],
  });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const status = parsed.strings.status?.trim();
  if (status && !VALID_APPROVAL_STATUSES.has(status)) {
    io.stderr.write("参数 --status 必须为 pending、approved 或 rejected。\n");
    return 1;
  }
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  const res = await requestWorldApi<{
    approvals: WorldApprovalRecord[];
    pendingCount: number;
  }>(config, "GET", `/api/world/approvals${qs}`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const list = res.data.approvals ?? [];
  if (list.length === 0) {
    io.stdout.write("暂无符合条件的本机审批项。\n");
    return 0;
  }
  const lines = [`本机审批列表（共 ${list.length} 条，待处理 ${res.data.pendingCount} 条）：`];
  for (const a of list) {
    const st = a.status === "pending" ? "待确认" : a.status === "approved" ? "已批准" : "已拒绝";
    lines.push(`- ${a.id} [v${a.viewVersion ?? 1} · ${st}] ${a.kindLabel || a.kind}：${a.title}`);
    lines.push(`  说明：${a.summary}`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runApprovalsResolve(
  decision: "approve" | "reject",
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["version", "note"],
    booleanFlags: ["json"],
  });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const approvalId = parsed.positionals[0]?.trim();
  if (!approvalId) {
    io.stderr.write(`approvals ${decision} 缺少必填参数 <id>。\n`);
    return 1;
  }
  let viewVersion: number | undefined;
  if (parsed.strings.version !== undefined) {
    const n = Number(parsed.strings.version);
    if (!Number.isInteger(n) || n < 1) {
      io.stderr.write("参数 --version 必须为正整数。\n");
      return 1;
    }
    viewVersion = n;
  }
  const res = await requestWorldApi<{
    approval: WorldApprovalRecord;
    effect?: {
      applied: boolean;
      summary: string;
      newSessionId?: string;
      deliveryResults?: WorldApprovalDeliveryResult[];
    };
    duplicate?: boolean;
  }>(config, "POST", `/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    decision,
    ...(viewVersion !== undefined ? { viewVersion } : {}),
    ...(parsed.strings.note?.trim() ? { note: parsed.strings.note.trim() } : {}),
    interactionId: `cli_${approvalId}_${decision}_${Date.now().toString(36)}`,
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const a = res.data.approval;
  const eff = res.data.effect;
  const lines = [
    `${decision === "approve" ? "✅ 已批准" : "🛑 已拒绝"}审批 ${a.id}（${a.title}，当前版本 v${a.viewVersion ?? 1}）`,
  ];
  if (eff?.summary) lines.push(`  结果：${eff.summary}`);
  if (eff?.newSessionId) lines.push(`  新会话 ID：${eff.newSessionId}`);
  if (eff?.deliveryResults && eff.deliveryResults.length > 0) {
    lines.push("  进群通知送达明细：");
    for (const item of eff.deliveryResults) {
      lines.push(
        `    ${item.delivered ? "✅ 已通知" : "⚠️ 未发进群通知"}「${item.chatLabel}」${item.reason ? ` — ${item.reason}` : ""}`,
      );
    }
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

export async function runApprovalsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> approvals ls [--status pending|approved|rejected] [--json]",
        "  penguin world --server <url> approvals approve <id> [--version <n>] [--note <text>] [--json]",
        "  penguin world --server <url> approvals reject <id> [--version <n>] [--note <text>] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runApprovalsLs(subRest, config, io);
  if (sub === "approve" || sub === "reject") {
    return await runApprovalsResolve(sub, subRest, config, io);
  }
  io.stderr.write(`未知的 approvals 子命令：${sub}（支持 ls、approve、reject）。\n`);
  return 1;
}
