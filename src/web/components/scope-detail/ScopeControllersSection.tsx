/**
 * Trusted Controllers & Group Member Sandbox Section ("可信主人与群友权限"):
 * Built with Penguin native RuledSection + SettingsGroup + PrefRow + ChoiceGroup + ListRow.
 * Zero card-in-card boxes, zero helper prose paragraphs.
 */
import { useState } from "react";
import {
  Button,
  ChoiceGroup,
  Dot,
  Input,
  ListRow,
  Notice,
  PrefRow,
  RuledSection,
  SettingsGroup,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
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

const MEMBER_TOOL_POLICY_OPTIONS = [
  { value: "chat_only", label: "纯聊天" },
  { value: "workspace_readonly", label: "只读资料" },
  { value: "inherit", label: "跟随电脑端" },
] as const;

function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function ControllersMemberLists({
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
      <div>
        <div className="mb-1 text-xs font-medium text-fg-subtle">已授权可信主人</div>
        {controllers.length === 0 ? (
          <div className="py-2 text-xs text-fg-muted">暂未设置（仅电脑端可操作）</div>
        ) : (
          <div className="-mx-3 divide-y divide-line-muted">
            {controllers.map((ctrl) => (
              <ListRow
                key={ctrl.senderId}
                leading={<Dot tone="success" />}
                title={ctrl.label || shortId(ctrl.senderId)}
                description={[
                  shortId(ctrl.senderId),
                  ctrl.sourceChatLabel ? `来自 ${ctrl.sourceChatLabel}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                trailing={
                  <TextAction
                    tone="danger"
                    disabled={!accountName || workingId === ctrl.senderId}
                    busy={workingId === ctrl.senderId}
                    onClick={() => onRevoke(ctrl)}
                  >
                    撤销
                  </TextAction>
                }
              />
            ))}
          </div>
        )}
      </div>

      {untrustedSpeakers.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-medium text-fg-subtle">最近发言成员</div>
          <div className="-mx-3 divide-y divide-line-muted">
            {untrustedSpeakers.slice(0, 6).map((sp) => (
              <ListRow
                key={sp.senderId}
                leading={<Dot tone="neutral" />}
                title={sp.senderLabel || shortId(sp.senderId)}
                description={`${sp.chatLabel} · ${sp.messageCount} 条 · ${shortId(sp.senderId)}`}
                trailing={
                  <TextAction
                    disabled={!accountName || workingId === sp.senderId}
                    busy={workingId === sp.senderId}
                    onClick={() => onGrantSpeaker(sp)}
                  >
                    授权
                  </TextAction>
                }
              />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function ManualControllerAddRow({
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
  onChangeId: (v: string) => void;
  onChangeLabel: (v: string) => void;
  onGrant: () => void;
}) {
  return (
    <details className="text-xs text-fg-muted">
      <summary className="cursor-pointer select-none py-1 text-fg-subtle hover:text-fg">
        手动输入用户 ID 添加
      </summary>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <div className="min-w-[10rem] flex-1">
          <Input
            size="sm"
            value={manualId}
            onChange={(e) => onChangeId(e.target.value)}
            placeholder="用户 ID"
          />
        </div>
        <div className="min-w-[10rem] flex-1">
          <Input
            size="sm"
            value={manualLabel}
            onChange={(e) => onChangeLabel(e.target.value)}
            placeholder="备注名（可选）"
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={!accountName || !manualId.trim() || workingId !== null}
          onClick={onGrant}
        >
          添加
        </Button>
      </div>
    </details>
  );
}

export interface ScopeControllersSectionProps {
  bot: WorldBotInfo;
  accountName?: string;
  accounts?: readonly WorldAccountRecord[];
  onRefresh: () => Promise<void>;
}

function useControllerActions(
  accountName: string | undefined,
  memberToolPolicy: WorldMemberToolPolicy,
  onRefresh: () => Promise<void>,
) {
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [manualId, setManualId] = useState("");
  const [manualLabel, setManualLabel] = useState("");

  const handlePolicyChange = async (nextPolicy: WorldMemberToolPolicy) => {
    if (!accountName) {
      toastError("请先保存该机器人账号，再调整群友权限。");
      return;
    }
    if (nextPolicy === memberToolPolicy) return;
    setSavingPolicy(true);
    try {
      await updateWorldAccountSecurity(accountName, { memberToolPolicy: nextPolicy });
      const chosen = MEMBER_TOOL_POLICY_OPTIONS.find((o) => o.value === nextPolicy);
      toastSuccess(`已切换普通群友权限：${chosen?.label ?? nextPolicy}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新普通群友权限失败，请稍后重试。"));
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
      toastError("请先保存该机器人账号，再设置可信主人。");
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
      toastSuccess(`已授权「${input.label?.trim() || shortId(trimmed)}」`);
      setManualId("");
      setManualLabel("");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "授权失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  const handleRevoke = async (ctrl: WorldTrustedControllerRecord) => {
    if (!accountName) return;
    setWorkingId(ctrl.senderId);
    try {
      await revokeWorldAccountController(accountName, ctrl.senderId);
      toastSuccess(`已撤销「${ctrl.label || shortId(ctrl.senderId)}」`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "撤销权限失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  return {
    workingId,
    savingPolicy,
    manualId,
    setManualId,
    manualLabel,
    setManualLabel,
    handlePolicyChange,
    handleGrant,
    handleRevoke,
  };
}

export function ScopeControllersSection({
  bot,
  accountName: explicitAccountName,
  accounts,
  onRefresh,
}: ScopeControllersSectionProps) {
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
  const act = useControllerActions(accountName, memberToolPolicy, onRefresh);

  return (
    <RuledSection
      title="可信主人与群友权限"
      count={controllers.length}
      level={3}
      info="默认仅电脑端可改规则或审批敏感操作。将自己的账号授权为可信主人后，可在聊天中发 /new、/confirm 等指令。"
    >
      <div className="space-y-4">
        <SettingsGroup>
          <PrefRow
            label="普通群友权限"
            info="纯聊天：禁止读文件或执行命令；只读资料：仅允许只读查询项目文件；跟随电脑端：共享本机工具权限（仅限内部可信群）。"
            wrapControl
          >
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="普通群友权限"
              value={memberToolPolicy}
              disabled={!accountName || act.savingPolicy}
              options={MEMBER_TOOL_POLICY_OPTIONS}
              onChange={(v) => void act.handlePolicyChange(v as WorldMemberToolPolicy)}
            />
          </PrefRow>
        </SettingsGroup>

        {memberToolPolicy === "inherit" && (
          <Notice tone="attention">
            普通群友当前与电脑端共享工具权限；公开群建议切回「纯聊天」。
          </Notice>
        )}

        <ControllersMemberLists
          controllers={controllers}
          untrustedSpeakers={untrustedSpeakers}
          accountName={accountName}
          workingId={act.workingId}
          onRevoke={(ctrl) => void act.handleRevoke(ctrl)}
          onGrantSpeaker={(sp) =>
            void act.handleGrant({
              senderId: sp.senderId,
              ...(sp.senderLabel ? { label: sp.senderLabel } : {}),
              sourceScopeKey: sp.scopeKey,
              sourceChatLabel: sp.chatLabel,
            })
          }
        />

        <ManualControllerAddRow
          accountName={accountName}
          workingId={act.workingId}
          manualId={act.manualId}
          manualLabel={act.manualLabel}
          onChangeId={act.setManualId}
          onChangeLabel={act.setManualLabel}
          onGrant={() =>
            void act.handleGrant({
              senderId: act.manualId,
              ...(act.manualLabel.trim() ? { label: act.manualLabel.trim() } : {}),
            })
          }
        />
      </div>
    </RuledSection>
  );
}

/** Legacy alias preserved for backward-compatible imports. */
export const WorldTrustedControllersCard = ScopeControllersSection;
