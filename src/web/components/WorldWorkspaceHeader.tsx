/**
 * Minimal top header strip for `WorldWorkspacePanel`:
 * - Simple mode: factual runtime status `Dot` on the left; `待处理`, chat-first `+ 接入`,
 *   and quiet `高级视图` switch on the right.
 * - Advanced mode: quiet `← 返回简洁视图` + 4 Penguin `Tabs` (`空间`, `规则`, `脚本`, `链路`)
 *   on the left; status `Dot`, `待处理`, manual `+ 接入`, and `···` CLI drawer on the right.
 */
import { useEffect, useRef, useState } from "react";
import {
  Button,
  CopyButton,
  Count,
  Dot,
  Drawer,
  ListRow,
  RuledSection,
  Tabs,
} from "@prismshadow/penguin-ui";
import type {
  WorldOverviewResponse,
  WorldRuntimeStatus,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import type { WorldSubView, WorldViewMode } from "../hooks/use-world-workspace";

const SUB_VIEW_TABS: ReadonlyArray<{ key: WorldSubView; label: string }> = [
  { key: "tree", label: "空间" },
  { key: "bindings", label: "规则" },
  { key: "scripts", label: "脚本" },
  { key: "explain", label: "链路" },
];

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

/** Copyable protocol summary and developer CLI commands rendered inside a right-side `Drawer`. */
function HeaderCliDrawer({
  open,
  runtime,
  cliCommands,
  onClose,
}: {
  open: boolean;
  runtime?: WorldRuntimeStatus;
  cliCommands: readonly CliCommandEntry[];
  onClose: () => void;
}) {
  const allCommandsText = cliCommands.map((item) => item.cmd).join("\n");
  const runtimeFacts = [
    `v${runtime?.worldProtocolMajor ?? 1}`,
    `${runtime?.worldFeatures.length ?? 0} 能力`,
    ...(runtime ? [`${runtime.activeReceivers.length} 通道`, `${runtime.bindingCount} 规则`] : []),
  ].join(" · ");

  return (
    <Drawer open={open} side="right" title="CLI 命令" widthClass="max-w-lg" onClose={onClose}>
      <div className="p-4">
        <RuledSection
          title="常用开发命令"
          count={cliCommands.length}
          level={3}
          info="本机开发与排障用命令，点击右侧图标可直接复制。"
          actions={
            <div className="flex items-center gap-2 text-xs text-fg-muted">
              <span>{runtimeFacts}</span>
              <CopyButton text={allCommandsText} label="复制全部命令" size="sm" />
            </div>
          }
        >
          <div>
            {cliCommands.map((item) => (
              <ListRow
                key={item.id}
                title={<code className="font-mono text-xs">{item.cmd}</code>}
                trailing={<CopyButton text={item.cmd} label={`复制 ${item.id}`} size="sm" />}
              />
            ))}
          </div>
        </RuledSection>
      </div>
    </Drawer>
  );
}

/** Props for `WorldWorkspaceHeader`. */
export interface WorldWorkspaceHeaderProps {
  overview: WorldOverviewResponse | null;
  selectedScopeKey: string | null;
  subView: WorldSubView;
  viewMode?: WorldViewMode;
  inboxPendingCount: number;
  onChangeSubView: (next: WorldSubView) => void;
  onOpenInbox: () => void;
  onOpenWizard: () => void;
  onEnterAdvanced?: () => void;
  onExitAdvanced?: () => void;
  onStartChatOnboard?: () => void;
}

/**
 * Renders the focused top navigation & status header strip plus quiet overflow CLI drawer
 * for `WorldWorkspacePanel`.
 */
export function WorldWorkspaceHeader({
  overview,
  selectedScopeKey,
  subView,
  viewMode = "simple",
  inboxPendingCount,
  onChangeSubView,
  onOpenInbox,
  onOpenWizard,
  onEnterAdvanced,
  onExitAdvanced,
  onStartChatOnboard,
}: WorldWorkspaceHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [cliOpen, setCliOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const status = resolveRuntimeSummary(overview);

  if (viewMode === "simple") {
    return (
      <header className="shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line pb-2">
          <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
            <Dot tone={status.tone} size="xs" pulse={status.pulse} />
            <span>{status.label}</span>
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onOpenInbox}>
              待处理
              {inboxPendingCount > 0 && <Count n={inboxPendingCount} />}
            </Button>

            <Button
              variant="primary"
              size="sm"
              onClick={() => (onStartChatOnboard ? onStartChatOnboard() : onOpenWizard())}
            >
              + 接入
            </Button>

            <Button variant="ghost" size="sm" onClick={() => onEnterAdvanced?.()}>
              高级视图
            </Button>
          </div>
        </div>
      </header>
    );
  }

  const cliCommands = buildWorkspaceCliCommands(overview, selectedScopeKey);

  return (
    <header className="shrink-0">
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2 border-b border-line">
        <div className="flex min-w-0 items-end gap-2">
          {onExitAdvanced && (
            <div className="pb-1.5">
              <Button variant="ghost" size="sm" onClick={onExitAdvanced}>
                ← 返回简洁视图
              </Button>
            </div>
          )}
          <div className="-mb-px min-w-0">
            <Tabs<WorldSubView> items={SUB_VIEW_TABS} active={subView} onChange={onChangeSubView} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pb-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
            <Dot tone={status.tone} size="xs" pulse={status.pulse} />
            <span>{status.label}</span>
          </span>

          <Button variant="secondary" size="sm" onClick={onOpenInbox}>
            待处理
            {inboxPendingCount > 0 && <Count n={inboxPendingCount} />}
          </Button>

          <Button variant="primary" size="sm" onClick={onOpenWizard}>
            + 接入
          </Button>

          <div ref={menuRef} className="relative">
            <Button
              variant="ghost"
              size="sm"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              ···
            </Button>
            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-20 mt-1 min-w-[128px] rounded-control border border-line bg-surface p-1 shadow-md"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center rounded-sm px-2.5 py-1.5 text-left text-xs text-fg hover:bg-surface-muted"
                  onClick={() => {
                    setMenuOpen(false);
                    setCliOpen(true);
                  }}
                >
                  CLI 命令
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <HeaderCliDrawer
        open={cliOpen}
        runtime={overview?.runtime}
        cliCommands={cliCommands}
        onClose={() => setCliOpen(false)}
      />
    </header>
  );
}
