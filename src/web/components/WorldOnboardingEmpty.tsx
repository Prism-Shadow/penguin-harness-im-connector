/**
 * Chat-first onboarding empty state for `WorldWorkspacePanel` when no bots or accounts exist.
 * Uses Penguin's ruled typography: `EmptyState`, `RuledSection`, `ListRow`, and `TextAction`.
 */
import { useEffect, useState } from "react";
import { EmptyState, ListRow, RuledSection, TextAction } from "@prismshadow/penguin-ui";
import type {
  WorldOverviewResponse,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";
import { WorldChatComposer } from "./WorldChatComposer";
import { buildOnboardDraft, type OnboardScenarioKey } from "./WorldSimpleIntents";

/** Preset passed when the user selects one of the onboarding scenarios. */
export interface OnboardingScenarioPreset {
  platform?: WorldPlatform;
  granularity?: WorldSessionGranularity;
}

interface ScenarioItem {
  scenarioKey: OnboardScenarioKey;
  title: string;
  preset: OnboardingScenarioPreset;
}

const ONBOARDING_SCENARIOS: readonly ScenarioItem[] = [
  {
    scenarioKey: "mobile-dm",
    title: "手机私聊随身助手",
    preset: { platform: "telegram" },
  },
  {
    scenarioKey: "work-group",
    title: "工作群与话题协同",
    preset: { platform: "feishu" },
  },
  {
    scenarioKey: "github-repo",
    title: "GitHub 仓库维护与 PR 审查",
    preset: { platform: "github" },
  },
  {
    scenarioKey: "multi-group-digest",
    title: "多群只读汇总播报",
    preset: { platform: "feishu", granularity: "per_account" },
  },
];

/** Props for `WorldOnboardingEmpty`. */
export interface WorldOnboardingEmptyProps {
  overview: WorldOverviewResponse;
  chatSending?: boolean;
  externalDraft?: { text: string; seq: number } | null;
  lastSentNote?: string | null;
  lastSentSessionId?: string | null;
  onSendChat?: (text: string) => Promise<boolean>;
  onOpenSession?: (sessionId: string) => void;
  onStartScenario: (preset?: OnboardingScenarioPreset) => void;
}

/** Chat-first empty onboarding view guiding users to tell AI which platform to connect. */
export function WorldOnboardingEmpty({
  chatSending,
  externalDraft,
  lastSentNote,
  lastSentSessionId,
  onSendChat,
  onOpenSession,
  onStartScenario,
}: WorldOnboardingEmptyProps) {
  const [draft, setDraft] = useState("");
  const [focusToken, setFocusToken] = useState(0);

  useEffect(() => {
    if (!externalDraft) return;
    setDraft(externalDraft.text);
    setFocusToken((prev) => prev + 1);
  }, [externalDraft]);

  const handlePickScenario = (item: ScenarioItem) => {
    if (!onSendChat) {
      onStartScenario(item.preset);
      return;
    }
    setDraft(buildOnboardDraft(item.scenarioKey));
    setFocusToken((prev) => prev + 1);
  };

  const handleSend = async (submittedText?: string): Promise<void> => {
    const text = (submittedText ?? draft).trim();
    if (!text || !onSendChat) return;
    const ok = await onSendChat(text);
    if (ok) setDraft("");
  };

  return (
    <div className="space-y-6">
      <EmptyState
        title="还没有接入任何平台"
        description="选择下面的场景或直接告诉 AI 你想接哪个平台，AI 会在对话里一步步带你完成。"
      />

      <RuledSection title="跟 AI 说一声" level={2}>
        <WorldChatComposer
          draft={draft}
          onDraftChange={setDraft}
          focusToken={focusToken}
          sending={chatSending}
          placeholder="例如：帮我接入飞书机器人，我平时主要在手机私聊和项目群里用"
          lastSentNote={lastSentNote}
          lastSentSessionId={lastSentSessionId}
          onOpenSession={onOpenSession}
          onSend={handleSend}
        />
      </RuledSection>

      <RuledSection title="常见场景" count={ONBOARDING_SCENARIOS.length} level={2}>
        <div>
          {ONBOARDING_SCENARIOS.map((item) => (
            <ListRow
              key={item.scenarioKey}
              title={item.title}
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
