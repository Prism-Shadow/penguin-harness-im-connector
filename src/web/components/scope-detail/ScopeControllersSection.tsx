/**
 * Trusted Controllers & Group Member Sandbox Section ("谁可以指挥机器人（可信主人）"):
 * - 3-tier member tool sandbox policy selector (chat_only / workspace_readonly / inherit)
 * - Authorized trusted controllers list with one-click revoke
 * - Auto-observed recent human speakers with one-click grant
 * - Collapsible manual sender ID input
 */
import { useState } from "react";
import { Badge, Button, Input, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldAccountRecord,
  WorldBotInfo,
  WorldMemberToolPolicy,
  WorldRecentSpeakerRecord,
  WorldTrustedControllerRecord,
} from "../../../shared/vocabulary.js";
import {
  grantWorldAccountController,
  revokeWorldAccountController,
  updateWorldAccountSecurity,
} from "../../api";
import { friendlyWorldError } from "../../api-meta";

const MEMBER_TOOL_POLICY_OPTIONS: ReadonlyArray<{
  value: WorldMemberToolPolicy;
  label: string;
  desc: string;
}> = [
  {
    value: "chat_only",
    label: "🛡️ 纯聊天最安全（推荐）",
    desc: "普通群友只能正常聊天问答，绝不能指挥 AI 看你电脑文件或跑命令。",
  },
  {
    value: "workspace_readonly",
    label: "📖 仅允许只读查资料",
    desc: "允许普通群友让 AI 只读查看项目资料，依然严禁改文件、删东西或跑终端命令。",
  },
  {
    value: "inherit",
    label: "⚙️ 跟随电脑端设置",
    desc: "仅建议用于完全信任的内部小群：普通群友将与电脑端共享本机工具权限。",
  },
];

/** Truncates long platform user IDs while preserving prefix/suffix readability. */
function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

/** 3-tier selector for ordinary group member tool sandbox policy. */
function MemberToolPolicyCard({
  memberToolPolicy,
  accountName,
  savingPolicy,
  onSelectPolicy,
}: {
  memberToolPolicy: WorldMemberToolPolicy;
  accountName?: string;
  savingPolicy: boolean;
  onSelectPolicy: (next: WorldMemberToolPolicy) => void;
}) {
  const activePolicyMeta =
    MEMBER_TOOL_POLICY_OPTIONS.find((o) => o.value === memberToolPolicy) ??
    MEMBER_TOOL_POLICY_OPTIONS[0]!;
  const badgeTone =
    memberToolPolicy === "chat_only"
      ? "success"
      : memberToolPolicy === "workspace_readonly"
        ? "info"
        : "attention";
  const badgeText =
    memberToolPolicy === "chat_only"
      ? "最安全"
      : memberToolPolicy === "workspace_readonly"
        ? "只读受控"
        : "高权限注意";

  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/70 p-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-[11px] font-medium text-fg">普通群友能用哪些电脑能力</span>
        <Badge tone={badgeTone} size="sm">
          {badgeText}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {MEMBER_TOOL_POLICY_OPTIONS.map((opt) => (
          <Button
            key={opt.value}
            variant={opt.value === memberToolPolicy ? "primary" : "secondary"}
            size="sm"
            disabled={!accountName || savingPolicy}
            onClick={() => onSelectPolicy(opt.value)}
          >
            {opt.label}
          </Button>
        ))}
      </div>
      <div className="text-[11px] leading-relaxed text-fg-muted">{activePolicyMeta.desc}</div>
      {memberToolPolicy === "inherit" && (
        <Notice tone="attention">
          注意：当前已允许普通群友跟随电脑端权限。如该机器人位于公开群或多人测试群，建议立即切回「🛡️
          纯聊天最安全（推荐）」，防止陌生人诱导 AI 访问本机文件或运行命令。
        </Notice>
      )}
    </div>
  );
}

