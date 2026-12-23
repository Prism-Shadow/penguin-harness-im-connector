/**
 * World Account Connection & Live Protocol Diagnostics Probes.
 *
 * Extracted from `auth-flows.ts` to keep 5-stage local & live protocol probe
 * construction focused, secret-redacted, and well under function length limits.
 */
import { randomUUID } from "node:crypto";
import type { WorldState } from "../storage/index.js";
import {
  DIAGNOSTIC_STAGE_LABELS,
  diagnoseBotSetupFallback,
  extractKnownSecrets,
  PLATFORM_SETUP_GUIDES,
  redactDiagnosticSecrets,
  sanitizeDiagnosticResult,
} from "../capabilities/index.js";
import type {
  WorldTransportProbeResult,
  WorldTransportSupervisor,
} from "../transports/index.js";
import type {
  WorldAccountTestRequest,
  WorldDiagnosticResult,
  WorldDiagnosticStage,
  WorldDiagnosticStep,
  WorldPlatform,
  WorldTransportStatusInfo,
} from "../shared/vocabulary.js";
import {
  PLATFORM_LABELS,
  STEP_STATUS_LABELS,
  type MountedReceiverEntry,
} from "./runtime-bridge.js";

export interface AuthProbeHost {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  botDiagnostics: Map<string, WorldDiagnosticResult>;
  isOnline: () => boolean;
  now: () => number;
  hasBotCredentials: (platform: WorldPlatform, botId: string) => boolean;
}

function makeStep(
  stage: WorldDiagnosticStage,
  status: WorldDiagnosticStep["status"],
  detail: string,
  fixHint?: string,
): WorldDiagnosticStep {
  return {
    stage,
    stageLabel: DIAGNOSTIC_STAGE_LABELS[stage],
    status,
    detail,
    ...(fixHint ? { fixHint } : {}),
  };
}

function buildFailedProbeSteps(probe: WorldTransportProbeResult): WorldDiagnosticStep[] {
  const permWarnings = probe.permissionWarnings ?? [];
  const authOkDetail = probe.identityLabel
    ? `远端凭证认证通过（${probe.identityLabel}）。`
    : "远端凭证认证通过。";

  if (probe.stage === "credential.verify") {
    return [
      makeStep("credential.verify", "failed", probe.detail, probe.fixHint),
      makeStep("permission.check", "skipped", "远端密钥校验未通过，已跳过权限检查。"),
      makeStep("connection.start", "skipped", "等待远端密钥校验通过后再连接平台服务。"),
      makeStep("message.receive", "skipped", "等待前序步骤通过后再检查消息接收。"),
      makeStep("message.send", "skipped", "等待前序步骤通过后再检查消息发送。"),
    ];
  }
  if (probe.stage === "permission.check") {
    return [
      makeStep("credential.verify", "passed", authOkDetail),
      makeStep("permission.check", "failed", probe.detail, probe.fixHint),
      makeStep("connection.start", "skipped", "权限检查未通过，暂未启动实时连接。"),
      makeStep("message.receive", "skipped", "等待权限检查通过后再检查消息接收。"),
      makeStep("message.send", "skipped", "等待权限检查通过后再检查消息发送。"),
    ];
  }
  return [
    makeStep("credential.verify", "passed", authOkDetail),
    makeStep(
      "permission.check",
      permWarnings.length > 0 ? "warning" : "passed",
      permWarnings.length > 0 ? permWarnings.join(" ") : "基础平台权限探测通过。",
    ),
    makeStep("connection.start", "failed", probe.detail, probe.fixHint),
    makeStep("message.receive", "skipped", "等待连接探测通过后再检查消息接收。"),
    makeStep("message.send", "skipped", "等待连接探测通过后再检查消息发送。"),
  ];
}

