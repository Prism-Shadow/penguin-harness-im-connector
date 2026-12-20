/**
 * Whole-Account Auto-Session Rules Section & Card rendered inside `WorldBindingsView`.
 * Allows configuring per-account defaults (auto-session, group join policy, session granularity).
 */
import { useState } from "react";
import { Badge, Button, FieldLabel, Input, Segmented, Switch } from "@prismshadow/penguin-ui";
import type {
  WorldAccountRecord,
  WorldGroupJoinPolicy,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../../shared/vocabulary.js";
import type { CreateWorldAccountPayload } from "../../api";
import { BINDING_PLATFORM_LABELS } from "./BindingRowCard";

/** Props for `AccountRulesSection`. */
export interface AccountRulesSectionProps {
  accounts: readonly WorldAccountRecord[];
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
}

/** Patchable whole-account rule fields updated from `AccountRuleItemCard`. */
interface AccountRulePatch {
  autoSession?: boolean;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
}

/** Resolves the effective session granularity for an account record. */
function resolveAccountGranularity(acc: WorldAccountRecord): WorldSessionGranularity {
  return (
    acc.sessionGranularity ??
    (acc.config?.sessionGranularity === "per_account" ? "per_account" : "per_channel")
  );
}

/** Resolves the effective group join policy for an account record. */
function resolveAccountGroupJoinPolicy(acc: WorldAccountRecord): WorldGroupJoinPolicy {
  return (
    acc.groupJoinPolicy ??
    (acc.config?.groupJoinPolicy === "auto_session" ? "auto_session" : "discover_only")
  );
}

/** Policy and granularity toggles for a newly created whole-account rule. */
function NewAccountPolicyFields({
  groupJoinPolicy,
  autoSession,
  granularity,
  onChangeGroupJoinPolicy,
  onChangeAutoSession,
  onChangeGranularity,
}: {
  groupJoinPolicy: WorldGroupJoinPolicy;
  autoSession: boolean;
  granularity: WorldSessionGranularity;
  onChangeGroupJoinPolicy: (next: WorldGroupJoinPolicy) => void;
  onChangeAutoSession: (next: boolean) => void;
  onChangeGranularity: (next: WorldSessionGranularity) => void;
}) {
  return (
    <>
      <div className="space-y-1">
        <FieldLabel>新拉进陌生群时的行为</FieldLabel>
        <Segmented<WorldGroupJoinPolicy>
          cols={2}
          value={groupJoinPolicy}
          onChange={onChangeGroupJoinPolicy}
          options={[
            { value: "discover_only", label: "先静默发现再通知我（防社死推荐）" },
            { value: "auto_session", label: "自动建对话并按规则回复" },
          ]}
        />
      </div>

      <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2">
        <span className="text-xs text-fg">新群发来消息时自动新建对话</span>
        <Switch checked={autoSession} onChange={onChangeAutoSession} />
      </div>

      {autoSession && (
        <div className="space-y-1">
          <FieldLabel>对话隔离粒度</FieldLabel>
          <Segmented<WorldSessionGranularity>
            cols={2}
            value={granularity}
            onChange={onChangeGranularity}
            options={[
              { value: "per_channel", label: "🔒 按群独立会话" },
              { value: "per_account", label: "🧭 整号单会话 · 原路回发" },
            ]}
          />
        </div>
      )}
    </>
  );
}

/** Collapsible form for creating a new whole-account auto-session rule. */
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
  const [accPlatform, setAccPlatform] = useState<WorldPlatform>("feishu");
  const [accBotId, setAccBotId] = useState("");
  const [accBotLabel, setAccBotLabel] = useState("");
  const [accAgentId, setAccAgentId] = useState(
    defaultAgentId || agents[0]?.agentId || "default_agent",
  );
  const [accAutoSession, setAccAutoSession] = useState(true);
  const [accGroupJoinPolicy, setAccGroupJoinPolicy] =
    useState<WorldGroupJoinPolicy>("discover_only");
  const [accGranularity, setAccGranularity] = useState<WorldSessionGranularity>("per_channel");

  const handleSave = async () => {
    const botId = accBotId.trim();
    const agentId = accAgentId.trim();
    if (!botId || !agentId) return;
    await onSubmit({
      platform: accPlatform,
      botId,
      botLabel: accBotLabel.trim() || `${BINDING_PLATFORM_LABELS[accPlatform]} 机器人 (${botId})`,
      agentId,
      autoSession: accAutoSession,
      sessionGranularity: accGranularity,
      groupJoinPolicy: accGroupJoinPolicy,
      defaultOn: "mention",
      defaultBack: accPlatform === "qq" ? "reply" : "send",
      retainHistory: false,
      enabled: true,
      config: { sessionGranularity: accGranularity, groupJoinPolicy: accGroupJoinPolicy },
    });
    setAccBotId("");
    setAccBotLabel("");
    onCancel();
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <FieldLabel>聊天软件</FieldLabel>
          <select
            value={accPlatform}
            onChange={(e) => setAccPlatform(e.target.value as WorldPlatform)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
          >
            <option value="qq">QQ</option>
            <option value="feishu">飞书</option>
            <option value="telegram">Telegram</option>
            <option value="discord">Discord</option>
            <option value="wechat">微信</option>
            <option value="github">GitHub（代码仓）</option>
          </select>
        </div>
        <div className="space-y-1">
          <FieldLabel required>负责的 AI 助手（Agent）</FieldLabel>
          {agents.length > 0 ? (
            <select
              value={accAgentId}
              onChange={(e) => setAccAgentId(e.target.value)}
              className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
            >
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                </option>
              ))}
            </select>
          ) : (
            <Input
              value={accAgentId}
              onChange={(e) => setAccAgentId(e.target.value)}
              placeholder="default_agent"
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <FieldLabel required>机器人 ID</FieldLabel>
          <Input
            value={accBotId}
            onChange={(e) => setAccBotId(e.target.value)}
            placeholder="App ID / Bot ID"
          />
        </div>
        <div className="space-y-1">
          <FieldLabel>机器人名称</FieldLabel>
          <Input
            value={accBotLabel}
            onChange={(e) => setAccBotLabel(e.target.value)}
            placeholder="例如：客服总管机器人"
          />
        </div>
      </div>

      <NewAccountPolicyFields
        groupJoinPolicy={accGroupJoinPolicy}
        autoSession={accAutoSession}
        granularity={accGranularity}
        onChangeGroupJoinPolicy={setAccGroupJoinPolicy}
        onChangeAutoSession={setAccAutoSession}
        onChangeGranularity={setAccGranularity}
      />

      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel}>
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy || accBotId.trim() === "" || accAgentId.trim() === ""}
          onClick={() => void handleSave()}
        >
          保存整号规则
        </Button>
      </div>
    </div>
  );
}

