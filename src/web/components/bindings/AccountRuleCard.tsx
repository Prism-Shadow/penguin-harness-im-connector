/**
 * Per-bot default rules section ("机器人默认规则") rendered inside `WorldBindingsView`.
 * Uses Penguin native `RuledSection`, `ListRow`, `SettingsGroup`, `PrefRow`, `ToggleRow`,
 * `ChoiceGroup`, `ConfirmModal`, and `Dot` — zero nested card boxes.
 */
import { useState } from "react";
import {
  Button, ChoiceGroup, ConfirmModal, Dot, EmptyState, Field, InfoPopover,
  Input, ListRow, PrefRow, RuledSection, Select, SettingsGroup, TextAction,
  ToggleRow, toastError, toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldAccountRecord, WorldBackMode, WorldGroupJoinPolicy,
  WorldOfflineCatchUpMode, WorldOnMode, WorldPlatform,
  WorldSessionGranularity, WorldTurnProgressMode,
} from "../../../shared/vocabulary.js";
import { updateWorldAccountSecurity, type CreateWorldAccountPayload } from "../../api";
import { friendlyWorldError } from "../../api-meta";
import {
  BACK_LABELS,
  BINDING_PLATFORM_LABELS,
  OFFLINE_MODE_LABELS,
  ON_MODE_LABELS,
  PROGRESS_MODE_LABELS,
} from "./BindingRowControls";

const JOIN_POLICY_OPTIONS = [
  { value: "discover_only", label: "先静默发现" },
  { value: "auto_session", label: "自动建会话" },
] as const;

const GRANULARITY_OPTIONS = [
  { value: "per_channel", label: "按群独立" },
  { value: "per_account", label: "整号单会话" },
] as const;

const ON_OPTIONS = [
  { value: "off", label: "不唤醒" },
  { value: "mention", label: "被 @ 触发" },
  { value: "all", label: "每句触发" },
] as const;

const BACK_OPTIONS = [
  { value: "off", label: "不自动发" },
  { value: "reply", label: "引用回复" },
  { value: "send", label: "发新消息" },
] as const;

const PROGRESS_OPTIONS = [
  { value: "off", label: "关闭" },
  { value: "reaction", label: "表情回应" },
  { value: "live_edit", label: "实时进度卡" },
] as const;

const OFFLINE_OPTIONS = [
  { value: "skip_to_now", label: "跳过旧消息" },
  { value: "digest_batch", label: "合批摘要" },
  { value: "replay_recent", label: "回放最近" },
] as const;

/** Props for `AccountRulesSection`. */
export interface AccountRulesSectionProps {
  accounts: readonly WorldAccountRecord[];
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  /** When true, omits the outer `RuledSection` wrapper (used inside `CollapsibleSection`). */
  embedded?: boolean;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
}

interface AccountRulePatch {
  autoSession?: boolean;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  offlineCatchUp?: WorldOfflineCatchUpMode;
}

function resolveAccountGranularity(acc: WorldAccountRecord): WorldSessionGranularity {
  return (
    acc.sessionGranularity ??
    (acc.config?.sessionGranularity === "per_account" ? "per_account" : "per_channel")
  );
}

function resolveAccountGroupJoinPolicy(acc: WorldAccountRecord): WorldGroupJoinPolicy {
  return (
    acc.groupJoinPolicy ??
    (acc.config?.groupJoinPolicy === "auto_session" ? "auto_session" : "discover_only")
  );
}

function resolveAccountProgressMode(acc: WorldAccountRecord): WorldTurnProgressMode {
  const raw = acc.turnProgressMode ?? acc.config?.turnProgressMode;
  if (raw === "off" || raw === "live_edit" || raw === "reaction") return raw;
  return "reaction";
}

