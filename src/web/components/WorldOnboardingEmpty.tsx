/**
 * Chat-first onboarding empty state for `WorldWorkspacePanel` when no bots or accounts exist.
 * Prefills Penguin's single native bottom chat composer directly (zero duplicate input boxes).
 */
import { EmptyState, ListRow, RuledSection, TextAction, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldOverviewResponse,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";
import { prefillHostComposerOrCopy } from "../api-chat";
import { WorldPlatformIcon } from "./WorldPlatformIcon";
import { buildOnboardDraft, type OnboardScenarioKey } from "./WorldSimpleIntents";

/** Preset passed when the user selects one of the onboarding scenarios. */
export interface OnboardingScenarioPreset {
  platform?: WorldPlatform;
  granularity?: WorldSessionGranularity;
}

interface ScenarioItem {
  scenarioKey: OnboardScenarioKey;
  title: string;
  description: string;
  platforms: readonly WorldPlatform[];
  preset: OnboardingScenarioPreset;
}

const ONBOARDING_SCENARIOS: readonly ScenarioItem[] = [
  {
    scenarioKey: "mobile-dm",
    title: "手机私聊随身助手",
    description: "在手机上直接发消息指挥本机 AI 干活",
    platforms: ["telegram", "feishu", "qq"],
    preset: { platform: "telegram" },
  },
  {
    scenarioKey: "work-group",
    title: "工作群与话题协同",
    description: "群里 @ 才回复，支持过滤防刷屏与发图文",
    platforms: ["feishu", "discord"],
    preset: { platform: "feishu" },
  },
  {
    scenarioKey: "github-repo",
    title: "GitHub 仓库维护与 PR 审查",
    description: "自动审代码、看 CI 状态、本机确认后合并 PR",
    platforms: ["github"],
    preset: { platform: "github" },
  },
  {
    scenarioKey: "multi-group-digest",
    title: "多群只读汇总播报",
    description: "按未读进度合批整理多个群的重点讨论",
    platforms: ["feishu", "wechat"],
    preset: { platform: "feishu", granularity: "per_account" },
  },
];

/** Props for `WorldOnboardingEmpty`. */
export interface WorldOnboardingEmptyProps {
  overview: WorldOverviewResponse;
  onPrefillComposer?: (text: string) => void;
  onStartScenario: (preset?: OnboardingScenarioPreset) => void;
}

/** Chat-first empty onboarding view guiding users to pick a scenario into Penguin's bottom composer. */
export function WorldOnboardingEmpty({
  onPrefillComposer,
  onStartScenario,
}: WorldOnboardingEmptyProps) {
  const handlePickScenario = (item: ScenarioItem) => {
    const prompt = buildOnboardDraft(item.scenarioKey);
    if (onPrefillComposer) {
      onPrefillComposer(prompt);
      return;
    }
    void prefillHostComposerOrCopy(prompt).then((outcome) => {
      if (outcome === "filled") toastSuccess("已填入下方输入框，可直接修改后发送");
      else if (outcome === "copied") toastSuccess("已复制到剪贴板，切回对话即可粘贴发送");
    });
  };

  return (
    <div className="space-y-6">
      <EmptyState
        title="还没有接入任何平台"
        description="点击下方任一场景会自动填入底部对话框，改完直接发送，AI 会一步步带你接入。"
      />

      <RuledSection title="跟 AI 说一声" count={ONBOARDING_SCENARIOS.length} level={2}>
        <div className="divide-y divide-line-muted">
          {ONBOARDING_SCENARIOS.map((item) => (
            <ListRow
              key={item.scenarioKey}
              leading={
                <span className="inline-flex items-center gap-1">
                  {item.platforms.map((p) => (
                    <WorldPlatformIcon key={p} platform={p} size={15} />
                  ))}
                </span>
              }
              title={item.title}
              description={item.description}
              meta="填入"
              onClick={() => handlePickScenario(item)}
            />
          ))}
        </div>
      </RuledSection>

      <div className="pt-1 text-xs">
        <TextAction onClick={() => onStartScenario()}>手动填写接入表单 →</TextAction>
      </div>
    </div>
  );
}
