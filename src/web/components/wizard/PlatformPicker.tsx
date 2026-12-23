/**
 * Step 1 of `WorldSetupWizard`: 6-platform `ChoiceGroup` picker, factual capability summary,
 * external platform link, and collapsible preparation checklist using Penguin's ruled rhythm.
 */
import {
  Checkbox,
  ChoiceGroup,
  Count,
  InfoPopover,
  RuledSection,
  type ChoiceGroupOption,
} from "@prismshadow/penguin-ui";
import type { WorldPlatformSetupGuide } from "../../../shared/vocabulary.js";
import type { WizardPlatform } from "./wizard-guides";

const PLATFORM_OPTIONS: readonly ChoiceGroupOption[] = [
  { value: "qq", label: "QQ" },
  { value: "feishu", label: "飞书" },
  { value: "telegram", label: "Telegram" },
  { value: "discord", label: "Discord" },
  { value: "wechat", label: "微信" },
  { value: "github", label: "GitHub（代码仓）" },
];

/** Props for `PlatformPicker`. */
export interface PlatformPickerProps {
  platform: WizardPlatform;
  guide: WorldPlatformSetupGuide;
  checked: Readonly<Record<string, boolean>>;
  onSelectPlatform: (next: WizardPlatform) => void;
  onToggleChecklist: (id: string, next: boolean) => void;
}

/** Platform selector and collapsible setup checklist without card nesting or taglines. */
export function PlatformPicker({
  platform,
  guide,
  checked,
  onSelectPlatform,
  onToggleChecklist,
}: PlatformPickerProps) {
  const checkedCount = guide.checklist.filter((item) => checked[item.id]).length;
  const platformInfo = [guide.tagline, guide.friendlyHint].filter(Boolean).join(" ");

  return (
    <RuledSection
      title="选择平台"
      level={3}
      info={platformInfo || `${guide.displayName} 平台接入说明`}
      actions={
        guide.helpUrl ? (
          <a
            href={guide.helpUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-accent hover:underline"
          >
            {guide.helpLabel || "开放平台 ↗"}
          </a>
        ) : undefined
      }
    >
      <div className="space-y-4">
        <ChoiceGroup
          shape="chip"
          size="sm"
          aria-label="选择要接入的平台"
          value={platform}
          onChange={(next) => onSelectPlatform(next as WizardPlatform)}
          options={PLATFORM_OPTIONS}
        />

        {guide.capabilitiesSummary.length > 0 && (
          <p className="text-xs text-fg-muted">
            {guide.displayName}：{guide.capabilitiesSummary.join(" · ")}
          </p>
        )}

        {guide.checklist.length > 0 && (
          <details className="border-t border-line-muted pt-3 text-xs">
            <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-medium text-fg-muted hover:text-fg">
              <span>准备清单</span>
              <span className="inline-flex items-center gap-1 tabular-nums text-fg-subtle">
                <Count n={checkedCount} />
                <span>/ {guide.checklist.length}</span>
              </span>
            </summary>
            <div className="mt-2 divide-y divide-line-muted">
              {guide.checklist.map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2 py-2">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-fg">
                    <Checkbox
                      checked={checked[item.id] === true}
                      onChange={(next) => onToggleChecklist(item.id, next)}
                    />
                    <span className="min-w-0 truncate">{item.title}</span>
                  </label>
                  {item.detail && (
                    <InfoPopover label={item.title}>{item.detail}</InfoPopover>
                  )}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </RuledSection>
  );
}