function NewAccountRuleForm({
  agents,
  defaultAgentId,
  busy,
  onSubmit,
  onCancel,
}: {
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onSubmit: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCancel: () => void;
}) {
  const [platform, setPlatform] = useState<WorldPlatform>("feishu");
  const [botId, setBotId] = useState("");
  const [botLabel, setBotLabel] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [autoSession, setAutoSession] = useState(true);
  const [groupJoinPolicy, setGroupJoinPolicy] = useState<WorldGroupJoinPolicy>("discover_only");
  const [granularity, setGranularity] = useState<WorldSessionGranularity>("per_channel");

  const handleSave = async () => {
    const id = botId.trim();
    const agent = agentId.trim();
    if (!id || !agent) return;
    await onSubmit({
      platform,
      botId: id,
      botLabel: botLabel.trim() || `${BINDING_PLATFORM_LABELS[platform]} (${id})`,
      agentId: agent,
      autoSession,
      sessionGranularity: granularity,
      groupJoinPolicy,
      defaultOn: "mention",
      defaultBack: platform === "qq" ? "reply" : "send",
      retainHistory: false,
      enabled: true,
      config: { sessionGranularity: granularity, groupJoinPolicy },
    });
    setBotId("");
    setBotLabel("");
    onCancel();
  };

  return (
    <div className="mb-3 space-y-3 border-b border-line pb-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="平台">
          <Select size="sm" aria-label="平台" value={platform} onChange={(e) => setPlatform(e.target.value as WorldPlatform)}>
            {(Object.entries(BINDING_PLATFORM_LABELS) as [WorldPlatform, string][]).map(([val, label]) => (
              <option key={val} value={val}>{label}</option>
            ))}
          </Select>
        </Field>
        <Field label="AI 助手" required>
          {agents.length > 0 ? (
            <Select size="sm" aria-label="AI 助手" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                </option>
              ))}
            </Select>
          ) : (
            <Input size="sm" value={agentId} onChange={(e) => setAgentId(e.target.value)} placeholder="default_agent" />
          )}
        </Field>
        <Field label="机器人 ID" required>
          <Input size="sm" value={botId} onChange={(e) => setBotId(e.target.value)} placeholder="App ID / Bot ID" />
        </Field>
        <Field label="机器人名称">
          <Input size="sm" value={botLabel} onChange={(e) => setBotLabel(e.target.value)} placeholder="例如：研发通知机器人" />
        </Field>
      </div>

      <SettingsGroup>
        <PrefRow label="陌生群策略" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={groupJoinPolicy} onChange={(v) => setGroupJoinPolicy(v as WorldGroupJoinPolicy)} options={JOIN_POLICY_OPTIONS} />
        </PrefRow>
        <ToggleRow label="新群自动开对话" checked={autoSession} onChange={setAutoSession} />
        {autoSession && (
          <PrefRow label="会话隔离" wrapControl>
            <ChoiceGroup shape="chip" size="sm" value={granularity} onChange={(v) => setGranularity(v as WorldSessionGranularity)} options={GRANULARITY_OPTIONS} />
          </PrefRow>
        )}
      </SettingsGroup>

      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel}>取消</Button>
        <Button variant="primary" size="sm" disabled={busy || botId.trim() === "" || agentId.trim() === ""} onClick={() => void handleSave()}>
          保存规则
        </Button>
      </div>
    </div>
  );
}

