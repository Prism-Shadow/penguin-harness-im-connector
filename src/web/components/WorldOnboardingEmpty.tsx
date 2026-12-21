/**
 * First-run empty state for `WorldWorkspacePanel` when no bots or accounts exist.
 * Uses Penguin's ruled typography: `EmptyState`, `RuledSection`, `StepLine`, and borderless `ListRow`s.
 */
import { Button, EmptyState, ListRow, RuledSection, StepLine, type StepLineStep } from "@prismshadow/penguin-ui";
import type {
  WorldOverviewResponse,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";

/** Preset passed when the user selects one of the onboarding scenarios. */
export interface OnboardingScenarioPreset {
  platform?: WorldPlatform;
  granularity?: WorldSessionGranularity;
}

interface ScenarioItem {
  key: string;
  title: string;
  meta: string;
  preset: OnboardingScenarioPreset;
}

const ONBOARDING_SCENARIOS: readonly ScenarioItem[] = [
  {
    key: "mobile-dm",
    title: "手机私聊随身助手",
    meta: "Telegram · 飞书 · QQ",
    preset: { platform: "telegram" },
  },
  {
    key: "work-group",
    title: "工作群与话题协同",
    meta: "飞书 · Discord · Telegram",
    preset: { platform: "feishu" },
  },
  {
    key: "github-repo",
    title: "GitHub 仓库维护与 PR 审查",
    meta: "Issue · PR · Worktree",
    preset: { platform: "github" },
  },
  {
    key: "multi-group-digest",
    title: "多群只读汇总播报",
    meta: "游标拉取 · 定时播报",
    preset: { platform: "feishu", granularity: "per_account" },
  },
];

/** Props for `WorldOnboardingEmpty`. */
export interface WorldOnboardingEmptyProps {
  overview: WorldOverviewResponse;
  onStartScenario: (preset?: OnboardingScenarioPreset) => void;
}

/** Derives factual onboarding step states from the current overview snapshot. */
function buildOnboardingSteps(overview: WorldOverviewResponse): StepLineStep[] {
  const hasPlatform = overview.bots.length > 0 || overview.accounts.length > 0;
  const hasOwner = overview.bots.some((b) => (b.controllers?.length ?? 0) > 0);
  const hasScope = overview.scopes.length > 0;

  return [
    {
      key: "connect",
      name: "接入一个平台",
      state: hasPlatform ? "done" : "current",
    },
    {
      key: "claim-owner",
      name: "给机器人发第一句话认主",
      state: hasOwner ? "done" : hasPlatform ? "current" : "pending",
    },
    {
      key: "try-chat",
      name: "在群或仓库里试聊",
      state: hasScope ? "done" : hasOwner ? "current" : "pending",
    },
  ];
}

/** Empty workspace onboarding page guiding the user into the setup wizard. */
export function WorldOnboardingEmpty({
  overview,
  onStartScenario,
}: WorldOnboardingEmptyProps) {
  const steps = buildOnboardingSteps(overview);

  return (
    <div className="space-y-6">
      <EmptyState
        title="尚未接入平台"
        action={
          <Button variant="primary" size="sm" onClick={() => onStartScenario()}>
            + 接入平台
          </Button>
        }
      />

      <RuledSection
        title="开始使用"
        info="接入外部账号后，首次私聊可在本机确认为可信主人，再按群聊或仓库开启对话。"
      >
        <StepLine variant="checklist" label="开始使用" steps={steps} />
      </RuledSection>

      <RuledSection
        title="选择使用场景"
        count={ONBOARDING_SCENARIOS.length}
        info="点击任一场景将按推荐平台与会话粒度预填接入向导。"
      >
        <div>
          {ONBOARDING_SCENARIOS.map((item) => (
            <ListRow
              key={item.key}
              title={item.title}
              meta={item.meta}
              onClick={() => onStartScenario(item.preset)}
            />
          ))}
        </div>
      </RuledSection>
    </div>
  );
}
