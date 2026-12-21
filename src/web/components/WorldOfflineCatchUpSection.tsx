/**
 * Global Offline Catch-Up settings section for `WorldSettingsPage`:
 * configures default cold-start recovery policy (`skip_to_now` / `digest_batch` / `replay_recent`)
 * and offline detection grace period (`catchUpGraceMs`, exposed in seconds).
 */
import { Badge, Button, Input, Notice } from "@prismshadow/penguin-ui";
import type { WorldOfflineCatchUpMode } from "../../shared/vocabulary.js";

export const DEFAULT_CATCH_UP_GRACE_MS = 60_000;

/** Supported cold-start offline catch-up modes with Chinese UX descriptions. */
export const OFFLINE_CATCH_UP_OPTIONS: ReadonlyArray<{
  value: WorldOfflineCatchUpMode;
  label: string;
  badge: string;
  tone: "success" | "info" | "attention";
  desc: string;
}> = [
  {
    value: "skip_to_now",
    label: "静默跳过旧消息",
    badge: "推荐群聊",
    tone: "success",
    desc: "开机或断网重连后直接推进水位到最新消息，彻底防止对离线积压消息刷屏回复。",
  },
  {
    value: "digest_batch",
    label: "合批摘要 1 轮汇报",
    badge: "推荐工作群与 GitHub",
    tone: "info",
    desc: "将离线期间积压消息合并为单次摘要汇总汇报，兼顾不漏重要信息与防开机洪峰。",
  },
  {
    value: "replay_recent",
    label: "回放近期小窗",
    badge: "仅适合 1:1 私聊",
    tone: "attention",
    desc: "回放离线前最近一小段窗口内的消息；群聊场景慎用，以免开机连发多条回复。",
  },
];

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

/** Settings section for global laptop-offline cold-start recovery and grace window. */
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
  const activeMeta =
    OFFLINE_CATCH_UP_OPTIONS.find((item) => item.value === mode) ?? OFFLINE_CATCH_UP_OPTIONS[0]!;
  const savedLabel =
    OFFLINE_CATCH_UP_OPTIONS.find((item) => item.value === savedMode)?.label ?? savedMode;

  return (
    <section
      data-testid="world-offline-catchup-section"
      className="space-y-3 rounded-xl border border-line bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">笔记本关机离线恢复（防开机消息洪峰）</h3>
          <p className="mt-0.5 text-xs text-fg-muted">
            设置电脑合盖休眠、断网或重启后，对离线期间积压消息的全局默认冷启动处理策略。
          </p>
        </div>
        <Badge tone={activeMeta.tone} size="sm">
          {activeMeta.label} · {activeMeta.badge}
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {OFFLINE_CATCH_UP_OPTIONS.map((opt) => {
          const selected = opt.value === mode;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={selected}
              disabled={loading || saving}
              onClick={() => onSelectMode(opt.value)}
              className={`rounded-lg border p-2.5 text-left transition-colors ${
                selected
                  ? "border-accent bg-accent/10 text-fg"
                  : "border-line bg-surface-subtle/40 text-fg-subtle hover:border-line-strong"
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-fg">{opt.label}</span>
                <Badge tone={opt.tone} size="sm">
                  {opt.badge}
                </Badge>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-fg-muted">{opt.desc}</p>
            </button>
          );
        })}
      </div>

      {mode === "replay_recent" && (
        <Notice tone="attention">
          提示：「回放近期小窗」仅适合 1:1 私聊；活跃群聊建议使用「静默跳过旧消息」或「合批摘要 1 轮汇报」。
        </Notice>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3 pt-1">
        <label className="space-y-1">
          <span className="block text-xs font-medium text-fg-subtle">
            离线判定宽限期（秒，范围 1–3600，默认 60 秒）
          </span>
          <Input
            type="number"
            aria-label="离线判定宽限期（秒）"
            min={1}
            max={3600}
            step={1}
            value={graceSecondsInput}
            disabled={loading || saving}
            onChange={(e) => onChangeGraceSeconds(e.target.value)}
          />
        </label>

        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-fg-muted">
            当前已生效：
            <strong className="font-medium text-fg">
              {savedLabel} · 宽限期 {savedGraceSeconds} 秒
            </strong>
          </span>
          <Button
            variant="primary"
            size="sm"
            disabled={loading || saving || !graceValid}
            onClick={onSave}
          >
            {saving ? "保存中…" : "保存离线恢复策略"}
          </Button>
        </div>
      </div>
    </section>
  );
}