function AccountRuleEditor({
  account: acc,
  granularity,
  groupJoinPolicy,
  progressMode,
  offlineMode,
  busy,
  savingProgress,
  onPatch,
  onChangeProgress,
}: {
  account: WorldAccountRecord;
  granularity: WorldSessionGranularity;
  groupJoinPolicy: WorldGroupJoinPolicy;
  progressMode: WorldTurnProgressMode;
  offlineMode: WorldOfflineCatchUpMode;
  busy: boolean;
  savingProgress: boolean;
  onPatch: (patch: AccountRulePatch) => void;
  onChangeProgress: (next: WorldTurnProgressMode) => void;
}) {
  return (
    <div className="px-3 pb-3 pt-2">
      <SettingsGroup>
        <ToggleRow
          label="新群自动开会话"
          info="开启后，机器人加入新群或收到新空间消息时自动创建会话。"
          checked={acc.autoSession}
          disabled={busy}
          onChange={(autoSession) => onPatch({ autoSession })}
        />
        <PrefRow label="陌生群策略" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={groupJoinPolicy} disabled={busy} onChange={(v) => onPatch({ groupJoinPolicy: v as WorldGroupJoinPolicy })} options={JOIN_POLICY_OPTIONS} />
        </PrefRow>
        <PrefRow label="会话隔离" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={granularity} disabled={busy} onChange={(v) => onPatch({ sessionGranularity: v as WorldSessionGranularity })} options={GRANULARITY_OPTIONS} />
        </PrefRow>
        <PrefRow label="默认触发" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={acc.defaultOn} disabled={busy} onChange={(v) => onPatch({ defaultOn: v as WorldOnMode })} options={ON_OPTIONS} />
        </PrefRow>
        <PrefRow label="默认发回" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={acc.defaultBack} disabled={busy} onChange={(v) => onPatch({ defaultBack: v as WorldBackMode })} options={BACK_OPTIONS} />
        </PrefRow>
        <PrefRow label="进度反馈" info="飞书、Telegram、Discord 支持实时进度卡（含一键停止按钮）或表情回应。" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={progressMode} disabled={busy || savingProgress} onChange={(v) => onChangeProgress(v as WorldTurnProgressMode)} options={PROGRESS_OPTIONS} />
        </PrefRow>
        <PrefRow label="离线重连" wrapControl>
          <ChoiceGroup shape="chip" size="sm" value={offlineMode} disabled={busy} onChange={(v) => onPatch({ offlineCatchUp: v as WorldOfflineCatchUpMode })} options={OFFLINE_OPTIONS} />
        </PrefRow>
      </SettingsGroup>
    </div>
  );
}

