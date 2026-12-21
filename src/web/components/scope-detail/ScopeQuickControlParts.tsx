/**
 * Presentational sub-components for `ScopeQuickControls`:
 * - `ProactiveSendDrawer`: Active Push right-side Drawer calling `POST /api/world/runtime/send`
 * - `QuickBindingTogglesBar`: Passive Auto-Routing `SettingsGroup` (`PrefRow` / `ToggleRow` / `ChoiceGroup`)
 * - `InlineRelayForm`: Compact hairline target picker for session relay
 * - `DiscoveredScopeBanner`: Hairline bind prompt for newly discovered unbound spaces
 */
import { useState } from "react";
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import {
  Button,
  ChoiceGroup,
  Drawer,
  Input,
  PrefRow,
  Select,
  SettingRow,
  SettingsGroup,
  TextAction,
  ToggleRow,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBackMode,
  WorldBindingRecord,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";
import { friendlyWorldError } from "../../api-meta";
import { formatScopeHeaderTitle } from "./scope-helpers";

const TRIGGER_OPTIONS = [
  { value: "off", label: "关闭" },
  { value: "mention", label: "仅 @" },
  { value: "all", label: "全量" },
] as const;

const BACK_OPTIONS = [
  { value: "reply", label: "原处回复" },
  { value: "send", label: "主动发送" },
] as const;

const CATCHUP_OPTIONS = [
  { value: "skip_to_now", label: "跳过" },
  { value: "digest_batch", label: "合批摘要" },
  { value: "replay_recent", label: "回放最近" },
] as const;

interface ProactiveSendResponse {
  ok: boolean;
  reason?: string;
  summary?: string;
}

/** Right-side Drawer for Active Push: send text and optional local image/file path to a space. */
export function ProactiveSendDrawer({
  open,
  scope,
  onClose,
  onSent,
}: {
  open: boolean;
  scope: WorldScopeNode;
  onClose: () => void;
  onSent: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [imagePath, setImagePath] = useState("");
  const [filePath, setFilePath] = useState("");
  const [sending, setSending] = useState(false);

  const canSend = Boolean(text.trim() || imagePath.trim() || filePath.trim());

  const handleSend = async () => {
    if (!canSend || sending) return;
    setSending(true);
    try {
      const images = imagePath.trim() ? [imagePath.trim()] : [];
      const files = filePath.trim() ? [filePath.trim()] : [];
      const res = await apiFetch<ProactiveSendResponse>("/api/world/runtime/send", {
        method: "POST",
        body: {
          scopeKey: scope.scopeKey,
          text: text.trim(),
          allowUnbound: true,
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
        },
        server: null,
      });
      if (!res.ok) {
        toastError(res.reason || "发送失败，请检查机器人连接与目标权限。");
        return;
      }
      toastSuccess(res.summary || "消息已发出");
      setText("");
      setImagePath("");
      setFilePath("");
      onClose();
      await onSent();
    } catch (err) {
      toastError(friendlyWorldError(err, "主动发送失败，请稍后重试。"));
    } finally {
      setSending(false);
    }
  };

  return (
    <Drawer open={open} side="right" title="发消息" onClose={onClose} widthClass="max-w-md">
      <div className="space-y-4 p-4">
        <div className="border-b border-line pb-2 text-xs text-fg-muted">
          发送目标：<span className="font-medium text-fg">{formatScopeHeaderTitle(scope)}</span>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="world-proactive-text" className="block text-xs font-medium text-fg">
            消息正文
          </label>
          <textarea
            id="world-proactive-text"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入要直接发往该空间的内容…"
            className="w-full rounded-control border border-line bg-control px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
          />
        </div>

        <Input
          label="本地图片路径（可选）"
          size="sm"
          value={imagePath}
          onChange={(e) => setImagePath(e.target.value)}
          placeholder="例如 C:/path/to/screenshot.png"
        />

        <Input
          label="本地文件路径（可选）"
          size="sm"
          value={filePath}
          onChange={(e) => setFilePath(e.target.value)}
          placeholder="例如 C:/path/to/report.pdf"
        />

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Button variant="secondary" size="sm" disabled={sending} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={sending || !canSend}
            onClick={() => void handleSend()}
          >
            {sending ? "发送中…" : "立即发送"}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

/** Passive auto-routing settings built strictly on SettingsGroup + PrefRow + ToggleRow + ChoiceGroup. */
export function QuickBindingTogglesBar({
  binding,
  attachedFilters,
  isolation,
  sessionLabel,
  busy,
  onPatchBinding,
  onOpenFilterDrawer,
  onSplitIndependent,
  onOpenSessionsDrawer,
}: {
  binding: WorldBindingRecord;
  attachedFilters?: { inbound: readonly string[]; outbound: readonly string[] };
  isolation?: WorldScopeIsolationInfo;
  sessionLabel?: string;
  busy: boolean;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onOpenFilterDrawer?: (filterName?: string) => void;
  onSplitIndependent?: () => void;
  onOpenSessionsDrawer?: () => void;
}) {
  const inboundNames = attachedFilters?.inbound ?? [];
  const outboundNames = attachedFilters?.outbound ?? [];
  const catchUpValue: WorldOfflineCatchUpMode = binding.offlineCatchUp ?? "skip_to_now";
  const shareFact =
    isolation?.mode === "shared"
      ? `与 ${isolation.sharedWith.length || 1} 个群共享`
      : "独立对话";

  return (
    <SettingsGroup>
      <PrefRow
        label="触发方式"
        info="决定收到消息时是否唤醒 AI：关闭仅旁听、仅 @ 需提及机器人、全量逐条触发。"
        wrapControl
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="触发方式"
          value={binding.on}
          disabled={busy}
          options={TRIGGER_OPTIONS}
          onChange={(v) => void onPatchBinding(binding.name, { on: v as WorldOnMode })}
        />
      </PrefRow>

      <PrefRow
        label="发回方式"
        hint={binding.back === "off" ? "当前已关闭自动发回" : undefined}
        info="原处回复会引用触发消息；主动发送直接向群聊发出新消息。"
        wrapControl
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="发回方式"
          value={binding.back === "off" ? null : binding.back}
          disabled={busy}
          options={BACK_OPTIONS}
          onChange={(v) => void onPatchBinding(binding.name, { back: v as WorldBackMode })}
        />
      </PrefRow>

      <PrefRow
        label="入站脚本"
        info="消息进入 AI 之前运行的被动过滤或防抖脚本，可丢弃噪音或合批连发消息。"
      >
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          <span className="text-fg-muted">
            {inboundNames.length > 0 ? inboundNames.join("、") : "未挂载"}
          </span>
          {onOpenFilterDrawer && (
            <TextAction onClick={() => onOpenFilterDrawer(inboundNames[0])}>
              {inboundNames.length > 0 ? "编辑 / 试跑" : "添加脚本"}
            </TextAction>
          )}
        </div>
      </PrefRow>

      <PrefRow
        label="出站把关"
        info="AI 回复自动发回群聊前运行的被动审核或脱敏脚本，不影响手动主动发消息。"
      >
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          <span className="text-fg-muted">
            {outboundNames.length > 0 ? outboundNames.join("、") : "未挂载"}
          </span>
          {onOpenFilterDrawer && (
            <TextAction onClick={() => onOpenFilterDrawer(outboundNames[0])}>
              {outboundNames.length > 0 ? "编辑 / 试跑" : "添加脚本"}
            </TextAction>
          )}
        </div>
      </PrefRow>

      <PrefRow
        label="离线重连"
        info="程序离线后重新上线时，对断线期间积压消息的处理策略。"
        wrapControl
      >
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="离线重连"
          value={catchUpValue}
          disabled={busy}
          options={CATCHUP_OPTIONS}
          onChange={(v) =>
            void onPatchBinding(binding.name, {
              offlineCatchUp: v as WorldOfflineCatchUpMode,
            })
          }
        />
      </PrefRow>

      <ToggleRow
        label="保存本机记录"
        info="开启后聊天消息仅缓存在本机数据库用于查历史，关闭后不落盘。"
        checked={binding.retainHistory}
        disabled={busy}
        onChange={(retainHistory) => void onPatchBinding(binding.name, { retainHistory })}
      />

      <PrefRow
        label="共享状态"
        hint={sessionLabel ? `对话：${sessionLabel}` : undefined}
        info="独立对话仅当前空间可见；跨群共享后多个空间共用同一份 AI 上下文记忆。"
      >
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          <span className="text-fg-muted">{shareFact}</span>
          {isolation?.mode === "shared" && onSplitIndependent && (
            <TextAction disabled={busy} onClick={onSplitIndependent}>
              拆回独立
            </TextAction>
          )}
          {onOpenSessionsDrawer && (
            <TextAction disabled={busy} onClick={onOpenSessionsDrawer}>
              {isolation?.mode === "shared" ? "管理对话" : "跨群共享"}
            </TextAction>
          )}
        </div>
      </PrefRow>
    </SettingsGroup>
  );
}

/** Hairline inline target picker for handing over the active AI session to another space. */
export function InlineRelayForm({
  relayCandidates,
  relayTargetKey,
  relayCustomKey,
  busy,
  relayBusy,
  onSelectTarget,
  onChangeCustomKey,
  onCancel,
  onConfirm,
}: {
  relayCandidates: ReadonlyArray<{ scopeKey: string; label: string }>;
  relayTargetKey: string;
  relayCustomKey: string;
  busy: boolean;
  relayBusy: boolean;
  onSelectTarget: (next: string) => void;
  onChangeCustomKey: (next: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="mt-3 space-y-2.5 border-t border-line-muted pt-3">
      <div className="flex flex-wrap items-center gap-2">
        {relayCandidates.length > 0 && (
          <div className="min-w-[12rem] flex-1">
            <Select
              aria-label="选择接力目标空间"
              size="sm"
              value={relayTargetKey}
              onChange={(e) => {
                onSelectTarget(e.target.value);
                onChangeCustomKey("");
              }}
            >
              {relayCandidates.map((cand) => (
                <option key={cand.scopeKey} value={cand.scopeKey}>
                  {cand.label}
                </option>
              ))}
            </Select>
          </div>
        )}
        <div className="min-w-[12rem] flex-1">
          <Input
            aria-label="手动输入目标 scopeKey"
            size="sm"
            value={relayCustomKey}
            onChange={(e) => onChangeCustomKey(e.target.value)}
            placeholder={
              relayCandidates.length > 0 ? "或输入目标 scopeKey" : "输入目标 scopeKey"
            }
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="secondary" size="sm" disabled={relayBusy} onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || relayBusy || !(relayCustomKey.trim() || relayTargetKey.trim())}
            onClick={onConfirm}
          >
            {relayBusy ? "接力中…" : "确认转群"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Hairline onboarding row for a newly discovered space that has not been bound yet. */
export function DiscoveredScopeBanner({
  selectedScope,
  currentSessionId,
  busy,
  onCreateSessionAndBind,
  onAttachExisting,
}: {
  selectedScope: WorldScopeNode;
  currentSessionId: string;
  busy: boolean;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onAttachExisting: (scope: WorldScopeNode, explicitSessionId?: string) => Promise<void>;
}) {
  return (
    <div className="border-b border-line pb-2">
      <SettingRow
        title="未绑定对话"
        description={
          selectedScope.firstMessagePreview
            ? `最近消息：「${selectedScope.firstMessagePreview}」`
            : undefined
        }
        info="新发现的空间默认静默不自动回复；绑定对话后开始按规则接发。"
      >
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => void onCreateSessionAndBind(selectedScope)}
        >
          新建专属对话
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void onAttachExisting(selectedScope, currentSessionId)}
        >
          绑定当前对话
        </Button>
      </SettingRow>
    </div>
  );
}
