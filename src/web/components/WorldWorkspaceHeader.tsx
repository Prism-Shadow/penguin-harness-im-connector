/**
 * Minimal top header strip for `WorldWorkspacePanel`:
 * Renders Penguin `Tabs` navigation, factual runtime status `Dot`, approval / connect triggers,
 * and expandable activity & CLI drawers with zero slogans or card nesting.
 */
import { useState } from "react";
import {
  Button,
  CopyButton,
  Count,
  Dot,
  EmptyState,
  ListRow,
  RuledSection,
  Tabs,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldActivityEntry,
  WorldOverviewResponse,
  WorldRuntimeStatus,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import type { WorldSubView } from "../hooks/use-world-workspace";

const SUB_VIEW_TABS: ReadonlyArray<{ key: WorldSubView; label: string }> = [
  { key: "tree", label: "空间" },
  { key: "scripts", label: "脚本" },
  { key: "explain", label: "链路" },
  { key: "bindings", label: "规则" },
];

const ACTIVITY_DOT_TONE: Readonly<
  Record<WorldActivityEntry["status"], "success" | "info" | "attention" | "danger">
> = {
  ok: "success",
  info: "info",
  warning: "attention",
  error: "danger",
};

interface CliCommandEntry {
  id: string;
  cmd: string;
}

/** Resolves the current browser origin for CLI copy snippets, falling back to local port 7378. */
function resolveServerOrigin(): string {
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    /^https?:\/\//.test(window.location.origin)
  ) {
    return window.location.origin;
  }
  return "http://localhost:7378";
}

/** Computes concise factual runtime status (dot tone + short status label). */
function resolveRuntimeSummary(overview: WorldOverviewResponse | null): {
  tone: "success" | "attention" | "danger" | "neutral";
  label: string;
  pulse: boolean;
} {
  const runtime = overview?.runtime;
  const bots = overview?.bots ?? [];
  const serviceOnline = runtime ? runtime.online : overview !== null;
  if (!serviceOnline) {
    return { tone: "neutral", label: "离线", pulse: false };
  }

  const hasError = bots.some((b) => b.transportState === "error");
  const isReconnecting = bots.some(
    (b) => b.transportState === "reconnecting" || b.transportState === "connecting",
  );
  const onlinePlatforms = new Set(
    bots.filter((b) => b.transportState === "connected" || b.state === "connected").map((b) => b.platform),
  );
  const queued = runtime?.queuedDispatchCount ?? 0;
  const activeWorkers = runtime?.activeWorkerCount ?? 0;

  const baseLabel =
    onlinePlatforms.size > 0
      ? `${onlinePlatforms.size} 平台在线`
      : bots.length > 0
        ? `${bots.length} 账号`
        : "就绪";
  const label = queued > 0 ? `${baseLabel} · 排队 ${queued}` : baseLabel;

  if (hasError) return { tone: "danger", label, pulse: false };
  if (isReconnecting || queued > 0) return { tone: "attention", label, pulse: activeWorkers > 0 };
  return { tone: onlinePlatforms.size > 0 ? "success" : "neutral", label, pulse: activeWorkers > 0 };
}

