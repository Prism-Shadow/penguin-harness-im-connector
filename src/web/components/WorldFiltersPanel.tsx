/**
 * Scripts Workbench (`WorldFiltersPanel`):
 * - Penguin native `RuledSection` + `Table` (`名称` | `方向` | `作用范围` | `状态` | `操作`)
 * - Right-side `Drawer` for creating rules (`FilterRuleForm`, hosting the single quick-presets section)
 * - Right-side `FilterRevisionsDrawer` auto-opening on `source` tab after scaffolding or preset script creation
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  ConfirmModal,
  Dot,
  Drawer,
  EmptyState,
  RuledSection,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  Tabs,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldActivityEntry,
  type WorldBindingRecord,
  type WorldExtensionRecord,
  type WorldHookFilterRule,
  type WorldOverviewResponse,
  type WorldRegisteredCommandInfo,
  type WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  deleteWorldFilter,
  upsertWorldFilter,
  type CreateWorldFilterFromPresetResponse,
  type UpsertWorldFilterInput,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import { ExtensionsSection } from "./extensions/ExtensionsSection";
import { isRuleTripped, resolveRuleStatus } from "./filter-preset-meta";
import { FilterRevisionsDrawer, type FilterDrawerTab } from "./FilterRevisionsDrawer";
import { FilterRuleForm } from "./FilterRuleForm";

export type WorldExtensionsSubTab = "extensions" | "filters";

/** Props for `WorldFiltersPanel`. */
export interface WorldFiltersPanelProps {
  filters: readonly WorldHookFilterRule[];
  extensions?: readonly WorldExtensionRecord[];
  commands?: readonly WorldRegisteredCommandInfo[];
  bindings?: readonly WorldBindingRecord[];
  scopes?: readonly WorldScopeNode[];
  selectedScopeKey?: string | null;
  busy: boolean;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  initialSubTab?: WorldExtensionsSubTab;
  initialOpenFilterName?: string | null;
  initialEditRuleName?: string | null;
  onConsumeInitialEdit?: () => void;
  initialOpenExtensionName?: string | null;
  onConsumeInitialExtension?: () => void;
  overview?: WorldOverviewResponse | null;
}

/** Manages mutations, drawer state, deep-link auto-open, and delete confirmation for `WorldFiltersPanel`. */
function useWorldFiltersState(props: WorldFiltersPanelProps) {
  const {
    filters,
    onUpsertFilter,
    onDeleteFilter,
    onRefresh,
    initialOpenFilterName,
    initialEditRuleName,
    onConsumeInitialEdit,
  } = props;
  const targetInitialName = initialOpenFilterName ?? initialEditRuleName ?? null;
  const initialMatch = targetInitialName
    ? (filters.find((rule) => rule.name === targetInitialName) ?? null)
    : null;
  const [filterBusy, setFilterBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeRuleName, setActiveRuleName] = useState<string | null>(() => initialMatch?.name ?? null);
  const [drawerTab, setDrawerTab] = useState<FilterDrawerTab>(() =>
    initialMatch ? (initialMatch.kind === "command" ? "source" : "dryrun") : "source",
  );
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [trippedMap, setTrippedMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!targetInitialName) return;
    const match = filters.find((rule) => rule.name === targetInitialName);
    if (!match) return;
    setActiveRuleName(match.name);
    setDrawerTab(match.kind === "command" ? "source" : "dryrun");
    onConsumeInitialEdit?.();
  }, [targetInitialName, filters, onConsumeInitialEdit]);

  const openDrawer = (rule: WorldHookFilterRule, tab: FilterDrawerTab) => {
    setActiveRuleName(rule.name);
    setDrawerTab(tab);
  };

  const handleSaveRule = async (input: UpsertWorldFilterInput) => {
    setFilterBusy(true);
    try {
      let savedName = input.name;
      let shouldOpenSource = Boolean(input.scaffold);
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        const res = await upsertWorldFilter(input);
        savedName = res.filter?.name || input.name;
        shouldOpenSource = Boolean(input.scaffold) || res.filter?.kind === "command";
        toastSuccess(`已保存「${savedName}」`);
        await onRefresh();
      }
      setCreateOpen(false);
      if (shouldOpenSource) {
        setActiveRuleName(savedName);
        setDrawerTab("source");
      }
    } catch (err) {
      if (!onUpsertFilter) toastError(friendlyWorldError(err, "保存过滤脚本失败，请稍后重试。"));
    } finally {
      setFilterBusy(false);
    }
  };

  const handlePresetCreated = (res: CreateWorldFilterFromPresetResponse) => {
    setCreateOpen(false);
    const created = res.filter;
    if (created?.name && created.kind === "command") {
      setActiveRuleName(created.name);
      setDrawerTab("source");
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setFilterBusy(true);
    try {
      if (onDeleteFilter) {
        await onDeleteFilter(name);
      } else {
        await deleteWorldFilter(name);
        toastSuccess(`已删除「${name}」`);
        await onRefresh();
      }
      if (activeRuleName === name) setActiveRuleName(null);
      setDeleteTarget(null);
    } catch (err) {
      if (!onDeleteFilter) toastError(friendlyWorldError(err, "删除过滤脚本失败，请稍后重试。"));
    } finally {
      setFilterBusy(false);
    }
  };

  return {
    filterBusy,
    createOpen,
    setCreateOpen,
    activeRuleName,
    setActiveRuleName,
    drawerTab,
    deleteTarget,
    setDeleteTarget,
    trippedMap,
    setTrippedMap,
    openDrawer,
    handleSaveRule,
    handlePresetCreated,
    handleDeleteFilter,
  };
}