/** Inline editable row for one bot account's default rules. */
export function AccountRuleCard({
  account: acc,
  busy,
  onPatch,
  onDelete,
}: {
  account: WorldAccountRecord;
  busy: boolean;
  onPatch: (patch: AccountRulePatch) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [progressOverride, setProgressOverride] = useState<WorldTurnProgressMode | null>(null);
  const [savingProgress, setSavingProgress] = useState(false);

  const granularity = resolveAccountGranularity(acc);
  const groupJoinPolicy = resolveAccountGroupJoinPolicy(acc);
  const progressMode = progressOverride ?? resolveAccountProgressMode(acc);
  const offlineMode = acc.offlineCatchUp ?? "skip_to_now";

  const summary = [
    BINDING_PLATFORM_LABELS[acc.platform],
    acc.agentId,
    granularity === "per_account" ? "整号单会话" : "按群独立",
    `触发 ${ON_MODE_LABELS[acc.defaultOn]}`,
    `发回 ${BACK_LABELS[acc.defaultBack]}`,
    `进度 ${PROGRESS_MODE_LABELS[progressMode]}`,
    `离线 ${OFFLINE_MODE_LABELS[offlineMode]}`,
  ].join(" · ");

  const handleProgressChange = async (next: WorldTurnProgressMode) => {
    setProgressOverride(next);
    setSavingProgress(true);
    try {
      await updateWorldAccountSecurity(acc.name, { turnProgressMode: next });
      toastSuccess(`已更新「${acc.botLabel}」进度反馈为 ${PROGRESS_MODE_LABELS[next]}`);
    } catch (err) {
      setProgressOverride(null);
      toastError(friendlyWorldError(err, "更新进度反馈失败，请稍后重试。"));
    } finally {
      setSavingProgress(false);
    }
  };

  return (
    <div>
      <ListRow
        leading={<Dot tone={acc.enabled ? "success" : "neutral"} />}
        title={acc.botLabel}
        description={summary}
        trailing={
          <div className="flex items-center gap-2 text-xs">
            <TextAction onClick={() => setEditing((v) => !v)}>{editing ? "收起" : "编辑"}</TextAction>
            <TextAction tone="danger" disabled={busy} onClick={onDelete}>删除</TextAction>
          </div>
        }
      />
      {editing && (
        <AccountRuleEditor
          account={acc}
          granularity={granularity}
          groupJoinPolicy={groupJoinPolicy}
          progressMode={progressMode}
          offlineMode={offlineMode}
          busy={busy}
          savingProgress={savingProgress}
          onPatch={onPatch}
          onChangeProgress={(next) => void handleProgressChange(next)}
        />
      )}
    </div>
  );
}

/** Section managing per-bot default rules (granularity, on/back, progress mode, offline catch-up). */
export function AccountRulesSection({
  accounts,
  agents,
  defaultAgentId,
  busy,
  embedded = false,
  onCreateAccount,
  onDeleteAccount,
}: AccountRulesSectionProps) {
  const [addingAccount, setAddingAccount] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<WorldAccountRecord | null>(null);

  const updateAccountPatch = (acc: WorldAccountRecord, patch: AccountRulePatch) => {
    const granularity = patch.sessionGranularity ?? resolveAccountGranularity(acc);
    const groupJoinPolicy = patch.groupJoinPolicy ?? resolveAccountGroupJoinPolicy(acc);
    const offlineCatchUp = patch.offlineCatchUp ?? acc.offlineCatchUp;
    void onCreateAccount({
      name: acc.name,
      platform: acc.platform,
      botId: acc.botId,
      botLabel: acc.botLabel,
      agentId: acc.agentId,
      autoSession: patch.autoSession ?? acc.autoSession,
      sessionGranularity: granularity,
      groupJoinPolicy,
      ...(offlineCatchUp ? { offlineCatchUp } : {}),
      defaultOn: patch.defaultOn ?? acc.defaultOn,
      defaultBack: patch.defaultBack ?? acc.defaultBack,
      retainHistory: acc.retainHistory,
      enabled: acc.enabled,
      config: { ...acc.config, sessionGranularity: granularity, groupJoinPolicy },
    });
  };

  const infoText = "每个机器人账号的默认会话隔离、触发、发回、进度反馈与离线重连策略；可被上方空间规则覆盖。";
  const addButton = (
    <Button variant="secondary" size="sm" onClick={() => setAddingAccount((v) => !v)}>
      {addingAccount ? "收起" : "+ 添加默认规则"}
    </Button>
  );

  const body = (
    <>
      {embedded && (
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <InfoPopover label="机器人默认规则说明">{infoText}</InfoPopover>
          {addButton}
        </div>
      )}
      {addingAccount && (
        <NewAccountRuleForm
          agents={agents}
          defaultAgentId={defaultAgentId}
          busy={busy}
          onSubmit={onCreateAccount}
          onCancel={() => setAddingAccount(false)}
        />
      )}
      {accounts.length === 0 ? (
        <EmptyState title="暂无机器人默认规则" description="添加机器人后会自动生成默认规则。" />
      ) : (
        <div className="divide-y divide-line-muted">
          {accounts.map((acc) => (
            <AccountRuleCard
              key={acc.name}
              account={acc}
              busy={busy}
              onPatch={(patch) => updateAccountPatch(acc, patch)}
              onDelete={() => setPendingDelete(acc)}
            />
          ))}
        </div>
      )}
      <ConfirmModal
        open={pendingDelete !== null}
        title="确认删除机器人规则"
        tone="danger"
        confirmLabel="删除"
        cancelLabel="取消"
        busy={busy}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          const target = pendingDelete.name;
          setPendingDelete(null);
          void onDeleteAccount(target);
        }}
      >
        <p className="text-sm text-fg">确定删除机器人默认规则「{pendingDelete?.botLabel}」？</p>
      </ConfirmModal>
    </>
  );

  if (embedded) return body;
  return (
    <RuledSection title="机器人默认规则" count={accounts.length} info={infoText} actions={addButton}>
      {body}
    </RuledSection>
  );
}
