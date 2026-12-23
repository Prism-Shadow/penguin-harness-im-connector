/**
 * Authentication & onboarding CLI subcommands for `penguin world`:
 * - `auth status`: view connected bots, credentials status, and pending owner claims
 * - `auth start`: print step-by-step onboarding guidance for a platform
 * - `auth login`: terminal QR-code login for QQ / WeChat
 * - `auth onetime`: issue a 5-minute single-use local credential form URL
 * - `auth set`: save platform credentials (supports muted `--prompt` stdin without secret echo)
 * - `auth owners` / `auth claim-owner`: first-message owner claim flow
 *
 * Strict DAG rule: MUST NOT import `./world-entry.js` or sibling command files.
 */
import { runAuthLogin } from "./auth-qr.js";
import {
  formatSafeBaseUrl,
  parseSubcommandArgs,
  redactSecret,
  requestWorldApi,
  VALID_GRANULARITIES,
  VALID_GROUP_JOIN_POLICIES,
  VALID_PLATFORMS,
  type WorldAccountRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldBindingRecord,
  type WorldCliIo,
  type WorldOneTimeAuthSubmit,
  type WorldPendingOwnerClaim,
  type WorldServerRequestConfig,
} from "./http-client.js";
import { createStdinSecretReader } from "./stdin-secret.js";