function buildPassedProbeSteps(args: {
  req: WorldAccountTestRequest;
  probe: WorldTransportProbeResult;
  liveStatus: WorldTransportStatusInfo;
  hasBindings: boolean;
  discoveredCount: number;
}): WorldDiagnosticStep[] {
  const { req, probe, liveStatus, hasBindings, discoveredCount } = args;
  const permWarnings = probe.permissionWarnings ?? [];

  const credStep = makeStep(
    "credential.verify",
    "passed",
    probe.identityLabel
      ? `远端协议认证通过，机器人身份：${probe.identityLabel}。`
      : probe.detail,
  );
  const permStep =
    permWarnings.length > 0
      ? makeStep("permission.check", "warning", permWarnings.join(" "), probe.fixHint)
      : makeStep("permission.check", "passed", "平台权限检查通过。");
  const connStep = makeStep(
    "connection.start",
    "passed",
    liveStatus.mode === "live" && liveStatus.state === "connected"
      ? "实时长连接/轮询通道已在线运行。"
      : probe.detail,
  );
  const recvDetail = hasBindings
    ? "实时入站通道已就绪，已关联的群聊/私聊可正常接收消息。"
    : discoveredCount > 0
      ? `实时入站通道已就绪，已自动发现 ${discoveredCount} 个待关联聊天。`
      : "实时入站探测通过：保存并上线后，去群里发一句话即可自动发现聊天。";
  const recvStep = makeStep("message.receive", "passed", recvDetail);
  const sendStep = makeStep(
    "message.send",
    "passed",
    req.platform === "qq" || req.platform === "wechat"
      ? "实时回发接口探测就绪（受平台窗口限制，默认原处安全回复）。"
      : "实时回发接口探测就绪，关联 AI 对话后即可按规则回复或主动发送。",
  );
  return [credStep, permStep, connStep, recvStep, sendStep];
}

function summarizeProbeOutcome(
  steps: WorldDiagnosticStep[],
  identityLabel?: string,
): {
  ok: boolean;
  status: WorldDiagnosticResult["status"];
  statusLabel: string;
  stage: WorldDiagnosticStage;
  stageLabel: string;
  title: string;
  summary: string;
  fixHint?: string;
} {
  const firstFailed = steps.find((s) => s.status === "failed");
  if (firstFailed) {
    return {
      ok: false,
      status: "error",
      statusLabel: "需要处理",
      stage: firstFailed.stage,
      stageLabel: firstFailed.stageLabel,
      title: `${firstFailed.stageLabel}未通过`,
      summary: firstFailed.detail,
      ...(firstFailed.fixHint ? { fixHint: firstFailed.fixHint } : {}),
    };
  }
  const firstWarning = steps.find((s) => s.status === "warning");
  if (firstWarning) {
    return {
      ok: true,
      status: "warning",
      statusLabel: "配置待完善",
      stage: firstWarning.stage,
      stageLabel: firstWarning.stageLabel,
      title: `${firstWarning.stageLabel}待确认`,
      summary: firstWarning.detail,
      ...(firstWarning.fixHint ? { fixHint: firstWarning.fixHint } : {}),
    };
  }
  return {
    ok: true,
    status: "healthy",
    statusLabel: "连接健康",
    stage: "message.send",
    stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
    title: "5 项实网探测全部通过",
    summary: identityLabel
      ? `已通过远端协议实测（${identityLabel}），密钥、权限与实时收发通道均就绪。`
      : "已通过远端协议实测，密钥、权限与实时收发通道均就绪。",
  };
}

/** Runs deterministic local 5-stage setup diagnostics for a bot account. */
export function testAccountConnection(
  host: AuthProbeHost,
  req: WorldAccountTestRequest,
): WorldDiagnosticResult {
  const key = `${req.platform}:${req.botId}`;
  const hasCredentials = host.hasBotCredentials(req.platform, req.botId);
  const receiverEntry = host.mounted.get(key);
  const receiverReady = Boolean(host.isOnline() && receiverEntry?.connection === "ready");
  const hasBindings = host.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
  const discoveredCount = host.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === req.platform && d.botId === req.botId).length;

  const result = diagnoseBotSetupFallback(req, {
    hasCredentials,
    receiverReady,
    hasBindings,
    discoveredCount,
    now: host.now,
  });
  host.botDiagnostics.set(key, result);
  return result;
}

