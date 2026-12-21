/**
 * Human-readable CLI output formatters for `penguin world --server <url>`.
 *
 * Strict DAG rule: imports ONLY types from `./http-client.js`.
 */
import type {
  WorldBindingRecord,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldScopeNode,
} from "./http-client.js";

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const secs = Math.floor(ms / 1000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  if (hours > 0) return `${hours}h ${mins % 60}m ${secs % 60}s`;
  if (mins > 0) return `${mins}m ${secs % 60}s`;
  return `${secs}s`;
}

export function formatRuntimeStatus(status: WorldRuntimeStatus): string {
  const lines: string[] = [];
  lines.push(`World 运行时状态：${status.online ? "在线" : "离线"}`);
  if (status.startedAt) {
    lines.push(`启动时间：${status.startedAt}（已运行 ${formatDurationMs(status.uptimeMs)}）`);
  }
  if (status.worldProtocolMajor !== null) {
    lines.push(`协议主版本：v${status.worldProtocolMajor}`);
  }
  lines.push(
    `统计：挂载规则 ${status.bindingCount} 条 | 机器人账号 ${status.accountCount} 个 | 入站 ${status.inboundCount} | 出站 ${status.outboundCount}`,
  );
  const concurrencyParts: string[] = [];
  if (
    typeof status.activeWorkerCount === "number" ||
    typeof status.maxConcurrentWorkers === "number"
  ) {
    const active = typeof status.activeWorkerCount === "number" ? status.activeWorkerCount : 0;
    const max = typeof status.maxConcurrentWorkers === "number" ? status.maxConcurrentWorkers : 3;
    concurrencyParts.push(`活跃 Worker：${active} / ${max}`);
  }
  if (typeof status.queuedDispatchCount === "number") {
    concurrencyParts.push(`排队任务：${status.queuedDispatchCount}`);
  }
  if (concurrencyParts.length > 0) {
    lines.push(`并发调度：${concurrencyParts.join(" | ")}`);
  }
  lines.push(`最近事件：${status.lastEventAt ?? "无"}`);

  const receivers = status.activeReceivers ?? [];
  if (receivers.length > 0) {
    lines.push(`活跃接收器（${receivers.length}）：`);
    for (const r of receivers) {
      const statePart = r.transportState || r.connection || "unknown";
      const modePart = r.transportMode ? ` [${r.transportMode}]` : "";
      const idPart = r.identityLabel ? ` (${r.identityLabel})` : "";
      const scopesPart = typeof r.scopeCount === "number" ? ` · ${r.scopeCount} 个空间` : "";
      const errPart = r.lastError ? ` · 错误: ${r.lastError}` : "";
      lines.push(
        `  - ${r.platform}/${r.botId}${idPart}${modePart}: ${statePart}${scopesPart}${errPart}`,
      );
    }
  } else {
    lines.push("活跃接收器：无");
  }
  return `${lines.join("\n")}\n`;
}

