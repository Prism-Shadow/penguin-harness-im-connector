/**
 * Main `插件与指令` workbench section inside the `扩展` tab:
 * - Default-closed `CollapsibleSection` (`已注册斜杠指令`) -> native `Table` (`指令 | 来源 | 权限 | 说明`)
 * - `RuledSection` (`扩展插件`) -> native `Table` (`名称 | 触发方式 | 作用范围 | 状态 | 操作`)
 * - Hosts `ExtensionCreateDrawer`, `ExtensionWorkbenchDrawer`, and delete `ConfirmModal`.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  CollapsibleSection,
  ConfirmModal,
  Dot,
  EmptyState,
  RuledSection,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
  WorldOverviewResponse,
  WorldRegisteredCommandInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import {
  deleteWorldExtension,
  downloadWorldExtensionExport,
  patchWorldExtension,
  reloadWorldExtension,
  type WorldExtensionExportFormat,
} from "../../api-extensions";
import {
  COMMAND_PERMISSION_LABELS,
  extractExactExtensionError,
  formatExtensionTriggers,
  resolveExtensionStatus,
} from "./extension-helpers";
import { ExtensionCreateDrawer } from "./ExtensionCreateDrawer";
import { ExtensionRowActions } from "./ExtensionRowActions";
import {
  ExtensionWorkbenchDrawer,
  type ExtensionWorkbenchTab,
} from "./ExtensionWorkbenchDrawer";

export interface ExtensionsSectionProps {
  extensions: readonly WorldExtensionRecord[];
  commands: readonly WorldRegisteredCommandInfo[];
  bindings: readonly WorldBindingRecord[];
  scopes: readonly WorldScopeNode[];
  defaultScopeKey: string;
  overview?: WorldOverviewResponse | null;
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo | null;
  busy: boolean;
  initialOpenExtensionName?: string | null;
  onConsumeInitialExtension?: () => void;
  onRefresh: () => Promise<void>;
}

function RegisteredCommandsTable({ commands }: { commands: readonly WorldRegisteredCommandInfo[] }) {
  if (commands.length === 0) {
    return (
      <div className="p-3 text-xs text-fg-muted">暂无已注册斜杠指令。</div>
    );
  }
  return (
    <div className="p-3">
      <Table size="sm" caption="已注册斜杠指令">
        <TableHead>
          <TableHeaderCell>指令</TableHeaderCell>
          <TableHeaderCell>来源</TableHeaderCell>
          <TableHeaderCell>权限</TableHeaderCell>
          <TableHeaderCell>说明</TableHeaderCell>
        </TableHead>
        <TableBody>
          {commands.map((cmd) => (
            <TableRow key={`${cmd.source}:${cmd.extensionName ?? "builtin"}:${cmd.name}`}>
              <TableCell nowrap>
                <span className="font-mono font-medium text-fg">/{cmd.name}</span>
                {cmd.aliases.length > 0 && (
                  <span className="text-xs text-fg-muted">
                    {" "}
                    ({cmd.aliases.map((a) => `/${a}`).join(", ")})
                  </span>
                )}
              </TableCell>
              <TableCell nowrap>
                <span className="text-fg-subtle">
                  {cmd.source === "builtin" ? "内置" : cmd.extensionName || "扩展"}
                </span>
              </TableCell>
              <TableCell nowrap>
                {COMMAND_PERMISSION_LABELS[cmd.permission] ?? cmd.permission}
              </TableCell>
              <TableCell>
                <span className="text-fg-muted">{cmd.description}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function RegisteredCommandsSection({
  commands,
}: {
  commands: readonly WorldRegisteredCommandInfo[];
}) {
  const builtinCount = useMemo(
    () => commands.filter((c) => c.source === "builtin").length,
    [commands],
  );
  const extCmdCount = commands.length - builtinCount;

  return (
    <CollapsibleSection
      title="已注册斜杠指令"
      meta={`内置 ${builtinCount} · 扩展 ${extCmdCount}`}
      defaultOpen={false}
    >
      <RegisteredCommandsTable commands={commands} />
    </CollapsibleSection>
  );
}

function formatExtensionScopeSummary(ext: WorldExtensionRecord): string {
  if (ext.scopePolicy?.mode === "only") return `仅 ${ext.scopePolicy.scopes.length} 群`;
  if (ext.scopePolicy?.mode === "except") return `排除 ${ext.scopePolicy.scopes.length} 群`;
  if (ext.scopePolicy?.mode === "all") return "全部群聊";
  return ext.scopeKey || "*";
}

function ExtensionsTable({
  extensions,
  disabled,
  onOpenWorkbench,
  onReload,
  onToggleEnabled,
  onExport,
  onRequestDelete,
}: {
  extensions: readonly WorldExtensionRecord[];
  disabled: boolean;
  onOpenWorkbench: (ext: WorldExtensionRecord, tab: ExtensionWorkbenchTab) => void;
  onReload: (name: string) => void;
  onToggleEnabled: (ext: WorldExtensionRecord) => void;
  onExport: (name: string, format: WorldExtensionExportFormat) => void;
  onRequestDelete: (name: string) => void;
}) {
  return (
    <Table size="sm" caption="扩展插件列表">
      <TableHead>
        <TableHeaderCell>名称</TableHeaderCell>
        <TableHeaderCell>触发方式</TableHeaderCell>
        <TableHeaderCell>作用范围</TableHeaderCell>
        <TableHeaderCell>状态</TableHeaderCell>
        <TableHeaderCell align="right">操作</TableHeaderCell>
      </TableHead>
      <TableBody>
        {extensions.map((ext) => {
          const status = resolveExtensionStatus(ext);
          return (
            <TableRow key={ext.name}>
              <TableCell nowrap>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-fg">{ext.title || ext.name}</span>
                  {ext.packageKind === "directory" && (
                    <Badge tone="neutral" size="sm">
                      扩展包
                    </Badge>
                  )}
                </div>
                {ext.title && ext.title !== ext.name && (
                  <div className="font-mono text-xs text-fg-muted">{ext.name}</div>
                )}
              </TableCell>
              <TableCell>
                <span className="text-fg-subtle">{formatExtensionTriggers(ext)}</span>
              </TableCell>
              <TableCell>
                <span
                  className="block truncate font-mono text-fg-subtle"
                  style={{ maxWidth: 140 }}
                  title={formatExtensionScopeSummary(ext)}
                >
                  {formatExtensionScopeSummary(ext)}
                </span>
              </TableCell>
              <TableCell nowrap>
                <span className="inline-flex items-center gap-1.5">
                  <Dot tone={status.tone} />
                  <span>{status.label}</span>
                </span>
              </TableCell>
              <TableCell align="right" nowrap>
                <ExtensionRowActions
                  extension={ext}
                  disabled={disabled}
                  onOpenWorkbench={onOpenWorkbench}
                  onReload={onReload}
                  onToggleEnabled={onToggleEnabled}
                  onExport={onExport}
                  onRequestDelete={onRequestDelete}
                />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function useExtensionsSectionState({
  extensions,
  initialOpenExtensionName,
  onConsumeInitialExtension,
  onRefresh,
}: Pick<
  ExtensionsSectionProps,
  "extensions" | "initialOpenExtensionName" | "onConsumeInitialExtension" | "onRefresh"
>) {
  const [actionBusy, setActionBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeExtName, setActiveExtName] = useState<string | null>(() => {
    if (!initialOpenExtensionName) return null;
    return extensions.find((e) => e.name === initialOpenExtensionName)?.name ?? null;
  });
  const [workbenchTab, setWorkbenchTab] = useState<ExtensionWorkbenchTab>("source");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  useEffect(() => {
    if (!initialOpenExtensionName) return;
    const match = extensions.find((e) => e.name === initialOpenExtensionName);
    if (!match) return;
    setActiveExtName(match.name);
    setWorkbenchTab("source");
    onConsumeInitialExtension?.();
  }, [initialOpenExtensionName, extensions, onConsumeInitialExtension]);

  const activeExtension = useMemo(
    () => (activeExtName ? (extensions.find((e) => e.name === activeExtName) ?? null) : null),
    [extensions, activeExtName],
  );

  const openWorkbench = (ext: WorldExtensionRecord, tab: ExtensionWorkbenchTab) => {
    setActiveExtName(ext.name);
    setWorkbenchTab(tab);
  };

  const handleReload = async (name: string) => {
    setActionBusy(true);
    try {
      await reloadWorldExtension(name);
      toastSuccess(`已热重载「${name}」`);
      await onRefresh();
    } catch (err) {
      toastError(extractExactExtensionError(err, `热重载「${name}」失败。`));
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleEnabled = async (ext: WorldExtensionRecord) => {
    setActionBusy(true);
    try {
      const nextEnabled = !ext.enabled;
      await patchWorldExtension(ext.name, { enabled: nextEnabled });
      toastSuccess(nextEnabled ? `已启用「${ext.name}」` : `已停用「${ext.name}」`);
      await onRefresh();
    } catch (err) {
      toastError(extractExactExtensionError(err, `更新「${ext.name}」状态失败。`));
    } finally {
      setActionBusy(false);
    }
  };

  const handleDelete = async (name: string) => {
    setActionBusy(true);
    try {
      await deleteWorldExtension(name);
      toastSuccess(`已删除扩展「${name}」`);
      if (activeExtName === name) setActiveExtName(null);
      setDeleteTarget(null);
      await onRefresh();
    } catch (err) {
      toastError(extractExactExtensionError(err, `删除扩展「${name}」失败。`));
    } finally {
      setActionBusy(false);
    }
  };

  const handleExport = async (name: string, format: WorldExtensionExportFormat) => {
    try {
      await downloadWorldExtensionExport(name, format);
      toastSuccess("已导出分享包（不含聊天记录与凭据）");
    } catch (err) {
      toastError(extractExactExtensionError(err, `导出扩展「${name}」失败。`));
    }
  };

  return {
    actionBusy,
    createOpen,
    setCreateOpen,
    activeExtension,
    setActiveExtName,
    workbenchTab,
    setWorkbenchTab,
    deleteTarget,
    setDeleteTarget,
    openWorkbench,
    handleReload,
    handleToggleEnabled,
    handleExport,
    handleDelete,
  };
}

export function ExtensionsSection({
  extensions,
  commands,
  bindings,
  scopes,
  defaultScopeKey,
  overview,
  restrictedIsolation,
  busy,
  initialOpenExtensionName,
  onConsumeInitialExtension,
  onRefresh,
}: ExtensionsSectionProps) {
  const st = useExtensionsSectionState({
    extensions,
    initialOpenExtensionName,
    onConsumeInitialExtension,
    onRefresh,
  });
  const controlsDisabled = busy || st.actionBusy;

  return (
    <div className="space-y-4">
      <RegisteredCommandsSection commands={commands} />

      <RuledSection
        title="扩展插件"
        count={extensions.length}
        info="群聊小指令、入群欢迎、关键词秒回与定时任务均在此管理；命中指令可 0 Token 秒回，也可按需转交 AI。"
        actions={
          <Button
            variant="primary"
            size="sm"
            disabled={controlsDisabled}
            onClick={() => st.setCreateOpen(true)}
          >
            + 新建
          </Button>
        }
      >
        {extensions.length === 0 ? (
          <EmptyState
            title="还没有扩展插件"
            description="可用内置模板一键创建签到积分、关键词秒回、新人欢迎或定时群聊摘要。"
            action={
              <Button
                variant="primary"
                size="sm"
                disabled={controlsDisabled}
                onClick={() => st.setCreateOpen(true)}
              >
                + 新建
              </Button>
            }
          />
        ) : (
          <ExtensionsTable
            extensions={extensions}
            disabled={controlsDisabled}
            onOpenWorkbench={st.openWorkbench}
            onReload={(name) => void st.handleReload(name)}
            onToggleEnabled={(ext) => void st.handleToggleEnabled(ext)}
            onExport={(name, format) => void st.handleExport(name, format)}
            onRequestDelete={st.setDeleteTarget}
          />
        )}
      </RuledSection>

      <ExtensionCreateDrawer
        open={st.createOpen}
        bindings={bindings}
        scopes={scopes}
        defaultScopeKey={defaultScopeKey}
        busy={controlsDisabled}
        onCreated={(created) => {
          st.setCreateOpen(false);
          st.setActiveExtName(created.name);
          st.setWorkbenchTab("source");
        }}
        onRefresh={onRefresh}
        onClose={() => st.setCreateOpen(false)}
      />

      <ExtensionWorkbenchDrawer
        open={Boolean(st.activeExtension)}
        extension={st.activeExtension}
        initialTab={st.workbenchTab}
        scopes={scopes}
        bindings={bindings}
        defaultScopeKey={defaultScopeKey}
        overview={overview}
        restrictedIsolation={restrictedIsolation ?? overview?.restrictedIsolation ?? null}
        onRefresh={onRefresh}
        onClose={() => st.setActiveExtName(null)}
      />

      <ConfirmModal
        open={st.deleteTarget !== null}
        title="删除扩展插件"
        onClose={() => st.setDeleteTarget(null)}
        onConfirm={() => {
          if (st.deleteTarget) void st.handleDelete(st.deleteTarget);
        }}
        confirmLabel="删除"
        cancelLabel="取消"
        tone="danger"
        busy={controlsDisabled}
      >
        <p className="text-sm text-fg">确定删除扩展插件「{st.deleteTarget}」？</p>
      </ConfirmModal>
    </div>
  );
}