/** Card displaying one whole-account bot rule with live toggles for join policy and granularity. */
function AccountRuleItemCard({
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
  const granularity = resolveAccountGranularity(acc);
  const groupJoinPolicy = resolveAccountGroupJoinPolicy(acc);
  const statusCopy = !acc.autoSession
    ? "安全白名单模式：新群会先出现在列表里，等你手动绑定才会回复。"
    : granularity === "per_account"
      ? "已开启整号单会话：这个机器人收到的消息汇总到同一个 AI 对话，回复时原路发回原群或话题。"
      : "已开启新群自动开对话：拉进新群后会自动分配专属独立对话，互不串话。";

  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={acc.platform === "github" ? "neutral" : "info"} size="sm">
              {BINDING_PLATFORM_LABELS[acc.platform]}
            </Badge>
            <span className="truncate text-xs font-medium text-fg">{acc.botLabel}</span>
            <Badge tone="neutral" size="sm">
              AI 助手：{acc.agentId}
            </Badge>
            <Badge tone={granularity === "per_account" ? "info" : "neutral"} size="sm">
              {granularity === "per_account" ? "🧭 整号单会话 · 原路回发" : "🔒 按群独立会话"}
            </Badge>
          </div>
          <div className="text-[11px] text-fg-muted">{statusCopy}</div>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={acc.autoSession}
            disabled={busy}
            onChange={(autoSession) => onPatch({ autoSession })}
          />
          <Button variant="secondary" size="sm" disabled={busy} onClick={onDelete}>
            移除
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2">
        <span className="text-[11px] font-medium text-fg-subtle">新拉进陌生群时的行为</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={groupJoinPolicy === "discover_only" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onPatch({ groupJoinPolicy: "discover_only" })}
          >
            先静默发现再通知我（防社死推荐）
          </Button>
          <Button
            variant={groupJoinPolicy === "auto_session" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onPatch({ groupJoinPolicy: "auto_session" })}
          >
            自动建对话并按规则回复
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2">
        <span className="text-[11px] font-medium text-fg-subtle">对话隔离粒度</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={granularity === "per_channel" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onPatch({ sessionGranularity: "per_channel" })}
          >
            🔒 按群独立会话
          </Button>
          <Button
            variant={granularity === "per_account" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onPatch({ sessionGranularity: "per_account" })}
          >
            🧭 整号单会话 · 原路回发
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Section managing whole-account bot auto-session, join policy, and isolation rules. */
export function AccountRulesSection({
  accounts,
  agents,
  defaultAgentId,
  busy,
  onCreateAccount,
  onDeleteAccount,
}: AccountRulesSectionProps) {
  const [addingAccount, setAddingAccount] = useState(false);

  const updateAccountPatch = (acc: WorldAccountRecord, patch: AccountRulePatch) => {
    const granularity = patch.sessionGranularity ?? resolveAccountGranularity(acc);
    const groupJoinPolicy = patch.groupJoinPolicy ?? resolveAccountGroupJoinPolicy(acc);
    void onCreateAccount({
      name: acc.name,
      platform: acc.platform,
      botId: acc.botId,
      botLabel: acc.botLabel,
      agentId: acc.agentId,
      autoSession: patch.autoSession ?? acc.autoSession,
      sessionGranularity: granularity,
      groupJoinPolicy,
      defaultOn: acc.defaultOn,
      defaultBack: acc.defaultBack,
      retainHistory: acc.retainHistory,
      enabled: acc.enabled,
      config: { ...acc.config, sessionGranularity: granularity, groupJoinPolicy },
    });
  };

  return (
    <div className="space-y-2.5 border-t border-line pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-fg">机器人整号规则（新群自动分配）</div>
          <div className="text-[11px] text-fg-muted">
            把整个机器人交给某位 AI 助手：开启自动开对话后，机器人每加一个新群就会自动分配独立对话，互不串话。
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setAddingAccount((v) => !v)}>
          {addingAccount ? "收起" : "+ 新增整号规则"}
        </Button>
      </div>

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
        <div className="rounded-xl border border-dashed border-line px-3 py-3 text-center text-xs text-fg-muted">
          还没有整号规则；在「添加机器人」里添加机器人后会自动出现在这里。
        </div>
      ) : (
        <div className="space-y-2">
          {accounts.map((acc) => (
            <AccountRuleItemCard
              key={acc.name}
              account={acc}
              busy={busy}
              onPatch={(patch) => updateAccountPatch(acc, patch)}
              onDelete={() => void onDeleteAccount(acc.name)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
