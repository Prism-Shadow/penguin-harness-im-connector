/**
 * Scripts Workbench (`WorldFiltersPanel`):
 * - Penguin native `RuledSection` + `Table` (`名称` | `方向` | `作用范围` | `状态` | `操作`)
 * - Right-side `Drawer` for creating rules (`FilterRuleForm`) and inspecting/editing/diffing/dry-running (`FilterRevisionsDrawer`)
 * - One-click preset strip (30% 抽样 / 3 秒连发合批 / 密钥脱敏 / 草稿拦截)
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  ConfirmModal,
  Dot,
  Drawer,
  EmptyState,
  ListRow,
  RuledSection,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldActivityEntry,
  type WorldBindingRecord,
  type WorldHookFilterRule,
  type WorldOverviewResponse,
  type WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  createWorldFilterFromPreset,
  deleteWorldFilter,
  listWorldFilterPresets,
  upsertWorldFilter,
  type UpsertWorldFilterInput,
  type WorldFilterPresetItem,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import {
  DEFAULT_WORLD_FILTER_PRESETS,
  isRuleTripped,
  resolveEffectiveFilterPresets,
  resolveRuleStatus,
} from "./filter-preset-meta";
import { FilterRevisionsDrawer, type FilterDrawerTab } from "./FilterRevisionsDrawer";
import { FilterRuleForm } from "./FilterRuleForm";

/** Props for `WorldFiltersPanel`. */
export interface WorldFiltersPanelProps {
  filters: readonly WorldHookFilterRule[];
  bindings?: readonly WorldBindingRecord[];
  scopes?: readonly WorldScopeNode[];
  selectedScopeKey?: string | null;
  busy: boolean;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  initialEditRuleName?: string | null;
  onConsumeInitialEdit?: () => void;
  overview?: WorldOverviewResponse | null;
}

/** Manages mutations, preset loading, drawer state, and delete confirmation for `WorldFiltersPanel`. */
function useWorldFiltersState(props: WorldFiltersPanelProps, effectiveScope: string) {
  const { filters, onUpsertFilter, onDeleteFilter, onRefresh, initialEditRuleName, onConsumeInitialEdit } = props;
  const [filterBusy, setFilterBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeRuleName, setActiveRuleName] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<FilterDrawerTab>("source");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [trippedMap, setTrippedMap] = useState<Record<string, boolean>>({});
  const [presets, setPresets] = useState<readonly WorldFilterPresetItem[]>(DEFAULT_WORLD_FILTER_PRESETS);
  const [creatingPresetId, setCreatingPresetId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listWorldFilterPresets()
      .then((res) => {
        if (!cancelled) setPresets(resolveEffectiveFilterPresets(res?.presets));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!initialEditRuleName) return;
    const match = filters.find((rule) => rule.name === initialEditRuleName);
    if (!match) return;
    setActiveRuleName(match.name);
    setDrawerTab(match.kind === "command" ? "source" : "dryrun");
    onConsumeInitialEdit?.();
  }, [initialEditRuleName, filters, onConsumeInitialEdit]);

  const openDrawer = (rule: WorldHookFilterRule, tab: FilterDrawerTab) => {
    setActiveRuleName(rule.name);
    setDrawerTab(tab);
  };

  const handleSaveRule = async (input: UpsertWorldFilterInput) => {
    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess(`已保存「${input.name}」`);
        await onRefresh();
      }
      setCreateOpen(false);
    } catch (err) {
      if (!onUpsertFilter) toastError(friendlyWorldError(err, "保存过滤脚本失败，请稍后重试。"));
    } finally {
      setFilterBusy(false);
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

  const handleCreatePreset = async (preset: WorldFilterPresetItem) => {
    setCreatingPresetId(preset.id);
    try {
      const res = await createWorldFilterFromPreset({
        presetId: preset.id,
        scopeKey: effectiveScope,
        enabled: true,
      });
      toastSuccess(`已创建「${preset.title}」`);
      await onRefresh();
      if (res.filter?.name) {
        setActiveRuleName(res.filter.name);
        setDrawerTab(res.filter.kind === "command" ? "source" : "dryrun");
      }
    } catch (err) {
      toastError(friendlyWorldError(err, "创建模板失败，请稍后重试。"));
    } finally {
      setCreatingPresetId(null);
    }
  };

  return {
    filterBusy, createOpen, setCreateOpen, activeRuleName, setActiveRuleName, drawerTab,
    deleteTarget, setDeleteTarget, trippedMap, setTrippedMap, presets, creatingPresetId,
    openDrawer, handleSaveRule, handleDeleteFilter, handleCreatePreset,
  };
}