/** Runs live remote protocol probe (or local diagnostic fallback) and caches sanitized results. */
export async function testLiveConnection(
  host: AuthProbeHost,
  req: WorldAccountTestRequest,
): Promise<WorldDiagnosticResult> {
  const key = `${req.platform}:${req.botId}`;
  const savedAccount = host.worldState
    .listAccounts()
    .find((a) => a.platform === req.platform && a.botId === req.botId);
  const savedCfg = savedAccount?.config ?? {};
  const apiBaseUrl =
    req.apiBaseUrl?.trim() ||
    (typeof savedCfg.apiBaseUrl === "string" && savedCfg.apiBaseUrl.trim() !== ""
      ? savedCfg.apiBaseUrl.trim()
      : undefined);
  const gatewayUrl =
    req.gatewayUrl?.trim() ||
    (typeof savedCfg.gatewayUrl === "string" && savedCfg.gatewayUrl.trim() !== ""
      ? savedCfg.gatewayUrl.trim()
      : undefined);

  const shouldLiveProbe =
    req.liveProbe === true ||
    savedCfg.liveTransport === true ||
    Boolean(req.apiBaseUrl?.trim() || req.gatewayUrl?.trim());

  if (!shouldLiveProbe) {
    const localRes: WorldDiagnosticResult = {
      ...testAccountConnection(host, req),
      probeMode: "local",
    };
    host.botDiagnostics.set(key, localRes);
    return localRes;
  }

  const probe = await host.transportSupervisor.probeAccount({
    ...req,
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
  });

  const knownSecrets = [
    ...extractKnownSecrets(req.credentials),
    ...(req.credentials?.privateKeyPem ? [req.credentials.privateKeyPem] : []),
    ...(req.credentials?.webhookSecret ? [req.credentials.webhookSecret] : []),
  ];
  const nowMs = host.now();
  const checkedAt = new Date(nowMs).toISOString();
  const referenceId = `diag_${nowMs.toString(36)}_${randomUUID().slice(0, 6)}`;
  const hasBindings = host.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
  const discoveredCount = host.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === req.platform && d.botId === req.botId).length;
  const liveStatus = host.transportSupervisor.getStatus(req.platform, req.botId);

  const steps = probe.ok
    ? buildPassedProbeSteps({ req, probe, liveStatus, hasBindings, discoveredCount })
    : buildFailedProbeSteps(probe);
  const outcome = summarizeProbeOutcome(steps, probe.identityLabel);

  const probedIdentityId = probe.identityLabel
    ? /\((\d{6,22})\)\s*$/.exec(probe.identityLabel.trim())?.[1]
    : undefined;
  const effectiveBotId =
    (!req.botId || req.botId === "discord-pending") && probedIdentityId
      ? probedIdentityId
      : req.botId;
  const effectiveKey = `${req.platform}:${effectiveBotId}`;

  const lines = [
    `[Penguin 机器人实时协议诊断]`,
    `诊断编号: ${referenceId}`,
    `探测模式: 实网协议探测 (live)`,
    `平台: ${PLATFORM_SETUP_GUIDES[req.platform]?.displayName ?? PLATFORM_LABELS[req.platform]} (${req.platform})`,
    `机器人编号: ${effectiveBotId}`,
    ...(probe.identityLabel ? [`机器人身份: ${probe.identityLabel}`] : []),
    `结果: ${outcome.statusLabel} · ${outcome.title}`,
    `检查时间: ${checkedAt}`,
    ...steps.map(
      (s, i) => `${i + 1}. [${STEP_STATUS_LABELS[s.status]}] ${s.stageLabel}：${s.detail}`,
    ),
    ...(outcome.fixHint ? [`建议处理: ${outcome.fixHint}`] : []),
  ];

  const sanitized = sanitizeDiagnosticResult(
    {
      ...outcome,
      platform: req.platform,
      botId: effectiveBotId,
      checkedAt,
      referenceId,
      steps,
      copyText: lines.join("\n"),
      probeMode: "live",
      ...(probe.identityLabel
        ? { identityLabel: redactDiagnosticSecrets(probe.identityLabel, knownSecrets) }
        : {}),
    },
    knownSecrets,
  );

  host.botDiagnostics.set(effectiveKey, sanitized);
  if (effectiveKey !== key) {
    host.botDiagnostics.set(key, sanitized);
  }
  return sanitized;
}
