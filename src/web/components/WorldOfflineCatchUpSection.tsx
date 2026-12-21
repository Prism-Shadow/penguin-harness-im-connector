/**
 * Global Offline Catch-Up settings section for `WorldSettingsPage`:
 * configures default cold-start recovery policy (`skip_to_now` / `digest_batch` / `replay_recent`)
 * and offline detection grace period (`catchUpGraceMs`, exposed in seconds).
 */
import {
  Button,
  ChoiceGroup,
  Input,
  Notice,
  PrefRow,
  SettingsGroup,
} from "@prismshadow/penguin-ui";
import type { WorldOfflineCatchUpMode } from "../../shared/vocabulary.js";

export const DEFAULT_CATCH_UP_GRACE_MS = 60_000;

/** Supported cold-start offline catch-up modes with concise Chinese labels. */
export const OFFLINE_CATCH_UP_OPTIONS: ReadonlyArray<{
  value: WorldOfflineCatchUpMode;
  label: string;
  badge: string;
  tone: "success" | "info" | "attention";
  desc: string;
}> = [
  {
    value: "skip_to_now",
    label: "跳过旧消息",
    badge: "群聊默认",
    tone: "success",
    desc: "重连后直接推进水位到最新消息，避免离线积压刷屏。",
  },
  {
    value: "digest_batch",
    label: "合批摘要",
    badge: "工作群",
    tone: "info",
    desc: "将离线积压消息合并为单轮摘要汇报。",
  },
  {
    value: "replay_recent",
    label: "回放最近",
    badge: "私聊",
    tone: "attention",
    desc: "回放离线前最近一小段窗口内的消息，仅建议 1:1 私聊使用。",
  },
];

const CATCH_UP_CHOICES = OFFLINE_CATCH_UP_OPTIONS.map((o) => ({
  value: o.value,
  label: o.label,
}));

/** Props for `OfflineCatchUpSection`. */
export interface OfflineCatchUpSectionProps {
  mode: WorldOfflineCatchUpMode;
  savedMode: WorldOfflineCatchUpMode;
  graceSecondsInput: string;
  savedGraceSeconds: number;
  graceValid: boolean;
  loading: boolean;
  saving: boolean;
  onSelectMode: (next: WorldOfflineCatchUpMode) => void;
  onChangeGraceSeconds: (next: string) => void;
  onSave: () => void;
}

/** Settings group for global offline cold-start recovery strategy and grace window. */
export function OfflineCatchUpSection({
  mode,
  savedMode,
  graceSecondsInput,
  savedGraceSeconds,
  graceValid,
  loading,
  saving,
  onSelectMode,
  onChangeGraceSeconds,
  onSave,
}: OfflineCatchUpSectionProps) {
  const savedLabel =
    OFFLINE_CATCH_UP_OPTIONS.find((item) => item.value === savedMode)?.label ?? savedMode;

  return (
    <div data-testid="world-offline-catchup-section" className="space-y-3">
      <SettingsGroup title="离线恢复">
        <PrefRow
          label="冷启动策略"
          hint={`当前生效：${savedLabel}`}
          info="电脑休眠、断网或重启后，对离线积压消息的全局默认处理方式。跳过旧消息最防刷屏；合批摘要适合工作群与 GitHub；回放最近仅建议 1:1 私聊。"
          wrapControl
        >
          <ChoiceGroup
            shape="chip"
            size="sm"
            aria-label="离线恢复策略"
            value={mode}
            disabled={loading || saving}
            onChange={(v) => onSelectMode(v as WorldOfflineCatchUpMode)}
            options={CATCH_UP_CHOICES}
          />
        </PrefRow>

        <PrefRow
          label="离线宽限期（秒）"
          hint={`1–3600 秒 · 当前生效：${savedGraceSeconds} 秒`}
          info="断线时长超过该宽限期后，重连时按冷启动策略处理离线期间的消息。"
        >
          <div className="flex items-center gap-2">
            <Input
              type="number"
              size="sm"
              aria-label="离线判定宽限期（秒）"
              min={1}
              max={3600}
              step={1}
              value={graceSecondsInput}
              disabled={loading || saving}
              onChange={(e) => onChangeGraceSeconds(e.target.value)}
              className="w-24"
            />
            <Button
              variant="primary"
              size="sm"
              disabled={loading || saving || !graceValid}
              onClick={onSave}
            >
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </PrefRow>
      </SettingsGroup>

      {mode === "replay_recent" && (
        <Notice tone="attention">
          「回放最近」仅建议用于 1:1 私聊；活跃群聊请选用「跳过旧消息」或「合批摘要」。
        </Notice>
      )}
    </div>
  );
}

/** Alias preserving file-name export convention alongside `OfflineCatchUpSection`. */
export const WorldOfflineCatchUpSection = OfflineCatchUpSection;