/** Builds platform-specific CLI quick commands tailored to the active sample scope. */
function buildPlatformCliCommands(
  cliPrefix: string,
  sampleScope: WorldScopeNode | undefined,
  sampleScopeKey: string,
): CliCommandEntry[] {
  switch (sampleScope?.platform) {
    case "feishu":
      return [
        { id: "feishu-chat-members", cmd: `${cliPrefix} call feishu.chat.members ${sampleScopeKey}` },
        {
          id: "feishu-message-delete",
          cmd: `${cliPrefix} call feishu.message.delete ${sampleScopeKey} --args '{"messageId":"<messageId>"}'`,
        },
        { id: "explain", cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention` },
      ];
    case "qq":
      return [{ id: "qq-group-state", cmd: `${cliPrefix} call qq.group.state ${sampleScopeKey}` }];
    case "github":
      return [
        { id: "gh-issue-info", cmd: `${cliPrefix} call github.issue.info ${sampleScopeKey}` },
        { id: "gh-pr-files", cmd: `${cliPrefix} call github.pr.files ${sampleScopeKey}` },
        { id: "gh-pr-checks", cmd: `${cliPrefix} call github.pr.checks ${sampleScopeKey}` },
      ];
    case "discord":
      return [
        { id: "discord-commands-sync", cmd: `${cliPrefix} call discord.commands.sync ${sampleScopeKey}` },
        { id: "explain", cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention` },
      ];
    default:
      return [
        { id: "feishu-chat-members", cmd: `${cliPrefix} call feishu.chat.members ${sampleScopeKey}` },
        {
          id: "feishu-message-delete",
          cmd: `${cliPrefix} call feishu.message.delete ${sampleScopeKey} --args '{"messageId":"<messageId>"}'`,
        },
        { id: "explain", cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention` },
      ];
  }
}

/** Composes copyable developer CLI commands for the current workspace state. */
function buildWorkspaceCliCommands(
  overview: WorldOverviewResponse | null,
  selectedScopeKey: string | null,
): CliCommandEntry[] {
  const sampleScope =
    (selectedScopeKey
      ? overview?.scopes?.find((s) => s.scopeKey === selectedScopeKey)
      : undefined) ?? overview?.scopes?.[0];
  const sampleScopeKey = sampleScope?.scopeKey || "feishu/bot/group/demo";
  const sampleAccountName =
    overview?.bots?.[0]?.accountName || overview?.accounts?.[0]?.name || "feishu-main";
  const sampleFilterName = overview?.filters?.[0]?.name || "<ruleName>";
  const cliPrefix = `penguin world --server ${resolveServerOrigin()}`;

  return [
    { id: "auth-status", cmd: `${cliPrefix} auth status` },
    { id: "auth-set-prompt", cmd: `${cliPrefix} auth set telegram --prompt` },
    { id: "auth-onetime", cmd: `${cliPrefix} auth onetime telegram` },
    { id: "ls", cmd: `${cliPrefix} ls` },
    { id: "filter-ls", cmd: `${cliPrefix} filter ls` },
    { id: "filter-test", cmd: `${cliPrefix} filter test ${sampleFilterName} --scope ${sampleScopeKey}` },
    { id: "filter-revisions", cmd: `${cliPrefix} filter revisions ${sampleFilterName}` },
    { id: "workers-ls", cmd: `${cliPrefix} workers ls` },
    { id: "cursor-ls", cmd: `${cliPrefix} cursor ls` },
    { id: "watermarks", cmd: `${cliPrefix} watermarks` },
    { id: "history", cmd: `${cliPrefix} history ${sampleScopeKey} --limit 20` },
    { id: "call-reply", cmd: `${cliPrefix} call reply ${sampleScopeKey} --to <eventId> --text "收到"` },
    ...buildPlatformCliCommands(cliPrefix, sampleScope, sampleScopeKey),
    { id: "controllers", cmd: `${cliPrefix} controllers ls ${sampleAccountName}` },
    { id: "security", cmd: `${cliPrefix} security get ${sampleAccountName}` },
    { id: "approvals", cmd: `${cliPrefix} approvals ls` },
  ];
}

/** Expandable live activity drawer built with borderless `ListRow`s. */
function HeaderActivityDrawer({ recentActivity }: { recentActivity: readonly WorldActivityEntry[] }) {
  return (
    <RuledSection title="最近动态" count={recentActivity.length} level={3} className="pt-2">
      {recentActivity.length === 0 ? (
        <EmptyState dashed title="暂无运行动态" />
      ) : (
        <div className="max-h-52 overflow-y-auto">
          {recentActivity.slice(0, 15).map((entry) => (
            <ListRow
              key={entry.id}
              leading={<Dot tone={ACTIVITY_DOT_TONE[entry.status] ?? "neutral"} size="xs" />}
              title={entry.summary}
              description={entry.detail}
              meta={[entry.chatLabel, new Date(entry.at).toLocaleTimeString()]
                .filter(Boolean)
                .join(" · ")}
            />
          ))}
        </div>
      )}
    </RuledSection>
  );
}

/** Expandable protocol summary and copyable CLI commands drawer. */
function HeaderCliDrawer({
  runtime,
  cliCommands,
}: {
  runtime?: WorldRuntimeStatus;
  cliCommands: readonly CliCommandEntry[];
}) {
  const allCommandsText = cliCommands.map((item) => item.cmd).join("\n");
  const runtimeFacts = [
    `v${runtime?.worldProtocolMajor ?? 1}`,
    `${runtime?.worldFeatures.length ?? 0} 能力`,
    ...(runtime ? [`${runtime.activeReceivers.length} 通道`, `${runtime.bindingCount} 规则`] : []),
  ].join(" · ");

  return (
    <RuledSection
      title="CLI 命令"
      count={cliCommands.length}
      level={3}
      info="本机开发与排障用命令，点击右侧图标可直接复制。"
      actions={
        <div className="flex items-center gap-2 text-xs text-fg-muted">
          <span>{runtimeFacts}</span>
          <CopyButton text={allCommandsText} label="复制全部命令" size="sm" />
        </div>
      }
      className="pt-2"
    >
      <div className="max-h-56 overflow-y-auto">
        {cliCommands.map((item) => (
          <ListRow
            key={item.id}
            title={<code className="font-mono text-xs">{item.cmd}</code>}
            trailing={<CopyButton text={item.cmd} label={`复制 ${item.id}`} size="sm" />}
          />
        ))}
      </div>
    </RuledSection>
  );
}

/** Props for `WorldWorkspaceHeader`. */
export interface WorldWorkspaceHeaderProps {
  overview: WorldOverviewResponse | null;
  selectedScopeKey: string | null;
  subView: WorldSubView;
  pendingApprovalCount: number;
  onChangeSubView: (next: WorldSubView) => void;
  onOpenApprovals: () => void;
  onOpenWizard: () => void;
}

/**
 * Renders the single-line top navigation & status header strip plus expandable
 * activity and CLI drawers for `WorldWorkspacePanel`.
 */
export function WorldWorkspaceHeader({
  overview,
  selectedScopeKey,
  subView,
  pendingApprovalCount,
  onChangeSubView,
  onOpenApprovals,
  onOpenWizard,
}: WorldWorkspaceHeaderProps) {
  const [drawer, setDrawer] = useState<"none" | "activity" | "cli">("none");

  const recentActivity = overview?.recentActivity ?? [];
  const runtime = overview?.runtime;
  const status = resolveRuntimeSummary(overview);
  const cliCommands = buildWorkspaceCliCommands(overview, selectedScopeKey);

  const toggleDrawer = (target: "activity" | "cli") => {
    setDrawer((cur) => (cur === target ? "none" : target));
  };

  return (
    <header className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2 border-b border-line">
        <div className="-mb-px min-w-0">
          <Tabs<WorldSubView> items={SUB_VIEW_TABS} active={subView} onChange={onChangeSubView} />
        </div>

        <div className="flex flex-wrap items-center gap-2 pb-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
            <Dot tone={status.tone} size="xs" pulse={status.pulse} />
            <span>{status.label}</span>
          </span>

          <TextAction
            className="text-xs text-fg-muted"
            onClick={() => toggleDrawer("activity")}
          >
            {drawer === "activity" ? "收起动态" : `动态 ${recentActivity.length}`}
          </TextAction>

          <TextAction className="text-xs text-fg-muted" onClick={() => toggleDrawer("cli")}>
            {drawer === "cli" ? "收起 CLI" : "CLI"}
          </TextAction>

          <Button variant="secondary" size="sm" onClick={onOpenApprovals}>
            审批
            {pendingApprovalCount > 0 && <Count n={pendingApprovalCount} />}
          </Button>

          <Button variant="primary" size="sm" onClick={onOpenWizard}>
            + 接入
          </Button>
        </div>
      </div>

      {drawer === "activity" && <HeaderActivityDrawer recentActivity={recentActivity} />}
      {drawer === "cli" && <HeaderCliDrawer runtime={runtime} cliCommands={cliCommands} />}
    </header>
  );
}
