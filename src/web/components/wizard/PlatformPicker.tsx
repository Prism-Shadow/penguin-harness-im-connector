/**
 * Step 1 of `WorldSetupWizard`: 6-platform picker, platform guide card,
 * capabilities summary, friendly hint, and collapsible preparation checklist.
 */
import { Badge, Checkbox, Notice } from "@prismshadow/penguin-ui";
import type { WorldPlatformSetupGuide } from "../../../shared/vocabulary.js";
import type { WizardPlatform } from "./wizard-guides";

const PLATFORM_OPTIONS: ReadonlyArray<{
  value: WizardPlatform;
  label: string;
  ariaLabel?: string;
  tag?: string;
}> = [
  { value: "qq", label: "QQ" },
  { value: "feishu", label: "飞书" },
  { value: "telegram", label: "Telegram" },
  { value: "discord", label: "Discord" },
  { value: "wechat", label: "微信" },
  { value: "github", label: "GitHub（代码仓）", ariaLabel: "GitHub", tag: "非 IM 外部系统" },
];

export interface PlatformPickerProps {
  platform: WizardPlatform;
  guide: WorldPlatformSetupGuide;
  checked: Readonly<Record<string, boolean>>;
  onSelectPlatform: (next: WizardPlatform) => void;
  onToggleChecklist: (id: string, next: boolean) => void;
}

export function PlatformPicker({
  platform,
  guide,
  checked,
  onSelectPlatform,
  onToggleChecklist,
}: PlatformPickerProps) {
  const checkedCount = guide.checklist.filter((item) => checked[item.id]).length;
  const allChecked = checkedCount === guide.checklist.length;

  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="text-xs font-semibold text-fg">第 1 步：选聊天软件或外部系统</div>
        <span className="text-[11px] text-fg-muted">支持 5 款 IM 与 GitHub 非 IM 代码仓</span>
      </div>

      <div
        role="group"
        aria-label="选择要接入的平台"
        className="grid grid-cols-2 gap-1 rounded-control bg-control-well p-1 sm:grid-cols-3"
      >
        {PLATFORM_OPTIONS.map((opt) => {
          const active = platform === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-label={opt.ariaLabel}
              aria-pressed={active}
              onClick={() => onSelectPlatform(opt.value)}
              className={`flex items-center justify-center gap-1 rounded-[max(0px,calc(var(--ui-radius-control)_-_var(--ui-space-unit)))] px-2 py-1.5 text-xs transition-colors duration-150 ${
                active
                  ? "bg-control-choice font-medium text-fg shadow-sm"
                  : "text-fg-muted hover:bg-control-hover hover:text-fg"
              }`}
            >
              <span className="truncate">{opt.label}</span>
              {opt.tag && (
                <span className="hidden shrink-0 rounded bg-surface-subtle px-1 py-0.5 text-[10px] font-normal text-fg-muted sm:inline">
                  {opt.tag}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/50 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-fg">{guide.displayName} 接入说明</span>
            {platform === "github" && (
              <Badge tone="neutral" size="sm">
                非 IM 外部系统
              </Badge>
            )}
          </div>
          {guide.helpUrl && (
            <a
              href={guide.helpUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center rounded-control border border-line bg-surface px-2 py-1 text-[11px] font-medium text-accent hover:bg-surface-subtle"
            >
              {guide.helpLabel || "前往开放平台获取密钥 ↗"}
            </a>
          )}
        </div>

        <p className="text-xs leading-relaxed text-fg-subtle">{guide.tagline}</p>

        <div className="flex flex-wrap gap-1">
          {guide.capabilitiesSummary.map((cap) => (
            <Badge key={cap} tone="neutral" size="sm">
              {cap}
            </Badge>
          ))}
        </div>

        <Notice tone="info">{guide.friendlyHint}</Notice>

        <details className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs">
          <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-medium text-fg-subtle">
            <span>准备清单（勾选确认不踩坑）</span>
            <Badge tone={allChecked ? "success" : "attention"} size="sm">
              已完成 {checkedCount} / {guide.checklist.length}
            </Badge>
          </summary>
          <div className="mt-2 space-y-1.5">
            {guide.checklist.map((item) => (
              <label
                key={item.id}
                className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/60 bg-surface-subtle/40 px-2 py-1.5 text-xs hover:bg-surface-subtle"
              >
                <Checkbox
                  checked={checked[item.id] === true}
                  onChange={(next) => onToggleChecklist(item.id, next)}
                />
                <div className="min-w-0">
                  <div className="font-medium text-fg">{item.title}</div>
                  <div className="mt-0.5 text-[11px] text-fg-muted">{item.detail}</div>
                </div>
              </label>
            ))}
          </div>
        </details>
      </div>
    </div>
  );
}
