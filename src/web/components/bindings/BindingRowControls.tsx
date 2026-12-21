/**
 * Shared label maps, helpers, and box-free Penguin-UI behavior controls for binding rules.
 * Used by `WorldBindingsView`, `BindingEditorModal`, and `BindingRowCard`.
 */
import {
  Button,
  ChoiceGroup,
  Dot,
  Input,
  Notice,
  PrefRow,
  SettingsGroup,
  Switch,
  TextAction,
  ToggleRow,
} from "@prismshadow/penguin-ui";
import type {
  WorldBackMode,
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldEmitMode,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldPlatform,
  WorldScopeIsolationInfo,
  WorldTurnProgressMode,
} from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";
import { COMPATIBILITY_BADGE_META, DELIVERY_BADGE_META } from "../../api-meta";

/** High-level inbound wakeup choices mapped onto binding `on` and `observe` fields. */
export type InboundTriggerChoice = "observe" | "mention" | "all";

/** Human-readable platform display labels used across bindings views and forms. */
export const BINDING_PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const TRIGGER_LABELS: Readonly<Record<InboundTriggerChoice, string>> = {
  observe: "仅旁听",
  mention: "被 @ 回复",
  all: "每句回复",
};

export const ON_MODE_LABELS: Readonly<Record<WorldOnMode, string>> = {
  off: "不唤醒",
  mention: "被 @ 触发",
  all: "每句触发",
};

export const BACK_LABELS: Readonly<Record<WorldBackMode, string>> = {
  off: "不自动发",
  reply: "引用回复",
  send: "发新消息",
};

export const EMIT_LABELS: Readonly<Record<WorldEmitMode, string>> = {
  final: "完成后一次发",
  each: "分段发送",
};

export const OFFLINE_MODE_LABELS: Readonly<Record<WorldOfflineCatchUpMode, string>> = {
  skip_to_now: "跳过旧消息",
  digest_batch: "合批摘要",
  replay_recent: "回放最近",
};

export const PROGRESS_MODE_LABELS: Readonly<Record<WorldTurnProgressMode, string>> = {
  off: "关闭",
  reaction: "表情回应",
  live_edit: "实时进度卡",
};

/** Maps binding `on` and `observe` flags to the 3-way wakeup selector choice. */
export function triggerChoiceOf(b: WorldBindingRecord): InboundTriggerChoice {
  if (b.observe && b.on === "off") return "observe";
  if (b.on === "all") return "all";
  return "mention";
}

