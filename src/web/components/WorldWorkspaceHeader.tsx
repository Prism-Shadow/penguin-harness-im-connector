/**
 * Compact Status Header, Live Activity Drawer, Technical CLI Copy Card,
 * and Dismissible 3-Step Beginner Onboarding Banner for `WorldWorkspacePanel`.
 */
import { useState } from "react";
import { Badge, Button } from "@prismshadow/penguin-ui";
import type { WorldActivityEntry, WorldOverviewResponse } from "../../shared/vocabulary.js";
import { copyWorldText, getTransportBadgeMeta, WORLD_PLATFORM_META } from "../api-meta";

const ACTIVITY_DOT_CLASS: Readonly<Record<WorldActivityEntry["status"], string>> = {
  ok: "bg-emerald-500",
  info: "bg-sky-500",
  warning: "bg-amber-500",
  error: "bg-red-500",
};

export interface WorldWorkspaceHeaderProps {
  overview: WorldOverviewResponse | null;
  selectedScopeKey: string | null;
  guideDismissed: boolean;
  onDismissGuide: () => void;
  onToggleGuide: () => void;
}

export function WorldWorkspaceHeader({
  overview,
  selectedScopeKey,
  guideDismissed,
  onDismissGuide,
  onToggleGuide,
}: WorldWorkspaceHeaderProps) {
  const [showActivity, setShowActivity] = useState(false);
  const [showTechDetails, setShowTechDetails] = useState(false);
  const [copiedCliKey, setCopiedCliKey] = useState<string | null>(null);

  const recentActivity = overview?.recentActivity ?? [];
  const runtime = overview?.runtime;
  const botCount = overview?.bots?.length ?? runtime?.activeReceivers?.length ?? 0;
  const serviceOnline = runtime ? runtime.online : overview !== null;
  const summaryTransportBot =
    overview?.bots.find((b) => b.transportState === "error") ??
    overview?.bots.find(
      (b) => b.transportState === "reconnecting" || b.transportState === "connecting",
    ) ??
    overview?.bots.find((b) => b.transportState === "connected") ??
    overview?.bots[0] ??
    null;
  const summaryTransportBadge = summaryTransportBot
    ? getTransportBadgeMeta(summaryTransportBot)
    : null;

  const sampleScope =
    (selectedScopeKey
      ? overview?.scopes?.find((s) => s.scopeKey === selectedScopeKey)
      : undefined) ?? overview?.scopes?.[0];
  const sampleScopeKey = sampleScope?.scopeKey || "qq/10088001/group/demo";
  const sampleAccountName =
    overview?.bots?.[0]?.accountName || overview?.accounts?.[0]?.name || "qq-10088001";
  const serverOrigin =
    typeof window !== "undefined" &&
    window.location?.origin &&
    /^https?:\/\//.test(window.location.origin)
      ? window.location.origin
      : "http://localhost:7378";
  const cliPrefix = `penguin world --server ${serverOrigin}`;

  const platformCliCommands =
    sampleScope?.platform === "qq"
      ? [{ id: "action", cmd: `${cliPrefix} call qq.group.state ${sampleScopeKey}` }]
      : sampleScope?.platform === "github"
        ? [
            { id: "action", cmd: `${cliPrefix} call github.issue.info ${sampleScopeKey}` },
            { id: "gh-pr-files", cmd: `${cliPrefix} call github.pr.files ${sampleScopeKey}` },
            { id: "gh-pr-checks", cmd: `${cliPrefix} call github.pr.checks ${sampleScopeKey}` },
          ]
        : sampleScope?.platform === "discord"
          ? [
              {
                id: "discord-commands-sync",
                cmd: `${cliPrefix} call discord.commands.sync ${sampleScopeKey}`,
              },
              {
                id: "explain",
                cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention`,
              },
            ]
          : [{ id: "explain", cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention` }];

  const cliCommands = [
    { id: "auth-status", cmd: `${cliPrefix} auth status` },
    { id: "auth-set-prompt", cmd: `${cliPrefix} auth set telegram --prompt` },
    { id: "auth-onetime", cmd: `${cliPrefix} auth onetime telegram` },
    { id: "ls", cmd: `${cliPrefix} ls` },
    { id: "filter-ls", cmd: `${cliPrefix} filter ls` },
    { id: "workers-ls", cmd: `${cliPrefix} workers ls` },
    { id: "cursor-ls", cmd: `${cliPrefix} cursor ls` },
    { id: "history", cmd: `${cliPrefix} history ${sampleScopeKey} --limit 20` },
    { id: "call-reply", cmd: `${cliPrefix} call reply ${sampleScopeKey} --to <eventId> --text "收到"` },
    ...platformCliCommands,
    { id: "controllers", cmd: `${cliPrefix} controllers ls ${sampleAccountName}` },
    { id: "security", cmd: `${cliPrefix} security get ${sampleAccountName}` },
    { id: "approvals", cmd: `${cliPrefix} approvals ls` },
    { id: "guide", cmd: `${cliPrefix} guide` },
  ];

  const handleCopyCli = async (key: string, commandText: string) => {
    const ok = await copyWorldText(commandText);
    if (ok) {
      setCopiedCliKey(key);
      if (typeof window !== "undefined") {
        window.setTimeout(() => {
          setCopiedCliKey((prev) => (prev === key ? null : prev));
        }, 2_000);
      }
    }
  };

  return (
    <>
      <div className="rounded-lg border border-line/80 bg-surface-subtle/50 px-2.5 py-1.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-fg">
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  serviceOnline ? "bg-emerald-500" : "bg-fg-muted/50"
                }`}
                aria-hidden="true"
              />
              {serviceOnline ? "机器人服务运行中" : "机器人服务未就绪"}
            </span>
            <span className="text-[11px] text-fg-muted">
              {botCount} 个机器人
              {runtime ? ` · 收 ${runtime.inboundCount} / 发 ${runtime.outboundCount}` : ""}
            </span>
            {summaryTransportBadge && (
              <Badge tone={summaryTransportBadge.tone} size="sm">
                {summaryTransportBadge.label}
              </Badge>
            )}
            {(runtime?.queuedDispatchCount ?? 0) > 0 && (
              <Badge tone="attention" size="sm">
                排队中 {runtime!.queuedDispatchCount}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowActivity((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle hover:bg-surface hover:text-fg"
            >
              {recentActivity.length > 0 && (
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500"
                  aria-hidden="true"
                />
              )}
              <span>最近动态 ({recentActivity.length})</span>
            </button>
            <button
              type="button"
              onClick={onToggleGuide}
              className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle hover:bg-surface hover:text-fg"
            >
              ? 新手引导
            </button>
            <button
              type="button"
              onClick={() => setShowTechDetails((v) => !v)}
              className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-surface hover:text-fg"
            >
              {showTechDetails ? "收起技术详情" : "技术详情"}
            </button>
          </div>
        </div>

        {showActivity && (
          <div className="mt-1.5 space-y-1.5 border-t border-line/60 pt-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-fg">实时动态日志</span>
              <span className="text-fg-muted">最近 {recentActivity.length} 条</span>
            </div>
            {recentActivity.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line bg-surface px-2.5 py-2 text-[11px] text-fg-muted">
                发一条消息或在群里 @ 机器人，这里会实时显示每一步发生了什么
              </div>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                {recentActivity.slice(0, 15).map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-lg border border-line/60 bg-surface px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                            ACTIVITY_DOT_CLASS[entry.status] ?? "bg-fg-muted"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate font-medium text-fg">{entry.summary}</span>
                        {entry.platform && (
                          <Badge
                            tone={WORLD_PLATFORM_META[entry.platform]?.tone ?? "neutral"}
                            size="sm"
                          >
                            {WORLD_PLATFORM_META[entry.platform]?.badgeLabel ?? entry.platform}
                          </Badge>
                        )}
                        {entry.chatLabel && (
                          <Badge tone="neutral" size="sm">
                            {entry.chatLabel}
                          </Badge>
                        )}
                      </div>
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {new Date(entry.at).toLocaleTimeString()}
                      </span>
                    </div>
                    {entry.detail && (
                      <div className="mt-0.5 pl-3.5 leading-relaxed text-fg-muted">
                        {entry.detail}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {showTechDetails && (
          <div className="mt-1.5 space-y-2 border-t border-line/60 pt-1.5 text-[11px] text-fg-muted">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                World 协议 v{runtime?.worldProtocolMajor ?? 1} ·{" "}
                {runtime?.worldFeatures.length ?? 0} 项能力
              </span>
              {runtime && <span>· 活跃通道 {runtime.activeReceivers.length}</span>}
              {runtime && <span>· 规则 {runtime.bindingCount} 条</span>}
            </div>

            <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-fg">World CLI 快捷命令（开发者可用）</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void handleCopyCli("all", cliCommands.map((c) => c.cmd).join("\n"))
                  }
                >
                  {copiedCliKey === "all" ? "已复制" : "复制命令"}
                </Button>
              </div>
              <div className="space-y-1">
                {cliCommands.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-line/50 bg-surface-subtle/50 px-2 py-1"
                  >
                    <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-fg">
                      {item.cmd}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyCli(item.id, item.cmd)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-fg-subtle hover:bg-surface hover:text-fg"
                    >
                      {copiedCliKey === item.id ? "已复制" : "复制"}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {!guideDismissed && (
        <div className="space-y-2 rounded-xl border border-accent/30 bg-accent/5 p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-fg">3 步看懂怎么用</span>
            <Button variant="secondary" size="sm" onClick={onDismissGuide}>
              我知道了，先收起
            </Button>
          </div>
          <ol className="space-y-1 text-[11px] leading-relaxed text-fg-subtle">
            <li>
              <strong className="text-fg">① 添加机器人：</strong>
              选 QQ / 微信 / 飞书 / Telegram / Discord / GitHub，支持手机扫码或填密钥一键检测
            </li>
            <li>
              <strong className="text-fg">② 群里发句话：</strong>
              把机器人拉进群发一条消息，群聊就会自动出现在下面（默认不会乱插嘴）
            </li>
            <li>
              <strong className="text-fg">③ 给群配对话：</strong>
              每个群可以配一个独立 AI 对话互不串话，也可以多个群共用一个
            </li>
          </ol>
        </div>
      )}
    </>
  );
}