async function runAuthStatus(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> auth status [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<
    | {
        accounts?: WorldAuthAccountSummary[];
        pendingOwners?: WorldPendingOwnerClaim[];
        pendingOwnerClaims?: WorldPendingOwnerClaim[];
        securityNotice?: string;
      }
    | WorldAuthAccountSummary[]
  >(config, "GET", "/api/world/auth/status");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const accounts = Array.isArray(res.data) ? res.data : (res.data.accounts ?? []);
  const pendingOwnerClaims = Array.isArray(res.data)
    ? []
    : (res.data.pendingOwners ?? res.data.pendingOwnerClaims ?? []);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const lines = [`World 接入状态（共 ${accounts.length} 个账号）：`];
  if (accounts.length === 0) {
    lines.push(
      "  （尚未接入任何机器人，请运行 `penguin world --server <url> auth start <platform>` 获取引导）",
    );
  } else {
    for (const a of accounts) {
      const online = a.connected ? "✅ 在线" : a.enabled ? "⏳ 未连接" : "⏸ 已停用";
      const creds = a.hasCredentials ? "凭据已配置" : "缺少凭据";
      const gran =
        a.sessionGranularity === "per_account"
          ? "整号单会话(per_account)"
          : "分群独立(per_channel)";
      const idPart = a.identityLabel ? ` · ${a.identityLabel}` : "";
      lines.push(
        `  - [${a.platformLabel || a.platform}] ${a.botLabel} (${a.botId})${idPart} | ${online} | ${creds} | 可信主人 ${a.controllerCount} 位 | ${gran}`,
      );
    }
  }
  if (pendingOwnerClaims.length > 0) {
    lines.push("");
    lines.push(`待首消息认主：${pendingOwnerClaims.length} 条（运行 \`auth owners\` 查看并认领）`);
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runAuthStart(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> auth start <platform> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const platform = parsed.positionals[0]?.trim().toLowerCase();
  if (!platform || !VALID_PLATFORMS.has(platform)) {
    io.stderr.write(
      "auth start 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
    );
    return 1;
  }
  const res = await requestWorldApi<
    WorldAuthChallenge | { challenge: WorldAuthChallenge; oneTimeUrl?: string }
  >(config, "POST", "/api/world/auth/start", { platform });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const challenge =
    "challenge" in res.data && res.data.challenge
      ? res.data.challenge
      : (res.data as WorldAuthChallenge);
  const oneTimeUrl =
    challenge.oneTimeUrl ??
    ("oneTimeUrl" in res.data && typeof res.data.oneTimeUrl === "string"
      ? res.data.oneTimeUrl
      : undefined);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const lines = [
    `接入引导 — ${challenge.title} (${challenge.platformLabel || challenge.platform})`,
    `说明：${challenge.summary}`,
  ];
  if (challenge.steps && challenge.steps.length > 0) {
    lines.push("步骤：");
    challenge.steps.forEach((step, idx) => {
      lines.push(`  ${idx + 1}. ${step}`);
    });
  }
  if (oneTimeUrl) {
    lines.push(`一次性安全录入链接：${oneTimeUrl}（5 分钟有效，密钥直写保险库不进聊天记录）`);
  }
  if (challenge.cliCommand) lines.push(`终端命令：${challenge.cliCommand}`);
  if (challenge.qrSupported && challenge.qrEndpoint) lines.push(`扫码端点：${challenge.qrEndpoint}`);
  if (challenge.webUrl) lines.push(`本机安全页面：${challenge.webUrl}`);
  if (challenge.securityNotice) lines.push(`安全提醒：${challenge.securityNotice}`);
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runAuthOnetime(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> auth onetime <platform> [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const platform = parsed.positionals[0]?.trim().toLowerCase();
  if (!platform || !VALID_PLATFORMS.has(platform)) {
    io.stderr.write(
      "auth onetime 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
    );
    return 1;
  }
  const res = await requestWorldApi<WorldOneTimeAuthSubmit | { submit: WorldOneTimeAuthSubmit }>(
    config,
    "POST",
    "/api/world/auth/onetime",
    { platform },
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const submit =
    "submit" in res.data && res.data.submit ? res.data.submit : (res.data as WorldOneTimeAuthSubmit);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const lines = [
    `🔐 已生成 5 分钟单次有效本机安全提交链接（${submit.platformLabel || submit.platform}）`,
    `  链接：${submit.url}`,
    `  过期时间：${submit.expiresAt}`,
    `  安全提醒：${submit.securityNotice || "该链接仅限本机浏览器单次提交凭据，5 分钟后自动作废；严禁在聊天框发送明文密钥。"}`,
  ];
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

interface AuthSetSecrets {
  appSecret?: string;
  botTok?: string;
  rawTok?: string;
  privateKeyPath?: string;
  privateKeyPem?: string;
}

interface PlatformSecretPromptSpec {
  needsPrompt(secrets: AuthSetSecrets): boolean;
  prompt: string;
  emptyError: string;
  assign(secrets: AuthSetSecrets, value: string): void;
}

/** Platform-indexed secret prompt definitions for `auth set --prompt`. */
const PLATFORM_SECRET_PROMPTS: Readonly<Record<string, PlatformSecretPromptSpec>> = {
  telegram: {
    needsPrompt: (s) => !s.botTok && !s.rawTok,
    prompt: "请输入 telegram Bot Token（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效 Bot Token，已取消保存。",
    assign: (s, val) => {
      s.botTok = val;
    },
  },
  discord: {
    needsPrompt: (s) => !s.botTok && !s.rawTok,
    prompt: "请输入 discord Bot Token（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效 Bot Token，已取消保存。",
    assign: (s, val) => {
      s.botTok = val;
    },
  },
  qq: {
    needsPrompt: (s) => !s.appSecret,
    prompt: "请输入 qq App Secret（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效 App Secret，已取消保存。",
    assign: (s, val) => {
      s.appSecret = val;
    },
  },
  feishu: {
    needsPrompt: (s) => !s.appSecret,
    prompt: "请输入 feishu App Secret（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效 App Secret，已取消保存。",
    assign: (s, val) => {
      s.appSecret = val;
    },
  },
  wechat: {
    needsPrompt: (s) => !s.rawTok && !s.botTok,
    prompt: "请输入微信 Token（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效微信 Token，已取消保存。",
    assign: (s, val) => {
      s.rawTok = val;
    },
  },
  github: {
    needsPrompt: (s) => !s.privateKeyPath,
    prompt: "请输入 GitHub App .pem 私钥路径或内容（隐蔽输入，不回显）：",
    emptyError: "未从标准输入读取到有效私钥信息，已取消保存。",
    assign: (s, val) => {
      if (val.startsWith("-----BEGIN")) s.privateKeyPem = val;
      else s.privateKeyPath = val;
    },
  },
};

/** Prompts via muted stdin for the platform's missing secret when `--prompt` is passed. */
async function promptMissingPlatformSecret(
  platform: string,
  secrets: AuthSetSecrets,
  io: Pick<WorldCliIo, "stderr" | "stdin">,
): Promise<boolean> {
  const spec = PLATFORM_SECRET_PROMPTS[platform];
  if (!spec || !spec.needsPrompt(secrets)) return true;

  const reader = createStdinSecretReader(io);
  try {
    const val = await reader.readSecret(spec.prompt);
    if (!val) {
      io.stderr.write(`${spec.emptyError}\n`);
      return false;
    }
    spec.assign(secrets, val);
    return true;
  } catch (err) {
    io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return false;
  } finally {
    reader.close();
  }
}

/** Formats human-readable output for a saved account + live diagnostic summary. */
function formatAuthSetSummary(
  data: {
    account: WorldAccountRecord & { sessionGranularity?: string; groupJoinPolicy?: string };
    hasCredentials?: boolean;
    diagnostic?: { ok?: boolean; statusLabel?: string; summary?: string; fixHint?: string };
  },
  groupJoinPolicy?: string,
): string {
  const acc = data.account;
  const lines = [
    `✅ 已保存 ${acc.platform} 机器人账号：${acc.botLabel} (${acc.botId})`,
    `  账号标识：${acc.name} | 凭据状态：${data.hasCredentials ? "已安全写入（不回显明文）" : "未提供凭据"}`,
  ];
  if (acc.sessionGranularity) lines.push(`  会话粒度：${acc.sessionGranularity}`);
  if (acc.groupJoinPolicy || groupJoinPolicy) {
    lines.push(`  进群默认策略：${acc.groupJoinPolicy ?? groupJoinPolicy}`);
  }
  if (data.diagnostic) {
    lines.push(
      `  探活诊断：${data.diagnostic.statusLabel ?? (data.diagnostic.ok ? "正常" : "异常")} — ${data.diagnostic.summary ?? ""}`,
    );
    if (data.diagnostic.fixHint) lines.push(`  修复建议：${data.diagnostic.fixHint}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Saves platform bot credentials and runs an immediate live connection diagnostic. */
async function runAuthSet(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: [
      "bot-id",
      "label",
      "agent",
      "app-id",
      "app-secret",
      "token",
      "bot-token",
      "installation-id",
      "private-key-path",
      "repos",
      "granularity",
      "group-join-policy",
    ],
    booleanFlags: ["prompt", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>] [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>] [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const platform = parsed.positionals[0]?.trim().toLowerCase();
  if (!platform || !VALID_PLATFORMS.has(platform)) {
    io.stderr.write(
      "auth set 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
    );
    return 1;
  }
  const granularity = parsed.strings.granularity?.trim();
  if (granularity !== undefined && !VALID_GRANULARITIES.has(granularity)) {
    io.stderr.write("参数 --granularity 必须为 per_channel 或 per_account。\n");
    return 1;
  }
  const groupJoinPolicy = parsed.strings["group-join-policy"]?.trim();
  if (groupJoinPolicy !== undefined && !VALID_GROUP_JOIN_POLICIES.has(groupJoinPolicy)) {
    io.stderr.write("参数 --group-join-policy 必须为 discover_only 或 auto_session。\n");
    return 1;
  }

  const appId = parsed.strings["app-id"]?.trim();
  const installationId = parsed.strings["installation-id"]?.trim();
  const repos = parsed.strings.repos
    ? parsed.strings.repos
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined;
  const secrets: AuthSetSecrets = {
    appSecret: parsed.strings["app-secret"]?.trim(),
    botTok: parsed.strings["bot-token"]?.trim(),
    rawTok: parsed.strings.token?.trim(),
    privateKeyPath: parsed.strings["private-key-path"]?.trim(),
  };

  if (parsed.booleans.prompt) {
    const ok = await promptMissingPlatformSecret(platform, secrets, io);
    if (!ok) return 1;
  }

  const rawSecretsToRedact = [
    secrets.appSecret,
    secrets.botTok,
    secrets.rawTok,
    secrets.privateKeyPem,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  const credentials: Record<string, unknown> = {
    ...(appId ? { appId } : {}),
    ...(secrets.appSecret ? { appSecret: secrets.appSecret } : {}),
    ...(secrets.rawTok ? { token: secrets.rawTok } : {}),
    ...(secrets.botTok ? { botToken: secrets.botTok } : {}),
    ...(installationId ? { installationId } : {}),
    ...(secrets.privateKeyPath ? { privateKeyPath: secrets.privateKeyPath } : {}),
    ...(secrets.privateKeyPem ? { privateKeyPem: secrets.privateKeyPem } : {}),
    ...(repos && repos.length > 0 ? { repos } : {}),
  };

  const payload: Record<string, unknown> = {
    platform,
    agentId: parsed.strings.agent?.trim() || "default",
    ...(parsed.strings["bot-id"]?.trim() ? { botId: parsed.strings["bot-id"].trim() } : {}),
    ...(parsed.strings.label?.trim() ? { botLabel: parsed.strings.label.trim() } : {}),
    ...(granularity ? { sessionGranularity: granularity } : {}),
    ...(groupJoinPolicy ? { groupJoinPolicy } : {}),
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    runDiagnostic: true,
  };

  const res = await requestWorldApi<{
    account: WorldAccountRecord & { sessionGranularity?: string; groupJoinPolicy?: string };
    hasCredentials?: boolean;
    diagnostic?: {
      ok?: boolean;
      statusLabel?: string;
      summary?: string;
      fixHint?: string;
    };
  }>(config, "POST", "/api/world/accounts", payload, rawSecretsToRedact);
  if (!res.ok) {
    io.stderr.write(
      `${redactSecret(res.message, config.token, config.cookie, rawSecretsToRedact)}\n`,
    );
    return 1;
  }

  if (parsed.booleans.json) {
    io.stdout.write(
      `${redactSecret(JSON.stringify(res.data, null, 2), config.token, config.cookie, rawSecretsToRedact)}\n`,
    );
    return 0;
  }
  io.stdout.write(
    redactSecret(
      formatAuthSetSummary(res.data, groupJoinPolicy),
      config.token,
      config.cookie,
      rawSecretsToRedact,
    ),
  );
  return 0;
}

async function runAuthOwners(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> auth owners [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const res = await requestWorldApi<
    | { pendingOwners?: WorldPendingOwnerClaim[]; claims?: WorldPendingOwnerClaim[] }
    | WorldPendingOwnerClaim[]
  >(config, "GET", "/api/world/auth/pending-owners");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  const list = Array.isArray(res.data)
    ? res.data
    : (res.data.pendingOwners ?? res.data.claims ?? []);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify({ pendingOwners: list, count: list.length }, null, 2)}\n`);
  } else if (list.length === 0) {
    io.stdout.write("当前没有等待首消息认主的发送者。\n");
  } else {
    const lines = [`待首消息认主列表（${list.length}）：`];
    for (const item of list) {
      const who = item.senderLabel ? `${item.senderLabel} (${item.senderId})` : item.senderId;
      const preview = item.firstMessagePreview ? ` · 首条消息：「${item.firstMessagePreview}」` : "";
      lines.push(
        `  - [${item.platformLabel || item.platform}/${item.botId}] ${who} · 来自「${item.chatLabel}」(${item.messageCount}条)${preview}`,
      );
      lines.push(
        `    认领命令：penguin world --server ${formatSafeBaseUrl(config.baseUrl)} auth claim-owner ${item.platform} ${item.botId} ${item.senderId}`,
      );
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

async function runAuthClaimOwner(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["label"],
    booleanFlags: ["bind", "json"],
    negatableBooleans: ["bind"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const platform = parsed.positionals[0]?.trim().toLowerCase();
  const botId = parsed.positionals[1]?.trim();
  const senderId = parsed.positionals[2]?.trim();
  if (!platform || !VALID_PLATFORMS.has(platform) || !botId || !senderId) {
    io.stderr.write("auth claim-owner 缺少必填参数：<platform> <botId> <senderId>。\n");
    return 1;
  }
  const bindPrivateChat = parsed.booleans.bind !== false;
  const res = await requestWorldApi<{
    ok?: boolean;
    accountName?: string;
    summary?: string;
    binding?: WorldBindingRecord | null;
    reason?: string;
  }>(config, "POST", "/api/world/auth/claim-owner", {
    platform,
    botId,
    senderId,
    ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
    bindPrivateChat,
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return 0;
  }
  const labelText = parsed.strings.label?.trim() || senderId;
  const lines = [
    `✅ 已完成首消息认主：${labelText} (${senderId}) -> ${platform}/${botId}`,
    ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
    ...(res.data.binding
      ? [`  私聊已绑定：${res.data.binding.scopeKey} -> 会话 ${res.data.binding.sessionId}`]
      : []),
  ];
  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

export async function runAuthSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> auth status [--json]",
        "  penguin world --server <url> auth start <platform> [--json]",
        "  penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]",
        "  penguin world --server <url> auth onetime <platform> [--json]",
        "  penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>]",
        "                               [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>]",
        "                               [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
        "                               [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
        "  penguin world --server <url> auth owners [--json]",
        "  penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]",
        "",
        "安全说明：推荐优先使用 `auth set <platform> --prompt` 通过隐蔽标准输入录入密钥，避免密钥留在命令历史中；严禁向终端 stdout/stderr 回显任何明文 Token / AppSecret / 私钥。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "status") return await runAuthStatus(subRest, config, io);
  if (sub === "start") return await runAuthStart(subRest, config, io);
  if (sub === "login") return await runAuthLogin(subRest, config, io);
  if (sub === "onetime") return await runAuthOnetime(subRest, config, io);
  if (sub === "set") return await runAuthSet(subRest, config, io);
  if (sub === "owners" || sub === "pending-owners") return await runAuthOwners(subRest, config, io);
  if (sub === "claim-owner") return await runAuthClaimOwner(subRest, config, io);

  io.stderr.write(
    `未知的 auth 子命令：${sub}（支持 status、start、login、onetime、set、owners、claim-owner）。\n`,
  );
  return 1;
}