/** Empty-state view with one-click preset `ListRow`s. */
function EmptyFiltersBody({
  presets,
  disabled,
  creatingPresetId,
  onOpenCreate,
  onCreatePreset,
}: {
  presets: readonly WorldFilterPresetItem[];
  disabled: boolean;
  creatingPresetId: string | null;
  onOpenCreate: () => void;
  onCreatePreset: (preset: WorldFilterPresetItem) => void;
}) {
  return (
    <div className="space-y-6">
      <EmptyState
        title="还没有过滤脚本"
        action={
          <Button variant="primary" size="sm" disabled={disabled} onClick={onOpenCreate}>
            + 新建
          </Button>
        }
      />

      <RuledSection
        title="常用模板"
        level={3}
        info="一键创建常用脚本或合批规则，创建后可在右侧抽屉直接编辑与试跑。"
      >
        <div className="divide-y divide-line-muted">
          {presets.map((preset) => (
            <ListRow
              key={preset.id}
              title={preset.title}
              meta={preset.direction === "outbound" ? "出站" : "入站"}
              onClick={() => {
                if (!disabled && creatingPresetId === null) onCreatePreset(preset);
              }}
              trailing={
                <TextAction
                  busy={creatingPresetId === preset.id}
                  disabled={disabled || creatingPresetId !== null}
                  onClick={() => onCreatePreset(preset)}
                >
                  创建
                </TextAction>
              }
            />
          ))}
        </div>
      </RuledSection>
    </div>
  );
}

/** Penguin native `Table` of persisted filter scripts plus quiet quick-preset strip. */
function FiltersTableBody({
  filters,
  presets,
  trippedMap,
  recentActivity,
  disabled,
  creatingPresetId,
  onOpenDrawer,
  onRequestDelete,
  onCreatePreset,
}: {
  filters: readonly WorldHookFilterRule[];
  presets: readonly WorldFilterPresetItem[];
  trippedMap: Readonly<Record<string, boolean>>;
  recentActivity: readonly WorldActivityEntry[];
  disabled: boolean;
  creatingPresetId: string | null;
  onOpenDrawer: (rule: WorldHookFilterRule, tab: FilterDrawerTab) => void;
  onRequestDelete: (name: string) => void;
  onCreatePreset: (preset: WorldFilterPresetItem) => void;
}) {
  return (
    <>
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

      <RuledSection
        title="快速模板"
        level={3}
        info="点击即可按当前作用范围一键创建对应脚本或合批规则。"
        className="mt-5"
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {presets.map((preset) => (
            <TextAction
              key={preset.id}
              busy={creatingPresetId === preset.id}
              disabled={disabled || creatingPresetId !== null}
              onClick={() => onCreatePreset(preset)}
            >
              {preset.title}
            </TextAction>
          ))}
        </div>
      </RuledSection>
    </>
  );
}

/** Scripts Workbench: Table + Right-Side Source/Diff/Dry-Run Drawer + Quick Presets. */
export function WorldFiltersPanel(props: WorldFiltersPanelProps) {
  const { filters, bindings, scopes, selectedScopeKey, busy, onRefresh, overview } = props;
  const effectiveBindings = bindings ?? overview?.bindings ?? [];
  const effectiveScope = selectedScopeKey || scopes?.[0]?.scopeKey || "*";
  const recentActivity = overview?.recentActivity ?? [];
  const st = useWorldFiltersState(props, effectiveScope);
  const controlsDisabled = busy || st.filterBusy;

  const activeRule = useMemo(
    () => (st.activeRuleName ? (filters.find((r) => r.name === st.activeRuleName) ?? null) : null),
    [filters, st.activeRuleName],
  );

  return (
    <div className="space-y-4">
      <RuledSection
        title="过滤脚本"
        count={filters.length}
        info="入站脚本在唤醒 AI 前决定放行/暂缓/丢弃；出站脚本在发回平台前脱敏或拦截。"
        actions={
          <Button variant="primary" size="sm" disabled={controlsDisabled} onClick={() => st.setCreateOpen(true)}>
            + 新建
          </Button>
        }
      >
        {filters.length === 0 ? (
          <EmptyFiltersBody
            presets={st.presets}
            disabled={controlsDisabled}
            creatingPresetId={st.creatingPresetId}
            onOpenCreate={() => st.setCreateOpen(true)}
            onCreatePreset={(preset) => void st.handleCreatePreset(preset)}
          />
        ) : (
          <FiltersTableBody
            filters={filters}
            presets={st.presets}
            trippedMap={st.trippedMap}
            recentActivity={recentActivity}
            disabled={controlsDisabled}
            creatingPresetId={st.creatingPresetId}
            onOpenDrawer={st.openDrawer}
            onRequestDelete={st.setDeleteTarget}
            onCreatePreset={(preset) => void st.handleCreatePreset(preset)}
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
          bindings={effectiveBindings}
          defaultScopeKey={effectiveScope}
          busy={controlsDisabled}
          onSubmit={st.handleSaveRule}
          onCancel={() => st.setCreateOpen(false)}
          onRefresh={onRefresh}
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
        busy={controlsDisabled}
      >
        <p className="text-sm text-fg">确定删除过滤脚本「{st.deleteTarget}」？</p>
      </ConfirmModal>
    </div>
  );
}
