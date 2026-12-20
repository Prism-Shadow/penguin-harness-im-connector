/**
 * Interactive QR login & status polling for `penguin world --server <url> auth login <qq|wechat> --qr`.
 *
 * Strict DAG rule: imports ONLY `./http-client.js`.
 */
import {
  parseSubcommandArgs,
  requestWorldApi,
  type WorldAuthChallenge,
  type WorldCliIo,
  type WorldOverviewResponse,
  type WorldServerRequestConfig,
} from "./http-client.js";

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollQrLoginStatus(
  params: {
    platform: "qq" | "wechat";
    platformLabel: string;
    scanEndpoint: string;
    taskId: string;
    qrUrl?: string;
    initialStatus: string;
    pollMs?: number;
    timeoutSec: number;
    json: boolean;
  },
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const deadlineMs = Date.now() + params.timeoutSec * 1000;
  const intervalMs = Math.max(
    10,
    Math.min(
      typeof params.pollMs === "number" && Number.isFinite(params.pollMs) ? params.pollMs : 1500,
      5000,
    ),
  );
  let lastStatus = params.initialStatus;

  while (Date.now() <= deadlineMs) {
    const pollRes = await requestWorldApi<{
      status: string;
      appId?: string;
      botId?: string;
      accountId?: string;
      binding?: Record<string, unknown>;
    }>(config, "POST", `${params.scanEndpoint}/poll`, { taskId: params.taskId });
    if (!pollRes.ok) {
      io.stderr.write(`轮询扫码状态失败：${pollRes.message}\n`);
      return 1;
    }
    const st = pollRes.data.status;
    if (st === "completed") {
      const accountId = pollRes.data.appId ?? pollRes.data.botId ?? pollRes.data.accountId;
      if (params.json) {
        io.stdout.write(
          `${JSON.stringify(
            {
              ...pollRes.data,
              ok: true,
              platform: params.platform,
              status: "completed",
              taskId: params.taskId,
              ...(params.qrUrl ? { qrUrl: params.qrUrl } : {}),
              ...(accountId ? { accountId } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        const lines = [
          `✅ ${params.platformLabel} 扫码登录成功！${accountId ? `（账号：${accountId}）` : ""}`,
          "  下一步：用手机给机器人发一条私聊消息，然后在本机运行 `auth owners` 与 `auth claim-owner` 完成首消息认主。",
        ];
        io.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }
    if (st === "expired" || st === "failed" || st === "cancelled") {
      if (params.json) {
        io.stdout.write(
          `${JSON.stringify({ ok: false, platform: params.platform, status: st, taskId: params.taskId }, null, 2)}\n`,
        );
      }
      io.stderr.write(`扫码登录未完成（状态：${st}），请重新运行 auth login ${params.platform} --qr。\n`);
      return 1;
    }
    if (st !== lastStatus && !params.json) {
      io.stdout.write(`  当前扫码状态：${st}\n`);
      lastStatus = st;
    }
    if (Date.now() + intervalMs > deadlineMs) break;
    await sleepMs(intervalMs);
  }

  io.stderr.write(
    `扫码登录等待超时（>${params.timeoutSec}s），请重新运行 auth login ${params.platform} --qr。\n`,
  );
  return 1;
}

interface ParsedAuthLoginOptions {
  platform: "qq" | "wechat";
  timeoutSec: number;
  sessionFlag?: string;
  noWait: boolean;
  json: boolean;
}

function parseAuthLoginOptions(
  subRest: readonly string[],
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): { exitCode: number } | { options: ParsedAuthLoginOptions } {
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["session", "timeout-sec"],
    booleanFlags: ["qr", "wait", "json"],
    negatableBooleans: ["wait"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]\n",
    );
    return { exitCode: 0 };
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return { exitCode: 1 };
  }
  const platform = parsed.positionals[0]?.trim().toLowerCase();
  if (platform !== "qq" && platform !== "wechat") {
    io.stderr.write(
      "auth login --qr 仅支持 qq 或 wechat 扫码登录；其他平台请使用 `auth set <platform> --prompt`。\n",
    );
    return { exitCode: 1 };
  }
  let timeoutSec = 120;
  if (parsed.strings["timeout-sec"] !== undefined) {
    const n = Number(parsed.strings["timeout-sec"]);
    if (!Number.isFinite(n) || n <= 0) {
      io.stderr.write("参数 --timeout-sec 必须为正数。\n");
      return { exitCode: 1 };
    }
    timeoutSec = n;
  }
  return {
    options: {
      platform,
      timeoutSec,
      sessionFlag: parsed.strings.session?.trim(),
      noWait: parsed.booleans.wait === false,
      json: Boolean(parsed.booleans.json),
    },
  };
}

async function resolveQrScanEndpoint(
  challenge: WorldAuthChallenge,
  platform: "qq" | "wechat",
  sessionFlag: string | undefined,
  config: WorldServerRequestConfig,
): Promise<string> {
  let scanEndpoint = challenge.qrEndpoint || `/api/sessions/:sessionId/messaging/${platform}/scan`;
  if (scanEndpoint.startsWith("http://") || scanEndpoint.startsWith("https://")) {
    try {
      scanEndpoint = new URL(scanEndpoint).pathname;
    } catch {
      // keep as-is
    }
  }
  if (scanEndpoint.includes(":sessionId")) {
    let sessionId = sessionFlag;
    if (!sessionId) {
      const ov = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
      if (ov.ok) sessionId = ov.data.bindings?.[0]?.sessionId;
    }
    scanEndpoint = scanEndpoint.replace(":sessionId", encodeURIComponent(sessionId || "default"));
  }
  return scanEndpoint;
}

function writeQrNoWaitOutput(
  params: {
    platform: "qq" | "wechat";
    platformLabel: string;
    scanEndpoint: string;
    taskId: string;
    status?: string;
    qrUrl?: string;
    qrAscii?: string;
    pollMs?: number;
    securityNotice?: string;
    json: boolean;
  },
  io: Pick<WorldCliIo, "stdout">,
): void {
  if (params.json) {
    const outPayload = {
      ok: true,
      platform: params.platform,
      status: params.status ?? "pending",
      taskId: params.taskId,
      ...(params.qrUrl ? { qrUrl: params.qrUrl } : {}),
      ...(params.qrAscii ? { qrAscii: params.qrAscii } : {}),
      ...(params.pollMs !== undefined ? { pollMs: params.pollMs } : {}),
      scanEndpoint: params.scanEndpoint,
      ...(params.securityNotice ? { securityNotice: params.securityNotice } : {}),
    };
    io.stdout.write(`${JSON.stringify(outPayload, null, 2)}\n`);
    return;
  }
  const lines = [
    `📱 ${params.platformLabel} 扫码登录已启动（--no-wait，未阻塞轮询）`,
    `  任务 ID：${params.taskId}`,
    ...(params.qrUrl ? [`  二维码链接：${params.qrUrl}`] : []),
    ...(params.qrAscii ? ["", params.qrAscii, ""] : []),
    `  轮询端点：POST ${params.scanEndpoint}/poll`,
    ...(params.securityNotice ? [`  安全提醒：${params.securityNotice}`] : []),
  ];
  io.stdout.write(`${lines.join("\n")}\n`);
}

export async function runAuthLogin(
  subRest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsedOpts = parseAuthLoginOptions(subRest, io);
  if ("exitCode" in parsedOpts) return parsedOpts.exitCode;
  const { platform, timeoutSec, sessionFlag, noWait, json } = parsedOpts.options;

  const startRes = await requestWorldApi<WorldAuthChallenge | { challenge: WorldAuthChallenge }>(
    config,
    "POST",
    "/api/world/auth/start",
    { platform },
  );
  if (!startRes.ok) {
    io.stderr.write(`${startRes.message}\n`);
    return 1;
  }
  const challenge =
    "challenge" in startRes.data && startRes.data.challenge
      ? startRes.data.challenge
      : (startRes.data as WorldAuthChallenge);
  const scanEndpoint = await resolveQrScanEndpoint(challenge, platform, sessionFlag, config);

  const scanRes = await requestWorldApi<{
    taskId: string;
    qrUrl?: string;
    qrAscii?: string;
    pollMs?: number;
    status?: string;
    expiresAt?: string;
  }>(config, "POST", scanEndpoint, {});
  if (!scanRes.ok) {
    const hint = challenge.webUrl ? `\n备选：请访问本机安全页面 ${challenge.webUrl} 完成扫码。` : "";
    io.stderr.write(`发起 ${platform} 扫码登录失败：${scanRes.message}${hint}\n`);
    return 1;
  }

  const { taskId, qrUrl, qrAscii, pollMs } = scanRes.data;
  const platformLabel = challenge.platformLabel || platform;
  if (noWait) {
    writeQrNoWaitOutput(
      {
        platform,
        platformLabel,
        scanEndpoint,
        taskId,
        status: scanRes.data.status,
        qrUrl,
        qrAscii,
        pollMs,
        securityNotice: challenge.securityNotice,
        json,
      },
      io,
    );
    return 0;
  }

  if (!json) {
    const lines = [
      `📱 ${platformLabel} 终端扫码登录`,
      `  任务 ID：${taskId}`,
      ...(qrUrl ? [`  请用手机扫描二维码或打开链接：${qrUrl}`] : []),
      ...(qrAscii ? ["", qrAscii, ""] : []),
      "  正在等待手机端扫码确认...",
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  }

  return await pollQrLoginStatus(
    {
      platform,
      platformLabel,
      scanEndpoint,
      taskId,
      ...(qrUrl ? { qrUrl } : {}),
      initialStatus: scanRes.data.status ?? "pending",
      ...(pollMs !== undefined ? { pollMs } : {}),
      timeoutSec,
      json,
    },
    config,
    io,
  );
}