/** Computes whether a binding shares its host session with peer scopes or runs independently. */
export function resolveBindingIsolation(
  b: WorldBindingRecord,
  allBindings: readonly WorldBindingRecord[],
): WorldScopeIsolationInfo {
  if (b.isolation) return b.isolation;
  const peers = allBindings.filter(
    (other) => other.scopeKey !== b.scopeKey && other.sessionId === b.sessionId,
  );
  if (peers.length > 0) {
    const seen = new Set<string>();
    const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
    for (const p of peers) {
      if (seen.has(p.scopeKey)) continue;
      seen.add(p.scopeKey);
      sharedWith.push({
        scopeKey: p.scopeKey,
        chatLabel: p.chatLabel,
        ...(p.topicLabel ? { topicLabel: p.topicLabel } : {}),
        platformLabel: BINDING_PLATFORM_LABELS[p.platform] ?? p.platform,
      });
    }
    return {
      mode: "shared",
      label: `共享（${sharedWith.length} 个群）`,
      summary: "多个群共享同一会话上下文，可拆分为独立对话。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立会话",
    summary: "该空间拥有独立会话记忆。",
    sharedWith: [],
  };
}

/** Clean box-free header row for a binding rule (inline rename, state dot, enable switch, actions). */
export function BindingRowHeader({
  binding: b,
  isolation,
  latestDelivery,
  renaming,
  renameDraft,
  busy,
  onChangeRenameDraft,
  onStartRename,
  onCancelRename,
  onSaveRename,
  onPatchBinding,
  onDeleteBinding,
  onOpenSession,
}: {
  binding: WorldBindingRecord;
  isolation: WorldScopeIsolationInfo;
  latestDelivery?: WorldDeliveryRecord;
  renaming: boolean;
  renameDraft: string;
  busy: boolean;
  onChangeRenameDraft: (next: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onSaveRename: () => void;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = b.compatibility;
  const statusTone = !b.enabled
    ? "neutral"
    : compat?.status === "incompatible"
      ? "danger"
      : compat?.status === "degraded"
        ? "attention"
        : "success";

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
        <Dot tone={statusTone} />
        <span className="text-fg-muted">{BINDING_PLATFORM_LABELS[b.platform]}</span>
        {renaming ? (
          <div className="flex items-center gap-1">
            <Input
              size="sm"
              aria-label="修改显示备注名"
              value={renameDraft}
              onChange={(e) => onChangeRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onSaveRename();
                if (e.key === "Escape") onCancelRename();
              }}
              className="w-36"
            />
            <Button
              variant="primary"
              size="sm"
              disabled={busy || renameDraft.trim() === ""}
              onClick={onSaveRename}
            >
              保存
            </Button>
            <Button variant="secondary" size="sm" onClick={onCancelRename}>
              取消
            </Button>
          </div>
        ) : (
          <>
            <span className="truncate font-medium text-fg">
              {b.chatLabel}
              {b.topicLabel ? ` / ${b.topicLabel}` : ""}
            </span>
            <TextAction onClick={onStartRename}>改名</TextAction>
          </>
        )}
        <span className="text-fg-muted">{isolation.label}</span>
        {compat && compat.status !== "compatible" && (
          <span className="text-fg-muted">· {COMPATIBILITY_BADGE_META[compat.status].label}</span>
        )}
        {deliveryMeta && <span className="text-fg-muted">· {deliveryMeta.label}</span>}
      </div>

      <div className="flex items-center gap-2 text-xs">
        {onOpenSession && (
          <TextAction onClick={() => onOpenSession(b.sessionId)}>打开对话</TextAction>
        )}
        <Switch
          checked={b.enabled}
          disabled={busy}
          aria-label={`启用 ${b.chatLabel}`}
          onChange={(enabled) => void onPatchBinding(b.name, { enabled })}
        />
        <TextAction tone="danger" disabled={busy} onClick={() => void onDeleteBinding(b.name)}>
          删除
        </TextAction>
      </div>
    </div>
  );
}

/** Box-free settings rows for binding trigger, back mode, offline catch-up, emit cadence, and toggles. */
export function BindingBehaviorControls({
  binding: b,
  triggerChoice,
  busy,
  onTriggerChange,
  onPatchBinding,
}: {
  binding: WorldBindingRecord;
  triggerChoice: InboundTriggerChoice;
  busy: boolean;
  onTriggerChange: (choice: InboundTriggerChoice) => void;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
}) {
  const offlineValue = b.offlineCatchUp ?? "inherit";

  return (
    <div className="space-y-4">
      <SettingsGroup>
        <PrefRow
          label="触发方式"
          info="仅旁听不自动回复；被 @ 回复仅响应点名；每句回复响应全部消息。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="触发方式"
            value={triggerChoice}
            disabled={busy}
            onChange={(v) => onTriggerChange(v as InboundTriggerChoice)}
            options={[
              { value: "observe", label: "仅旁听" },
              { value: "mention", label: "被 @ 回复" },
              { value: "all", label: "每句回复" },
            ]}
          />
        </PrefRow>

        <PrefRow
          label="发回方式"
          info="不自动发仅留在桌面端；引用回复引用原消息；发新消息直接发到群里。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="发回方式"
            value={b.back}
            disabled={busy}
            onChange={(v) => void onPatchBinding(b.name, { back: v as WorldBackMode })}
            options={[
              { value: "off", label: "不自动发" },
              { value: "reply", label: "引用回复" },
              { value: "send", label: "发新消息" },
            ]}
          />
        </PrefRow>

        <PrefRow
          label="离线重连策略"
          info="覆盖全局冷启动离线恢复策略；选跟随全局则沿用账号或插件默认设置。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="离线重连策略"
            value={offlineValue}
            disabled={busy}
            onChange={(v) =>
              void onPatchBinding(b.name, {
                offlineCatchUp: v === "inherit" ? null : (v as WorldOfflineCatchUpMode),
              })
            }
            options={[
              { value: "inherit", label: "跟随全局" },
              { value: "skip_to_now", label: "跳过旧消息" },
              { value: "digest_batch", label: "合批摘要" },
              { value: "replay_recent", label: "回放最近" },
            ]}
          />
        </PrefRow>

        <PrefRow
          label="发送节奏"
          info="完成后一次发等模型生成完再发；分段发送每段立刻推送。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="发送节奏"
            value={b.emit}
            disabled={busy}
            onChange={(v) => void onPatchBinding(b.name, { emit: v as WorldEmitMode })}
            options={[
              { value: "final", label: "完成后一次发" },
              { value: "each", label: "分段发送" },
            ]}
          />
        </PrefRow>

        <ToggleRow
          label="允许按指令主动发消息"
          info="你在电脑端明确指示时，允许 AI 主动往此空间发消息。"
          checked={b.allowProactiveTool !== false}
          disabled={busy}
          onChange={(allowProactiveTool) => void onPatchBinding(b.name, { allowProactiveTool })}
        />

        <ToggleRow
          label="桌面端对话同步进群（播报）"
          info="开启后，你在电脑主窗口直接与 AI 聊天的回复也会自动发进该空间。"
          checked={b.syncDesktopOutput === true}
          disabled={busy}
          onChange={(syncDesktopOutput) => void onPatchBinding(b.name, { syncDesktopOutput })}
        />

        <ToggleRow
          label="按行拆分发送"
          checked={b.split}
          disabled={busy}
          onChange={(split) => void onPatchBinding(b.name, { split })}
        />

        <ToggleRow
          label="Markdown 排版"
          checked={b.markdown}
          disabled={busy}
          onChange={(markdown) => void onPatchBinding(b.name, { markdown })}
        />

        <ToggleRow
          label="保存本机局部记录"
          info="在本机 SQLite 留存该空间近期消息，用于上下文回忆与过滤脚本。"
          checked={b.retainHistory}
          disabled={busy}
          onChange={(retainHistory) => void onPatchBinding(b.name, { retainHistory })}
        />
      </SettingsGroup>

      {b.syncDesktopOutput === true && (
        <Notice tone="attention">
          播报模式已开启：电脑端直接与 AI 的回复将同步发进「{b.chatLabel}」。
        </Notice>
      )}
    </div>
  );
}