/** Penguin native `Table` of persisted filter scripts (`名称 / 方向 / 作用范围 / 状态 / 操作`). */
function FiltersTableBody({
  filters,
  trippedMap,
  recentActivity,
  disabled,
  onOpenDrawer,
  onRequestDelete,
}: {
  filters: readonly WorldHookFilterRule[];
  trippedMap: Readonly<Record<string, boolean>>;
  recentActivity: readonly WorldActivityEntry[];
  disabled: boolean;
  onOpenDrawer: (rule: WorldHookFilterRule, tab: FilterDrawerTab) => void;
  onRequestDelete: (name: string) => void;
}) {
  return (
    <Table size="sm" caption="过滤脚本列表">
      <TableHead>
        <TableHeaderCell>名称</TableHeaderCell>
        <TableHeaderCell>方向</TableHeaderCell>
        <TableHeaderCell>作用范围</TableHeaderCell>
        <TableHeaderCell>状态</TableHeaderCell>
        <TableHeaderCell align="right">操作</TableHeaderCell>
      </TableHead>
      <TableBody>
        {filters.map((rule) => {
          const direction = normalizeWorldHookFilterDirection(rule.direction);
          const status = resolveRuleStatus(rule, isRuleTripped(rule, trippedMap, recentActivity));
          return (
            <TableRow key={rule.name}>
              <TableCell nowrap>
                <span className="font-medium text-fg">{rule.name}</span>
              </TableCell>
              <TableCell nowrap>{direction === "outbound" ? "出站" : "入站"}</TableCell>
              <TableCell>
                <span className="font-mono text-fg-subtle">{rule.bindingName || rule.scopeKey}</span>
              </TableCell>
              <TableCell nowrap>
                <span className="inline-flex items-center gap-1.5">
                  <Dot tone={status.tone} />
                  <span>{status.label}</span>
                </span>
              </TableCell>
              <TableCell align="right" nowrap>
                <span className="inline-flex items-center gap-2">
                  <TextAction
                    disabled={disabled}
                    onClick={() => onOpenDrawer(rule, rule.kind === "command" ? "source" : "dryrun")}
                  >
                    编辑
                  </TextAction>
                  <TextAction disabled={disabled} onClick={() => onOpenDrawer(rule, "dryrun")}>
                    试跑
                  </TextAction>
                  <TextAction tone="danger" disabled={disabled} onClick={() => onRequestDelete(rule.name)}>
                    删除
                  </TextAction>
                </span>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function FilterScriptsSection({
  filters,
  bindings,
  scopes,
  effectiveScope,
  recentActivity,
  overview,
  disabled,
  activeRule,
  state: st,
  onRefresh,
}: {
  filters: readonly WorldHookFilterRule[];
  bindings: readonly WorldBindingRecord[];
  scopes: readonly WorldScopeNode[];
  effectiveScope: string;
  recentActivity: readonly WorldActivityEntry[];
  overview?: WorldOverviewResponse | null;
  disabled: boolean;
  activeRule: WorldHookFilterRule | null;
  state: ReturnType<typeof useWorldFiltersState>;
  onRefresh: () => Promise<void>;
}) {
  return (
    <>
      <RuledSection
        title="过滤脚本"
        count={filters.length}
        info="入站脚本在唤醒 AI 前决定放行/暂缓/丢弃；出站脚本在发回平台前脱敏或拦截。"
        actions={
          <Button variant="primary" size="sm" disabled={disabled} onClick={() => st.setCreateOpen(true)}>
            + 新建
          </Button>
        }
      >
        {filters.length === 0 ? (
          <EmptyState
            title="还没有过滤脚本"
            action={
              <Button variant="primary" size="sm" disabled={disabled} onClick={() => st.setCreateOpen(true)}>
                + 新建
              </Button>
            }
          />
        ) : (
          <FiltersTableBody
            filters={filters}
            trippedMap={st.trippedMap}
            recentActivity={recentActivity}
            disabled={disabled}
            onOpenDrawer={st.openDrawer}
            onRequestDelete={st.setDeleteTarget}
          />
        )}
      </RuledSection>

      <Drawer
        open={st.createOpen}
        side="right"
        title="新建过滤脚本"
        onClose={() => st.setCreateOpen(false)}
        widthClass="max-w-lg"
      >
        <FilterRuleForm
          bindings={bindings}
          scopes={scopes}
          defaultScopeKey={effectiveScope}
          busy={disabled}
          onSubmit={st.handleSaveRule}
          onCancel={() => st.setCreateOpen(false)}
          onRefresh={onRefresh}
          onPresetCreated={st.handlePresetCreated}
        />
      </Drawer>

      <FilterRevisionsDrawer
        open={Boolean(activeRule)}
        rule={activeRule}
        initialTab={st.drawerTab}
        defaultScopeKey={effectiveScope}
        overview={overview}
        onRestored={onRefresh}
        onClose={() => st.setActiveRuleName(null)}
        onTrippedChange={(name, tripped) =>
          st.setTrippedMap((prev) => (prev[name] === tripped ? prev : { ...prev, [name]: tripped }))
        }
      />

      <ConfirmModal
        open={st.deleteTarget !== null}
        title="删除过滤脚本"
        onClose={() => st.setDeleteTarget(null)}
        onConfirm={() => {
          if (st.deleteTarget) void st.handleDeleteFilter(st.deleteTarget);
        }}
        confirmLabel="删除"
        cancelLabel="取消"
        tone="danger"
        busy={disabled}
      >
        <p className="text-sm text-fg">确定删除过滤脚本「{st.deleteTarget}」？</p>
      </ConfirmModal>
    </>
  );
}

/** Extensions & Scripts Workbench: `插件与指令` | `收发过滤脚本` Tabs + Drawers. */
export function WorldFiltersPanel(props: WorldFiltersPanelProps) {
  const {
    filters,
    bindings,
    scopes,
    selectedScopeKey,
    busy,
    onRefresh,
    overview,
    initialSubTab,
    initialOpenFilterName,
    initialEditRuleName,
    initialOpenExtensionName,
    onConsumeInitialExtension,
  } = props;
  const effectiveExtensions = props.extensions ?? overview?.extensions ?? [];
  const effectiveCommands = props.commands ?? overview?.commands ?? [];
  const effectiveBindings = bindings ?? overview?.bindings ?? [];
  const effectiveScopes = scopes ?? overview?.scopes ?? [];
  const effectiveScope = selectedScopeKey || effectiveScopes[0]?.scopeKey || "*";
  const recentActivity = overview?.recentActivity ?? [];
  const st = useWorldFiltersState(props);
  const controlsDisabled = busy || st.filterBusy;

  const [subTab, setSubTab] = useState<WorldExtensionsSubTab>(() => {
    if (initialOpenExtensionName) return "extensions";
    if (initialOpenFilterName || initialEditRuleName) return "filters";
    if (initialSubTab) return initialSubTab;
    if (props.extensions === undefined && overview === undefined && filters.length > 0) {
      return "filters";
    }
    return "extensions";
  });

  useEffect(() => {
    if (initialOpenExtensionName) setSubTab("extensions");
  }, [initialOpenExtensionName]);

  useEffect(() => {
    if (initialOpenFilterName || initialEditRuleName) setSubTab("filters");
  }, [initialOpenFilterName, initialEditRuleName]);

  const activeRule = useMemo(
    () => (st.activeRuleName ? (filters.find((r) => r.name === st.activeRuleName) ?? null) : null),
    [filters, st.activeRuleName],
  );

  const subTabs = useMemo(
    () => [
      { key: "extensions" as const, label: `插件与指令 (${effectiveExtensions.length})` },
      { key: "filters" as const, label: `收发过滤脚本 (${filters.length})` },
    ],
    [effectiveExtensions.length, filters.length],
  );

  return (
    <div className="space-y-4">
      <div className="border-b border-line">
        <Tabs<WorldExtensionsSubTab> items={subTabs} active={subTab} onChange={setSubTab} />
      </div>

      {subTab === "extensions" ? (
        <ExtensionsSection
          extensions={effectiveExtensions}
          commands={effectiveCommands}
          bindings={effectiveBindings}
          scopes={effectiveScopes}
          defaultScopeKey={effectiveScope}
          overview={overview}
          busy={controlsDisabled}
          initialOpenExtensionName={initialOpenExtensionName}
          onConsumeInitialExtension={onConsumeInitialExtension}
          onRefresh={onRefresh}
        />
      ) : (
        <FilterScriptsSection
          filters={filters}
          bindings={effectiveBindings}
          scopes={effectiveScopes}
          effectiveScope={effectiveScope}
          recentActivity={recentActivity}
          overview={overview}
          disabled={controlsDisabled}
          activeRule={activeRule}
          state={st}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}
