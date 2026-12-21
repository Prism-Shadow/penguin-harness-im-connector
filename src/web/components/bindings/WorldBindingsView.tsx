/**
 * Rules View ("规则"):
 * - Top `RuledSection("空间绑定规则")`: crisp 5-column `table-fixed` Penguin `Table`.
 * - Bottom default-closed `CollapsibleSection("机器人默认规则")`: per-bot defaults via `AccountRulesSection`.
 */
import { useMemo, useState } from "react";
import {
  Button,
  CollapsibleSection,
  ConfirmModal,
  Dot,
  EmptyState,
  GlyphIcon,
  ICONS,
  RuledSection,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextAction,
} from "@prismshadow/penguin-ui";
import type { WorldBindingRecord, WorldOverviewResponse } from "../../../shared/vocabulary.js";
import type {
  CreateWorldAccountPayload,
  CreateWorldBindingPayload,
  PatchWorldBindingPayload,
} from "../../api";
import { WorldPlatformIcon } from "../WorldPlatformIcon";
import { AccountRulesSection } from "./AccountRuleCard";
import { BindingEditorModal } from "./BindingEditorModal";
import {
  BACK_LABELS,
  OFFLINE_MODE_LABELS,
  resolveBindingIsolation,
  TRIGGER_LABELS,
  triggerChoiceOf,
} from "./BindingRowControls";

export interface WorldBindingsViewProps {
  overview: WorldOverviewResponse;
  sessionId: string;
  availableSessions?: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onOpenSession?: (sessionId: string) => void;
}

