/**
 * Security governance & recipe guide CLI subcommands for `penguin world --server <url>`:
 * - controllers (ls / grant / revoke)
 * - security (get / set)
 * - guide
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import {
  parseSubcommandArgs,
  requestWorldApi,
  VALID_MEMBER_TOOL_POLICIES,
  type WorldCliIo,
  type WorldGuideResponse,
  type WorldMemberToolPolicy,
  type WorldOverviewResponse,
  type WorldRecentSpeakerRecord,
  type WorldRecipeCard,
  type WorldServerRequestConfig,
  type WorldTrustedControllerRecord,
} from "./http-client.js";

const MEMBER_POLICY_LABELS: Readonly<Record<WorldMemberToolPolicy, string>> = {
  chat_only: "🛡️ 纯聊天最安全（禁止普通群友访问本机文件与终端）",
  web_readonly: "🌐 仅联网只读（允许联网检索与网页总结，禁止本机文件与终端）",
  workspace_readonly: "📖 工作区只读 + 联网（禁止写入与任意终端）",
  inherit: "⚙️ 跟随电脑端权限（高权限注意）",
};

async function runControllersLs(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const accountName = parsed.positionals[0]?.trim();
  if (!accountName) {
    io.stderr.write("controllers ls 缺少必填参数 <accountName>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    accountName: string;
    platform: string;
    botId: string;
    controllers: WorldTrustedControllerRecord[];
    recentSpeakers: WorldRecentSpeakerRecord[];
  }>(config, "GET", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`);
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const ctrls = res.data.controllers ?? [];
  const speakers = res.data.recentSpeakers ?? [];
  const lines = [
    `可信主人列表 — 账号 ${res.data.accountName} (${res.data.platform}/${res.data.botId})`,
    `已授权可信主人（${ctrls.length}）：`,
  ];
  if (ctrls.length === 0) {
    lines.push("  （暂无手机端可信主人，当前仅限电脑端操作）");
  } else {
    for (const c of ctrls) {
      const from = c.sourceChatLabel ? ` · 来自「${c.sourceChatLabel}」` : "";
      lines.push(`  - ${c.label || c.senderId} (ID: ${c.senderId})${from}`);
    }
  }
  lines.push("");
  lines.push(`最近发言成员（${speakers.length}）：`);
  if (speakers.length === 0) {
    lines.push("  （暂无最近发言记录）");
  } else {
    for (const s of speakers) {
      const tag = s.isTrusted ? "[可信主人]" : "[普通成员]";
      lines.push(
        `  - ${tag} ${s.senderLabel || s.senderId} (ID: ${s.senderId}) · 最近在「${s.chatLabel}」发言 ${s.messageCount} 条`,
      );
    }
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runControllersGrant(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["label", "scope", "chat"],
    booleanFlags: ["json"],
  });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const accountName = parsed.positionals[0]?.trim();
  const senderId = parsed.positionals[1]?.trim();
  if (!accountName || !senderId) {
    io.stderr.write("controllers grant 缺少必填参数：<accountName> <senderId>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    ok: boolean;
    accountName: string;
    controllers: WorldTrustedControllerRecord[];
  }>(config, "POST", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`, {
    senderId,
    ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { sourceScopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings.chat?.trim() ? { sourceChatLabel: parsed.strings.chat.trim() } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(
      `✅ 已将 ${parsed.strings.label?.trim() || senderId} (${senderId}) 设为账号「${accountName}」的可信主人（当前共 ${res.data.controllers.length} 位）。\n`,
    );
  }
  return 0;
}

async function runControllersRevoke(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const accountName = parsed.positionals[0]?.trim();
  const senderId = parsed.positionals[1]?.trim();
  if (!accountName || !senderId) {
    io.stderr.write("controllers revoke 缺少必填参数：<accountName> <senderId>。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    ok: boolean;
    removed: boolean;
    accountName: string;
    controllers: WorldTrustedControllerRecord[];
  }>(
    config,
    "DELETE",
    `/api/world/accounts/${encodeURIComponent(accountName)}/controllers/${encodeURIComponent(senderId)}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(
      res.data.removed
        ? `✅ 已撤销 ${senderId} 在账号「${accountName}」的可信主人权限（立即生效，剩余 ${res.data.controllers.length} 位）。\n`
        : `提示：${senderId} 不在账号「${accountName}」的可信主人列表中。\n`,
    );
  }
  return 0;
}

export async function runControllersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> controllers ls <accountName> [--json]",
        "  penguin world --server <url> controllers grant <accountName> <senderId> [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
        "  penguin world --server <url> controllers revoke <accountName> <senderId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "ls" || sub === "list") return await runControllersLs(subRest, config, io);
  if (sub === "grant" || sub === "add") return await runControllersGrant(subRest, config, io);
  if (sub === "revoke" || sub === "rm" || sub === "remove") {
    return await runControllersRevoke(subRest, config, io);
  }
  io.stderr.write(`未知的 controllers 子命令：${sub}（支持 ls、grant、revoke）。\n`);
  return 1;
}

async function runSecurityGet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const accountName = parsed.positionals[0]?.trim();
  if (!accountName) {
    io.stderr.write("security get 缺少必填参数 <accountName>。\n");
    return 1;
  }
  const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const bot = (res.data.bots ?? []).find((b) => b.accountName === accountName);
  const acc = (res.data.accounts ?? []).find((a) => a.name === accountName);
  if (!bot && !acc) {
    io.stderr.write(`未找到机器人账号「${accountName}」。\n`);
    return 1;
  }
  const rawPolicy = bot?.memberToolPolicy ?? acc?.config?.memberToolPolicy;
  const policy: WorldMemberToolPolicy =
    rawPolicy === "web_readonly" || rawPolicy === "workspace_readonly" || rawPolicy === "inherit"
      ? rawPolicy
      : "chat_only";
  const result = {
    accountName,
    platform: bot?.platform ?? acc?.platform,
    botId: bot?.botId ?? acc?.botId,
    memberToolPolicy: policy,
    description: MEMBER_POLICY_LABELS[policy],
  };
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    io.stdout.write(
      [
        `普通群友本机工具安全档位 — 账号 ${accountName}`,
        `  当前档位：${policy}（${MEMBER_POLICY_LABELS[policy]}）`,
        "",
      ].join("\n"),
    );
  }
  return 0;
}

async function runSecuritySet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["policy"],
    booleanFlags: ["json"],
  });
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const accountName = parsed.positionals[0]?.trim();
  const policy = (parsed.strings.policy ?? parsed.positionals[1])?.trim();
  if (!accountName) {
    io.stderr.write("security set 缺少必填参数 <accountName>。\n");
    return 1;
  }
  if (!policy || !VALID_MEMBER_TOOL_POLICIES.has(policy)) {
    io.stderr.write("参数 --policy 必须为 chat_only、web_readonly、workspace_readonly 或 inherit。\n");
    return 1;
  }
  const res = await requestWorldApi<{
    ok: boolean;
    accountName: string;
    memberToolPolicy: WorldMemberToolPolicy;
  }>(config, "PATCH", `/api/world/accounts/${encodeURIComponent(accountName)}/security`, {
    memberToolPolicy: policy,
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const p = res.data.memberToolPolicy;
    io.stdout.write(
      `✅ 已更新账号「${res.data.accountName}」普通群友安全档位：${p}（${MEMBER_POLICY_LABELS[p]}）。\n`,
    );
  }
  return 0;
}

export async function runSecuritySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> security get <accountName> [--json]",
        "  penguin world --server <url> security set <accountName> --policy chat_only|web_readonly|workspace_readonly|inherit [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (sub === "get" || sub === "ls" || sub === "show") {
    return await runSecurityGet(subRest, config, io);
  }
  if (sub === "set") return await runSecuritySet(subRest, config, io);
  io.stderr.write(`未知的 security 子命令：${sub}（支持 get、set）。\n`);
  return 1;
}

function buildLocalFallbackGuide(topic?: string): WorldGuideResponse {
  const all: WorldRecipeCard[] = [
    {
      id: "onboarding",
      topic: "onboarding",
      title: "Day 0 零 WebUI 接入与首消息认主",
      summary:
        "通过 auth status / start / set / owners / claim-owner 完成四类平台接入与首消息认主，严禁明文密钥进聊天。",
      whenToUse: "首次接入外部 IM 或 GitHub App 时使用。",
      atomicSteps: [
        "1. 运行 `auth status` 与 `auth start <platform>` 查看接入步骤。",
        "2. 通过本机终端 `auth set <platform> ...` 安全保存凭据并探活（零回显密钥）。",
        "3. 发首条私聊消息后在本机运行 `auth owners` 与 `auth claim-owner` 认主。",
      ],
      cliExamples: [
        "penguin world --server <url> auth status",
        "penguin world --server <url> auth start telegram",
        "penguin world --server <url> auth owners",
      ],
    },
    {
      id: "multi_group",
      topic: "multi_group",
      title: "4 类高频多群协同配方",
      summary: "平行隔离 per_channel、监听采集+单向播报、审批式跨群共享、私聊指挥台遥控多群。",
      whenToUse: "管理多个项目群/客户群或跨群汇总播报时使用。",
      atomicSteps: [
        "1. 平行隔离：每群独立 `binding set`。",
        "2. 采集播报：源群 `on=off --retain-history` + `history --since-seq` + `cursor set` → 目标群 `call send`。",
        "3. 跨群共享：走 `cross_group_share` 本机审批；私聊指挥台：授予 `controllers grant`。",
      ],
      cliExamples: [
        "penguin world --server <url> history <scopeKey> --since-seq 0",
        "penguin world --server <url> call send <targetScope> --text '汇总...'",
      ],
    },
    {
      id: "group_timing",
      topic: "group_timing",
      title: "群聊自定义有状态回复时机（双端脚本 Hook：入站 30% 概率/合批 + 出站脱敏/草稿拦截）",
      summary:
        "基于四象限 ③ InboundFilter(drop/defer/dispatch) 与 ④ OutboundFilter(drop/send, fail-closed) + ①/② 主动收发自由拼装。",
      whenToUse:
        "实现 30% 概率群触发、出站自动脱敏/草稿拦截、连发合批、VIP 发图或 3 分钟无人答介入时使用。",
      atomicSteps: [
        "1. 30% 概率触发：`filter set prob30 --direction inbound --kind command`（`ctx.mentioned || Math.random() < 0.3 ? dispatch : drop`）。",
        "2. 出站脱敏/拦草稿：`filter set redact --direction outbound --kind command --on-error drop`（默认 fail-closed）。",
        "3. 连发合批：`filter set batch --direction inbound --kind debounce --window-ms 3000`。",
      ],
      cliExamples: [
        "penguin world --server <url> binding set --name b1 --scope <scopeKey> --session <sid> --inbound-script 'node prob30.mjs' --outbound-script 'node redact.mjs'",
        "penguin world --server <url> filter ls --direction outbound",
      ],
    },
    {
      id: "router_worker",
      topic: "router_worker",
      title: "Router-Worker 并发研发与直通闭环",
      summary:
        "per_account 轻量 Router 分诊 + 独立 Worker Session + handover 精确直通 PR + 审批合并 + release 回落。",
      whenToUse: "多任务并发维护 GitHub PR/Issue 或 IM 指挥仓库研发时使用。",
      atomicSteps: [
        "1. 账号设为 `per_account` 绑定轻量 Router Session。",
        "2. 派发隔离 Worker Session 后执行 `handover <prScope> --session <workerSessionId>` 精确直通。",
        "3. 合并 PR 走 `github_pr_merge` 审批，完成后执行 `handover <prScope> --release` 回落 Router。",
      ],
      cliExamples: [
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --session sess_w43",
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --release",
      ],
    },
    {
      id: "cli_atoms",
      topic: "cli_atoms",
      title: "四象限原子 CLI 自由拼装指南",
      summary:
        "① ls/history/cursor + ② call send/reply/<action>（无绑定解耦）× ③/④ binding & filter 双端脚本 Hook。",
      whenToUse: "编写自动化脚本或组合长尾定制工作流时使用。",
      atomicSteps: [
        "1. 所有原子子命令支持 `--json` 稳定输出。",
        "2. 配合 `explain` 无副作用预演规则与能力矩阵。",
      ],
      cliExamples: [
        "penguin world --server <url> status --json",
        "penguin world --server <url> binding ls --json",
      ],
    },
  ];
  const norm = topic?.trim().toLowerCase() ?? "";
  const filtered = norm
    ? all.filter(
        (r) =>
          r.topic === norm ||
          r.title.toLowerCase().includes(norm) ||
          r.summary.toLowerCase().includes(norm),
      )
    : all;
  return {
    ...(topic ? { topic } : {}),
    overview:
      "Penguin × World 四象限协作配方总览（本地兜底摘要；完整建模见 docs/world-product-modeling.md）。",
    modelingDocPath: "docs/world-product-modeling.md",
    recipes: filtered.length > 0 ? filtered : all,
  };
}

function formatGuideResponse(guide: WorldGuideResponse): string {
  const lines: string[] = [
    `Penguin × World 协作配方指南${guide.topic ? `（主题：${guide.topic}）` : ""}`,
    `总览：${guide.overview}`,
    `建模文档：${guide.modelingDocPath}`,
    "",
  ];
  for (const r of guide.recipes) {
    lines.push(`=== [${r.topic}] ${r.title} ===`);
    lines.push(`摘要：${r.summary}`);
    lines.push(`适用场景：${r.whenToUse}`);
    if (r.atomicSteps.length > 0) {
      lines.push("原子拼装步骤：");
      for (const step of r.atomicSteps) lines.push(`  - ${step}`);
    }
    if (r.cliExamples.length > 0) {
      lines.push("CLI 示例：");
      for (const ex of r.cliExamples) lines.push(`  $ ${ex}`);
    }
    if (r.safetyNotes && r.safetyNotes.length > 0) {
      lines.push("安全边界：");
      for (const note of r.safetyNotes) lines.push(`  ! ${note}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

export async function runGuideSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> guide [onboarding|multi_group|group_timing|router_worker|cli_atoms|<关键词>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const topic = parsed.positionals[0]?.trim();
  const qs = topic ? `?topic=${encodeURIComponent(topic)}` : "";
  const res = await requestWorldApi<WorldGuideResponse>(config, "GET", `/api/world/guide${qs}`);
  const guide: WorldGuideResponse = res.ok ? res.data : buildLocalFallbackGuide(topic);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(guide, null, 2)}\n`);
  } else {
    io.stdout.write(formatGuideResponse(guide));
  }
  return 0;
}
