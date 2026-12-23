/**
 * Quick Conversational Playbook Rows ("快捷指令"):
 * Single-line ruled `ListRow`s that prefill the composer or copy the prompt with toast feedback.
 */
import { useMemo, useState } from "react";
import { ListRow, RuledSection, TextAction, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldPlatform,
  WorldPromptExample,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { copyWorldText, parseGitHubScopeKey } from "../api-meta";

const CATEGORY_LABEL: Readonly<Record<WorldPromptExample["category"], string>> = {
  history: "查记录",
  reopen: "重开对话",
  share: "跨群共享",
  capabilities: "看能力",
  send: "发消息",
  binding: "调规则",
  action: "平台动作",
};

const PLATFORM_NAMES: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

function resolveChatLabel(scope?: WorldScopeNode | null, platform?: WorldPlatform): string {
  if (scope) {
    if (scope.platform === "github") {
      const parsed = parseGitHubScopeKey(scope.scopeKey);
      const repo = parsed?.repo || scope.chatLabel;
      if (scope.topicLabel) return `${repo} / ${scope.topicLabel}`;
      if (parsed?.itemKind && parsed.itemNumber) {
        return `${repo} / ${parsed.itemKind} #${parsed.itemNumber}`;
      }
      return repo;
    }
    return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
  }
  if (platform === "github") return "当前仓库 / PR";
  return platform ? `这个 ${PLATFORM_NAMES[platform]} 群` : "这个群";
}

function buildGitHubExamples(scope?: WorldScopeNode | null): WorldPromptExample[] {
  const target = resolveChatLabel(scope, "github");
  const kind = parseGitHubScopeKey(scope?.scopeKey)?.resourceKind;
  if (kind === "issue") {
    return [
      {
        id: "gh-issue-analyze",
        title: "分析 Issue 并给出排查思路",
        subtitle: "读取详情与评论，梳理复现路径与修复建议",
        prompt: `请帮我查看「${target}」的 Issue 详情和最新讨论，整理核心问题、排查思路和修复建议。`,
        category: "history",
      },
      {
        id: "gh-issue-reply",
        title: "起草 Issue 回复并建议标签",
        subtitle: "结合讨论进展生成回复草稿",
        prompt: `请根据「${target}」的讨论进展，帮我起草一条清晰的回复，并建议可以打哪些标签。`,
        category: "send",
      },
      {
        id: "gh-capabilities",
        title: "检查仓库维护能力与权限",
        subtitle: "查看当前已开通与缺失的 GitHub App 权限",
        prompt: `请帮我查看「${target}」当前可用的 GitHub 维护能力、哪些权限未开通以及怎么开启。`,
        category: "capabilities",
      },
    ];
  }
  if (kind === "discussion") {
    return [
      {
        id: "gh-discussion-summary",
        title: "总结讨论区核心观点",
        subtitle: "提炼主要诉求、争议点与结论",
        prompt: `请帮我总结「${target}」这个 Discussion 讨论区的核心观点和目前达成的结论。`,
        category: "history",
      },
      {
        id: "gh-discussion-reply",
        title: "起草讨论区回复",
        subtitle: "整理结构化回复供确认发送",
        prompt: `请根据「${target}」的讨论内容，帮我起草一条清晰友好的回复。`,
        category: "send",
      },
    ];
  }
  return [
    {
      id: "gh-pr-review",
      title: "审查 PR 代码改动",
      subtitle: "拉取改动文件与 diff，检查边界条件与风险",
      prompt: `请帮我查看「${target}」的 PR 代码改动文件，做一次细致的代码审查并给出具体的修改建议。`,
      category: "action",
    },
    {
      id: "gh-pr-checks",
      title: "检查 CI 状态与可合并情况",
      subtitle: "核对检查项、冲突与合并前置条件",
      prompt: `请帮我检查「${target}」的 CI 检查状态和当前可合并情况，告诉我是否还有失败项或阻塞条件。`,
      category: "capabilities",
    },
    {
      id: "gh-pr-merge-approval",
      title: "发起合并 PR 的本机审批",
      subtitle: "核对状态后提交本机确认，不擅自合并",
      prompt: `请先确认「${target}」的 CI 检查与可合并状态；如果一切正常，请帮我发起合并这个 PR 的本机审批请求（等我点确认后再执行）。`,
      category: "action",
    },
    {
      id: "gh-pr-summary",
      title: "总结 PR 评审进展",
      subtitle: "按要点列出结论与待处理反馈",
      prompt: `请帮我总结「${target}」最近的评审讨论进展，用 3 条要点列出当前结论和待处理问题。`,
      category: "history",
    },
  ];
}

function buildDefaultExamples(
  scope?: WorldScopeNode | null,
  platform?: WorldPlatform,
): WorldPromptExample[] {
  const effectivePlatform = platform ?? scope?.platform;
  if (effectivePlatform === "github") {
    return buildGitHubExamples(scope);
  }
  const target = resolveChatLabel(scope, effectivePlatform);
  return [
    {
      id: "default-history",
      title: "总结最近聊了什么",
      subtitle: "提炼本机或平台最近聊天要点",
      prompt: `帮我查查「${target}」刚才聊了什么，用 3 条要点总结给我。`,
      category: "history",
    },
    {
      id: "default-reopen",
      title: "给当前空间重开新对话",
      subtitle: "换一段干净上下文，旧记录保留",
      prompt: `请帮我给「${target}」重开一个全新的独立对话（先让我点一下确认）。`,
      category: "reopen",
    },
    {
      id: "default-capabilities",
      title: "查看当前可用能力",
      subtitle: "检查回复窗口、主动发送和平台动作状态",
      prompt: `请帮我看看在「${target}」里现在能用哪些能力、还有哪些未开通以及怎么开启。`,
      category: "capabilities",
    },
    {
      id: "r15-router-worker",
      title: "派生独立 Worker 直通接管",
      subtitle: "为当前空间建立独立 Worker 会话并配置直通",
      prompt: `请用 Router-Worker 模式接管「${target}」：为当前空间派生独立 Worker 会话并配置精确直通（Pass-Through）隔离处理，完成后再摘绑回落给默认 Router。`,
      category: "binding",
    },
    {
      id: "r15-cursor-unread",
      title: "按游标查未读并按需回复",
      subtitle: "增量拉取未读，无需打扰时保持静默",
      prompt: `请按「${target}」的持久化已读游标增量拉取未读消息，判断是否需要回复：若需要就按原消息精准回复并推进游标，若无需打扰请输出 NO_REPLY 保持静默并推进游标。`,
      category: "history",
    },
  ];
}

export interface WorldPlaybookCardsProps {
  scope?: WorldScopeNode | null;
  platform?: WorldPlatform;
  examples?: readonly WorldPromptExample[];
  defaultCollapsed?: boolean;
  onPrefillComposer?: (prompt: string) => void;
}

export function WorldPlaybookCards({
  scope,
  platform,
  examples,
  defaultCollapsed = false,
  onPrefillComposer,
}: WorldPlaybookCardsProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [activeId, setActiveId] = useState<string | null>(null);

  const items = useMemo<readonly WorldPromptExample[]>(() => {
    if (examples && examples.length > 0) return examples.slice(0, 8);
    if (scope?.promptExamples && scope.promptExamples.length > 0) {
      return scope.promptExamples.slice(0, 6);
    }
    return buildDefaultExamples(scope, platform ?? scope?.platform);
  }, [examples, platform, scope]);

  const handleClick = async (example: WorldPromptExample) => {
    setActiveId(example.id);
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        setActiveId((prev) => (prev === example.id ? null : prev));
      }, 2_000);
    }
    if (onPrefillComposer) {
      onPrefillComposer(example.prompt);
      toastSuccess("已填入聊天输入框");
      return;
    }
    await copyWorldText(example.prompt);
    toastSuccess("已复制指令");
  };

  return (
    <RuledSection
      title="快捷指令"
      count={items.length}
      level={3}
      info={
        onPrefillComposer
          ? "点击任意一行直接填入聊天输入框，按回车即可让 AI 执行。"
          : "点击任意一行复制自然语言指令，粘贴到聊天框即可让 AI 执行。"
      }
      actions={
        <TextAction onClick={() => setCollapsed((v) => !v)}>
          {collapsed ? "展开" : "收起"}
        </TextAction>
      }
    >
      {!collapsed && (
        <div className="-mx-3 divide-y divide-line-muted">
          {items.map((item) => {
            const justClicked = activeId === item.id;
            const tag = justClicked
              ? onPrefillComposer
                ? "已填入"
                : "已复制"
              : (CATEGORY_LABEL[item.category] ?? "指令");
            return (
              <ListRow
                key={item.id}
                title={item.title}
                meta={tag}
                onClick={() => void handleClick(item)}
              />
            );
          })}
        </div>
      )}
    </RuledSection>
  );
}