function BindingsRulesTable({
  bindings,
  allBindings,
  sessionId,
  sessionTitleById,
  busy,
  onEdit,
  onPatchBinding,
  onDelete,
  onOpenSession,
}: {
  bindings: readonly WorldBindingRecord[];
  allBindings: readonly WorldBindingRecord[];
  sessionId: string;
  sessionTitleById: ReadonlyMap<string, string>;
  busy: boolean;
  onEdit: (name: string) => void;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDelete: (binding: WorldBindingRecord) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <Table size="sm" caption="空间绑定规则" tableClassName="table-fixed" style={{ tableLayout: "fixed" }}>
      <TableHead>
        <TableHeaderCell style={{ width: "30%" }}>空间</TableHeaderCell>
        <TableHeaderCell style={{ width: "20%" }}>策略</TableHeaderCell>
        <TableHeaderCell style={{ width: "12%" }}>离线</TableHeaderCell>
        <TableHeaderCell style={{ width: "16%" }}>会话</TableHeaderCell>
        <TableHeaderCell align="right" style={{ width: "22%" }}>操作</TableHeaderCell>
      </TableHead>
      <TableBody>
        {bindings.map((b) => {
          const triggerLabel = TRIGGER_LABELS[triggerChoiceOf(b)];
          const backLabel = BACK_LABELS[b.back];
          const offlineLabel = b.offlineCatchUp ? OFFLINE_MODE_LABELS[b.offlineCatchUp] : "跟随全局";
          const boundTitle =
            sessionTitleById.get(b.sessionId) ??
            (b.sessionId === sessionId ? "当前对话" : b.sessionId.slice(0, 10));
          const isolation = resolveBindingIsolation(b, allBindings);
          const statusTone = !b.enabled
            ? "neutral"
            : b.compatibility?.status === "incompatible"
              ? "danger"
              : b.compatibility?.status === "degraded"
                ? "attention"
                : "success";

          const subTags: string[] = [];
          if (b.inboundFilter && b.outboundFilter) subTags.push("入站/出站脚本");
          else if (b.inboundFilter) subTags.push("入站脚本");
          else if (b.outboundFilter) subTags.push("出站脚本");
          if (b.syncDesktopOutput) subTags.push("播报");
          const subText = subTags.join(" · ");

          return (
            <TableRow key={b.name}>
              <TableCell>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="relative inline-flex shrink-0 items-center">
                    <WorldPlatformIcon platform={b.platform} size={16} />
                    <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-surface p-[1px]">
                      <Dot tone={statusTone} size="xs" />
                    </span>
                  </span>
                  <div className="min-w-0">
                    <div className="truncate font-medium text-fg" title={b.chatLabel}>
                      {b.chatLabel}
                      {b.topicLabel ? ` / ${b.topicLabel}` : ""}
                    </div>
                    {subText && <div className="truncate text-xs text-fg-muted">{subText}</div>}
                  </div>
                </div>
              </TableCell>
              <TableCell>
                <div className="truncate" title={`${triggerLabel} · ${backLabel}`}>
                  {`${triggerLabel} · ${backLabel}`}
                </div>
              </TableCell>
              <TableCell className="text-fg-muted">
                <div className="truncate" title={offlineLabel}>{offlineLabel}</div>
              </TableCell>
              <TableCell className="overflow-hidden">
                <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                  {onOpenSession ? (
                    <button
                      type="button"
                      className="min-w-0 max-w-full truncate text-left text-fg hover:underline"
                      title={boundTitle}
                      onClick={() => onOpenSession(b.sessionId)}
                    >
                      {boundTitle}
                    </button>
                  ) : (
                    <span className="truncate" title={boundTitle}>{boundTitle}</span>
                  )}
                  {isolation.mode === "shared" && <span className="shrink-0 text-fg-muted">共享</span>}
                </div>
              </TableCell>
              <TableCell align="right">
                <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                  <TextAction onClick={() => onEdit(b.name)}>编辑</TextAction>
                  <Switch
                    checked={b.enabled}
                    disabled={busy}
                    aria-label={`开关 ${b.chatLabel}`}
                    onChange={(enabled) => void onPatchBinding(b.name, { enabled })}
                  />
                  <TextAction tone="danger" disabled={busy} onClick={() => onDelete(b)}>
                    删除
                  </TextAction>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export function WorldBindingsView({
  overview,
  sessionId,
  availableSessions = [],
  agents,
  defaultAgentId,
  busy,
  onCreateBinding,
  onPatchBinding,
  onDeleteBinding,
  onCreateAccount,
  onDeleteAccount,
  onSplitIndependent,
  onOpenSession,
}: WorldBindingsViewProps) {
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [addingScope, setAddingScope] = useState(false);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [deletingBinding, setDeletingBinding] = useState<WorldBindingRecord | null>(null);

  const sessionBindings = overview.bindings.filter((b) => b.sessionId === sessionId);
  const otherBindingsCount = overview.bindings.length - sessionBindings.length;
  const visibleBindings = showAllSessions ? overview.bindings : sessionBindings;

  const editingBinding = useMemo(
    () => (editingName ? (overview.bindings.find((b) => b.name === editingName) ?? null) : null),
    [editingName, overview.bindings],
  );

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  return (
    <div className="space-y-6">
      <RuledSection
        title="空间绑定规则"
        count={visibleBindings.length}
        info="决定各群聊或私聊的被动接收与自动发回规则；主动读取或发送不受绑定限制。"
        actions={
          <>
            {otherBindingsCount > 0 && (
              <Button variant="secondary" size="sm" onClick={() => setShowAllSessions((v) => !v)}>
                {showAllSessions ? "仅当前对话" : `全部 (${overview.bindings.length})`}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setAddingScope(true)}>
              <GlyphIcon d={ICONS.plus} size={13} />
              <span>添加规则</span>
            </Button>
          </>
        }
      >
        {visibleBindings.length === 0 ? (
          <EmptyState
            title="暂无空间绑定规则"
            description="在「机器人」页点选空间即可绑定，或点击右上角手动添加。"
          />
        ) : (
          <BindingsRulesTable
            bindings={visibleBindings}
            allBindings={overview.bindings}
            sessionId={sessionId}
            sessionTitleById={sessionTitleById}
            busy={busy}
            onEdit={setEditingName}
            onPatchBinding={onPatchBinding}
            onDelete={setDeletingBinding}
            onOpenSession={onOpenSession}
          />
        )}
      </RuledSection>

      <CollapsibleSection
        title="机器人默认规则"
        meta={`${overview.accounts.length} 个账号`}
        defaultOpen={false}
      >
        <div className="p-3">
          <AccountRulesSection
            accounts={overview.accounts}
            agents={agents}
            defaultAgentId={defaultAgentId}
            busy={busy}
            embedded
            onCreateAccount={onCreateAccount}
            onDeleteAccount={onDeleteAccount}
          />
        </div>
      </CollapsibleSection>

      {addingScope && (
        <BindingEditorModal
          open={addingScope}
          overview={overview}
          sessionId={sessionId}
          busy={busy}
          onCreateBinding={onCreateBinding}
          onClose={() => setAddingScope(false)}
        />
      )}

      {editingBinding && (
        <BindingEditorModal
          open
          overview={overview}
          sessionId={sessionId}
          binding={editingBinding}
          busy={busy}
          onCreateBinding={onCreateBinding}
          onPatchBinding={onPatchBinding}
          onSplitIndependent={onSplitIndependent}
          onClose={() => setEditingName(null)}
        />
      )}

      <ConfirmModal
        open={deletingBinding !== null}
        title="确认删除空间规则"
        tone="danger"
        confirmLabel="删除"
        cancelLabel="取消"
        busy={busy}
        onClose={() => setDeletingBinding(null)}
        onConfirm={() => {
          if (!deletingBinding) return;
          const target = deletingBinding.name;
          setDeletingBinding(null);
          void onDeleteBinding(target);
        }}
      >
        <p className="text-sm text-fg">确定删除空间「{deletingBinding?.chatLabel}」的绑定规则？</p>
      </ConfirmModal>
    </div>
  );
}