export function formatOverviewList(overview: Partial<WorldOverviewResponse>): string {
  const bots = overview.bots ?? [];
  const scopes = overview.scopes ?? [];
  const lines: string[] = [];

  lines.push(`机器人（${bots.length}）：`);
  if (bots.length === 0) {
    lines.push("  （暂无机器人）");
  } else {
    for (const b of bots) {
      const platform = b.platformLabel || b.platform;
      const status = b.transportLabel || b.statusLabel || b.state;
      const identity = b.identityLabel ? ` · ${b.identityLabel}` : "";
      const auto = b.autoSession ? ` · 自动建会话(${b.agentId ?? "default"})` : "";
      lines.push(
        `  - [${platform}] ${b.label} (${b.botId}) — ${status}${identity} · ${b.scopeCount} 个空间${auto}`,
      );
    }
  }

  lines.push("");
  lines.push(`World 空间（${scopes.length}）：`);
  if (scopes.length === 0) {
    lines.push("  （暂无空间）");
  } else {
    for (const s of scopes) {
      const kind = s.chatKind === "private" ? "私聊" : "群聊";
      const topic = s.topicLabel ? ` / ${s.topicLabel}` : "";
      const sessions = s.boundSessionIds?.length ? s.boundSessionIds.join(", ") : "未绑定";
      const status = s.statusLabel || (s.discovered ? "待绑定" : "正常");
      const isolation = s.isolation?.label ? ` · ${s.isolation.label}` : "";
      lines.push(
        `  - ${s.scopeKey} | ${s.chatLabel}${topic} (${kind}) [${status}]${isolation} -> 会话: ${sessions}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function capabilityStatusIcon(status: WorldScopeCapabilityItem["status"]): string {
  if (status === "allowed") return "✅";
  if (status === "locked") return "🔒";
  return "⛔";
}

export function formatScopeDetail(scope: WorldScopeNode): string {
  const lines: string[] = [];
  const kind = scope.chatKind === "private" ? "私聊" : "群聊";
  lines.push(`空间详情：${scope.scopeKey}`);
  lines.push(
    `平台：${scope.platformLabel || scope.platform} | 机器人：${scope.botId} | 类型：${kind} | 名称：${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`,
  );
  if (scope.statusLabel) {
    lines.push(`状态：${scope.statusLabel}`);
  }
  lines.push(
    `绑定会话：${scope.boundSessionIds?.length ? scope.boundSessionIds.join(", ") : "未绑定"}`,
  );
  lines.push(
    `挂载规则：${scope.bindingNames?.length ? scope.bindingNames.join(", ") : "无"}`,
  );
  if (scope.isolation) {
    lines.push(
      `上下文隔离：${scope.isolation.label}${scope.isolation.summary ? ` — ${scope.isolation.summary}` : ""}`,
    );
  }
  if (scope.compatibility) {
    lines.push(`兼容性：${scope.compatibility.status} — ${scope.compatibility.reason}`);
  }
  if (scope.capabilities) {
    const cap = scope.capabilities;
    lines.push(
      `基础能力：仅@触发=${cap.mentionOnly ? "是" : "否"} | 全量观察=${cap.observeAll ? "是" : "否"} | 主动发送=${cap.proactiveSend ? "是" : "否"} | 本机历史=${cap.localHistoryEnabled ? `开启(${cap.localHistoryCount ?? 0}条)` : "关闭"}`,
    );
  }
  if (scope.hint) {
    lines.push(`提示：${scope.hint}`);
  }

  const matrix = scope.capabilityMatrix ?? [];
  if (matrix.length > 0) {
    lines.push("");
    lines.push(`能力矩阵（${matrix.length}）：`);
    for (const item of matrix) {
      const icon = capabilityStatusIcon(item.status);
      const statusLabel = item.statusLabel || item.status;
      lines.push(`  ${icon} ${item.label} (${item.key}) [${statusLabel}] — ${item.reason}`);
      if (item.unlockHint) {
        lines.push(`     解锁方式：${item.unlockHint}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function resolveHistorySourceLabel(resp: WorldScopeMessagesResponse): string {
  if (resp.sourceLabel && resp.sourceLabel.trim()) {
    return resp.sourceLabel.trim();
  }
  if (resp.source === "remote") return "平台远端";
  if (resp.source === "local_db") return "本机记录";
  return "无记录";
}

export function formatHistoryResponse(resp: WorldScopeMessagesResponse): string {
  const lines: string[] = [];
  const sourceLabel = resolveHistorySourceLabel(resp);
  const seqPart =
    typeof resp.latestSeq === "number" && Number.isFinite(resp.latestSeq)
      ? ` | 最新 seq：${resp.latestSeq}`
      : "";
  lines.push(`历史消息 — ${resp.scopeKey}`);
  lines.push(
    `来源：${sourceLabel} | 条数：${resp.count} | 本机留存：${resp.retained ? "已开启" : "未开启"}${seqPart}`,
  );
  if (resp.remoteErrorCode) {
    lines.push(
      `远端拉取异常：[${resp.remoteErrorCode}] ${resp.remoteErrorMessage || resp.notice || "拉取失败"}`,
    );
  } else if (resp.notice) {
    lines.push(`提示：${resp.notice}`);
  }
  lines.push("");

  const messages = resp.messages ?? [];
  if (messages.length === 0) {
    lines.push("（暂无消息记录）");
  } else {
    for (const msg of messages) {
      const ts = Number.isFinite(msg.createdAtMs) ? new Date(msg.createdAtMs).toISOString() : "-";
      const dir = msg.direction === "outbound" ? "发出" : "收到";
      const sender = msg.senderLabel || msg.senderId || "unknown";
      const attachText =
        msg.attachments && msg.attachments.length > 0
          ? ` [附件: ${msg.attachments.map((a) => a.fileName || a.label || a.kind).join(", ")}]`
          : "";
      const seqTag = Number.isFinite(msg.id) ? `#${msg.id} ` : "";
      lines.push(`${seqTag}[${ts}] (${dir}) ${sender}: ${msg.body}${attachText}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatBindingsList(bindings: readonly WorldBindingRecord[]): string {
  if (bindings.length === 0) {
    return "暂无空间挂载规则。\n";
  }
  const lines: string[] = [`空间挂载规则（${bindings.length}）：`];
  for (const b of bindings) {
    const kind = b.chatKind === "private" ? "私聊" : "群聊";
    const topic = b.topicLabel ? ` / ${b.topicLabel}` : "";
    const status = b.enabled ? "已启用" : "已暂停";
    const passThroughTag = b.isPassThrough ? " [直通 Pass-Through]" : "";
    lines.push(`- ${b.name} [${status}]${passThroughTag}`);
    lines.push(
      `  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${topic})`,
    );
    const filterParts: string[] = [];
    if (b.inboundFilter) filterParts.push(`入站脚本=${b.inboundFilter}`);
    if (b.outboundFilter) filterParts.push(`出站脚本=${b.outboundFilter}`);
    if (b.offlineCatchUp) filterParts.push(`离线追平=${b.offlineCatchUp}`);
    const filterSuffix = filterParts.length > 0 ? ` | ${filterParts.join(" | ")}` : "";
    lines.push(
      `  会话：${b.sessionId} | 触发：on=${b.on}${b.observe ? " (全量观察)" : ""} | 回复：back=${b.back} | 输出：emit=${b.emit} | 历史：${b.retainHistory ? "开启" : "关闭"} | 主动工具：${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报：${b.syncDesktopOutput ? "开" : "关"}${filterSuffix}`,
    );
    if (b.compatibility && b.compatibility.status !== "compatible") {
      lines.push(`  兼容性：${b.compatibility.status} — ${b.compatibility.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatExplainResult(resp: Partial<WorldExplainResponse>): string {
  const lines: string[] = ["路由预演结果（无副作用）"];
  const es = resp.eventSummary;
  if (es) {
    lines.push(
      `事件：平台=${es.platform ?? "-"} | 类型=${es.type ?? "-"} v${es.version ?? 1} | 形态=${es.kind ?? "-"} | @提及=${es.mentioned ? "是" : "否"}`,
    );
    if (es.scopeKey) lines.push(`空间：${es.scopeKey}`);
    if (es.textPreview) lines.push(`内容预览：${es.textPreview}`);
  }

  const matches = resp.matches ?? [];
  lines.push("");
  lines.push(`规则匹配（${matches.length}）：`);
  if (matches.length === 0) {
    lines.push("  （无匹配挂载规则）");
  } else {
    for (const m of matches) {
      const label =
        m.decision === "matched" ? "匹配" : m.decision === "incompatible" ? "不兼容" : "跳过";
      const target = m.sessionId ? ` -> ${m.sessionId}` : "";
      lines.push(`  - [${label}] ${m.bindingName}${target} (${m.code}): ${m.reason}`);
    }
  }

  const actions = resp.actions ?? [];
  if (actions.length > 0) {
    lines.push("");
    lines.push(`动作可用性（${actions.length}）：`);
    for (const a of actions) {
      const icon = a.available ? "✅" : "⛔";
      lines.push(`  ${icon} ${a.name}: ${a.reason}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