/** Lists currently authorized trusted controllers and recently seen untrusted speakers. */
function ControllersAndSpeakersLists({
  controllers,
  untrustedSpeakers,
  accountName,
  workingId,
  onRevoke,
  onGrantSpeaker,
}: {
  controllers: readonly WorldTrustedControllerRecord[];
  untrustedSpeakers: readonly WorldRecentSpeakerRecord[];
  accountName?: string;
  workingId: string | null;
  onRevoke: (ctrl: WorldTrustedControllerRecord) => void;
  onGrantSpeaker: (sp: WorldRecentSpeakerRecord) => void;
}) {
  return (
    <>
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-fg-subtle">已授权的可信主人</div>
        {controllers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line/70 bg-surface/60 px-2.5 py-1.5 text-[11px] text-fg-muted">
            暂未设置手机端可信主人（当前仅限你在电脑端操作，最安全）。
          </div>
        ) : (
          <div className="space-y-1.5">
            {controllers.map((ctrl) => (
              <div
                key={ctrl.senderId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-fg">
                      {ctrl.label || shortId(ctrl.senderId)}
                    </span>
                    <Badge tone="success" size="sm">
                      可信主人
                    </Badge>
                    {ctrl.sourceChatLabel && (
                      <span className="text-[11px] text-fg-muted">
                        来自「{ctrl.sourceChatLabel}」
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[10px] text-fg-muted">
                    ID: {shortId(ctrl.senderId)}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!accountName || workingId === ctrl.senderId}
                  onClick={() => onRevoke(ctrl)}
                >
                  {workingId === ctrl.senderId ? "撤销中…" : "撤销权限"}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {untrustedSpeakers.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-fg-subtle">
            最近发过言的成员（点一下即可授权）
          </div>
          <div className="space-y-1.5">
            {untrustedSpeakers.slice(0, 6).map((sp) => (
              <div
                key={sp.senderId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-fg">
                      {sp.senderLabel || shortId(sp.senderId)}
                    </span>
                    <span className="text-[11px] text-fg-muted">
                      最近在「{sp.chatLabel}」发言 · {sp.messageCount} 条
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-fg-muted">
                    ID: {shortId(sp.senderId)}
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!accountName || workingId === sp.senderId}
                  onClick={() => onGrantSpeaker(sp)}
                >
                  {workingId === sp.senderId ? "授权中…" : "设为可信主人"}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** Collapsible manual sender ID input form for granting trusted controller permissions. */
function ManualControllerGrantForm({
  accountName,
  workingId,
  manualId,
  manualLabel,
  onChangeId,
  onChangeLabel,
  onGrant,
}: {
  accountName?: string;
  workingId: string | null;
  manualId: string;
  manualLabel: string;
  onChangeId: (next: string) => void;
  onChangeLabel: (next: string) => void;
  onGrant: () => void;
}) {
  return (
    <details className="rounded-lg border border-line/60 bg-surface/50 px-2.5 py-1.5 text-[11px] text-fg-muted">
      <summary className="cursor-pointer select-none font-medium text-fg-subtle">
        手动输入用户 ID 添加可信主人
      </summary>
      <div className="mt-2 space-y-2">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Input
            value={manualId}
            onChange={(e) => onChangeId(e.target.value)}
            placeholder="粘贴用户 ID（如 QQ OpenID / 飞书 open_id）"
          />
          <Input
            value={manualLabel}
            onChange={(e) => onChangeLabel(e.target.value)}
            placeholder="备注名（可选，例如：我自己）"
          />
        </div>
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="sm"
            disabled={!accountName || !manualId.trim() || workingId !== null}
            onClick={onGrant}
          >
            添加为可信主人
          </Button>
        </div>
      </div>
    </details>
  );
}

/** Props for `ScopeControllersSection`. */
export interface ScopeControllersSectionProps {
  bot: WorldBotInfo;
  accountName?: string;
  accounts?: readonly WorldAccountRecord[];
  onRefresh: () => Promise<void>;
}

/** Manages per-bot member sandbox policy and trusted controller authorization grants/revocations. */
export function ScopeControllersSection({
  bot,
  accountName: explicitAccountName,
  accounts,
  onRefresh,
}: ScopeControllersSectionProps) {
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [manualId, setManualId] = useState("");
  const [manualLabel, setManualLabel] = useState("");

  const accountName =
    explicitAccountName ??
    bot.accountName ??
    accounts?.find((a) => a.platform === bot.platform && a.botId === bot.botId)?.name;

  const controllers: WorldTrustedControllerRecord[] = bot.controllers ?? [];
  const recentSpeakers: WorldRecentSpeakerRecord[] = bot.recentSpeakers ?? [];
  const memberToolPolicy: WorldMemberToolPolicy = bot.memberToolPolicy ?? "chat_only";
  const untrustedSpeakers = recentSpeakers.filter(
    (sp) => !sp.isTrusted && !controllers.some((c) => c.senderId === sp.senderId),
  );

  const handlePolicyChange = async (nextPolicy: WorldMemberToolPolicy) => {
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再调整群友安全档位。");
      return;
    }
    if (nextPolicy === memberToolPolicy) return;
    setSavingPolicy(true);
    try {
      await updateWorldAccountSecurity(accountName, { memberToolPolicy: nextPolicy });
      const chosen = MEMBER_TOOL_POLICY_OPTIONS.find((o) => o.value === nextPolicy);
      toastSuccess(`已切换群友安全档位：${chosen?.label ?? nextPolicy}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新普通群友安全档位失败，请稍后重试。"));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleGrant = async (input: {
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
  }) => {
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再设置可信主人。");
      return;
    }
    const trimmed = input.senderId.trim();
    if (!trimmed) {
      toastError("请输入有效的用户 ID。");
      return;
    }
    setWorkingId(trimmed);
    try {
      await grantWorldAccountController(accountName, {
        senderId: trimmed,
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
        ...(input.sourceScopeKey ? { sourceScopeKey: input.sourceScopeKey } : {}),
        ...(input.sourceChatLabel ? { sourceChatLabel: input.sourceChatLabel } : {}),
      });
      toastSuccess(`已将「${input.label?.trim() || shortId(trimmed)}」设为可信主人`);
      setManualId("");
      setManualLabel("");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新可信主人权限失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  const handleRevoke = async (ctrl: WorldTrustedControllerRecord) => {
    if (!accountName) return;
    setWorkingId(ctrl.senderId);
    try {
      await revokeWorldAccountController(accountName, ctrl.senderId);
      toastSuccess(`已撤销「${ctrl.label || shortId(ctrl.senderId)}」的可信主人权限`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新可信主人权限失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-fg">谁可以指挥机器人（可信主人）</span>
        <Badge tone={controllers.length > 0 ? "success" : "neutral"} size="sm">
          {controllers.length > 0 ? `${controllers.length} 位可信主人` : "仅电脑端可改"}
        </Badge>
      </div>

      <p className="text-[11px] leading-relaxed text-fg-muted">
        默认只有你在电脑前能改规则和批敏感操作；把自己的 {bot.platformLabel} 账号设为「可信主人」后，你在群里
        @ 它发 <code className="rounded bg-surface px-1">/new</code> 才会直接生效，也可私聊发{" "}
        <code className="rounded bg-surface px-1">/confirm</code> 确认审批，其他群友怎么 @ 都改不动设置。
      </p>

      <MemberToolPolicyCard
        memberToolPolicy={memberToolPolicy}
        accountName={accountName}
        savingPolicy={savingPolicy}
        onSelectPolicy={(next) => void handlePolicyChange(next)}
      />

      <ControllersAndSpeakersLists
        controllers={controllers}
        untrustedSpeakers={untrustedSpeakers}
        accountName={accountName}
        workingId={workingId}
        onRevoke={(ctrl) => void handleRevoke(ctrl)}
        onGrantSpeaker={(sp) =>
          void handleGrant({
            senderId: sp.senderId,
            ...(sp.senderLabel ? { label: sp.senderLabel } : {}),
            sourceScopeKey: sp.scopeKey,
            sourceChatLabel: sp.chatLabel,
          })
        }
      />

      <ManualControllerGrantForm
        accountName={accountName}
        workingId={workingId}
        manualId={manualId}
        manualLabel={manualLabel}
        onChangeId={setManualId}
        onChangeLabel={setManualLabel}
        onGrant={() =>
          void handleGrant({
            senderId: manualId,
            ...(manualLabel.trim() ? { label: manualLabel.trim() } : {}),
          })
        }
      />
    </div>
  );
}

/** Legacy alias preserved for backward-compatible imports. */
export const WorldTrustedControllersCard = ScopeControllersSection;
