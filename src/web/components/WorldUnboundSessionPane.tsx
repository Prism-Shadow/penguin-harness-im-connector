/**
 * Dedicated right-pane view for `WorldSimpleView` when the active chat session
 * has no external IM binding yet — lets the user 1-click bind a discovered chat
 * to the current session, or ask AI to connect/bind/send, while keeping the full
 * bot & scope tree browsable on the left.
 */
import { useState } from "react";
import {
  Button,
  Dot,
  EntityHeader,
  ListRow,
  RuledSection,
  SearchInput,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldOverviewResponse, WorldScopeNode } from "../../shared/vocabulary.js";
import type { CreateWorldBindingPayload } from "../api";
import { friendlyWorldError } from "../api-meta";
import { selectRecommendedUnboundScopes } from "../hooks/workspace-helpers";
import { WorldChatComposer } from "./WorldChatComposer";
import { WorldIntentIcon, WorldPlatformIcon } from "./WorldPlatformIcon";
import type { SimpleChatIntent, SimpleIntentInspiration } from "./WorldSimpleIntents";

const UNBOUND_INTENTS: readonly SimpleChatIntent[] = [
  {
    id: "unbound-onboard",
    icon: "plug",
    title: "接入新平台并连到当前对话",
    example: "让 AI 一步步带你连上飞书、Telegram、Discord、QQ、微信或 GitHub",
    prompt:
      "帮我接入一个新的聊天机器人或代码仓库（支持飞书、Telegram、Discord、QQ、微信、GitHub），接入后绑定到当前这个对话。请先问我想接哪个平台。",
    inspirations: [
      { label: "接入飞书工作群", prompt: "帮我接入一个飞书机器人，连好后把我的工作群绑定到当前对话，默认 @ 才回复。" },
      { label: "接入 Telegram 私聊", prompt: "帮我接入一个 Telegram 机器人，并把我的手机私聊绑定到当前对话，方便在手机上指挥你。" },
      { label: "接入 GitHub 仓库", prompt: "帮我接入一个 GitHub 代码仓库，让我可以在当前对话里审查 PR、看 CI 状态。" },
    ],
  },
  {
    id: "unbound-bind-existing",
    icon: "sliders",
    title: "把已接入的群聊绑定到当前对话",
    example: "列出已经在线的机器人和群，按你的要求绑定并设好触发方式",
    prompt:
      "请先列出目前已经在线但还没绑定的群聊或私聊，等我选好后再帮我绑定到当前这个对话，默认设置为有人 @ 时回复。",
    inspirations: [
      { label: "只看未绑定的群", prompt: "帮我列出目前还没绑定对话的群聊和私聊，我选一个连到当前对话。" },
      { label: "绑定并设为仅 @ 回复", prompt: "我想把一个已接入的工作群绑定到当前对话，设置为仅 @ 回复，请先问我是哪个群。" },
    ],
  },
  {
    id: "unbound-send-once",
    icon: "bubbleLines",
    title: "不绑定，直接代发消息到指定群",
    example: "把当前对话里的结论或通知起草好，确认后再发到任意已接入的群",
    prompt:
      "请先总结我们当前对话的要点，起草一段适合发到群里的简短消息给我确认；我确认并指定目标群后再发送。",
    inspirations: [
      { label: "汇总并起草通知", prompt: "请把当前对话的结论整理成 3 条要点草稿，我确认后再发到我指定的群。" },
      { label: "查看可发送的群列表", prompt: "帮我列出当前所有已接入且支持主动发消息的群聊，我想挑一个发条通知。" },
    ],
  },
];

export interface WorldUnboundSessionPaneProps {
  overview: WorldOverviewResponse;
  currentSessionId: string;
  isNarrow: boolean;
  draft: string;
  onDraftChange: (next: string) => void;
  focusToken: number;
  inspirations: readonly SimpleIntentInspiration[];
  onPickInspiration: (prompt: string) => void;
  onFillIntent: (prompt: string, inspirations?: readonly SimpleIntentInspiration[]) => void;
  onSendDraft: () => Promise<void>;
  chatSending: boolean;
  lastSentNote?: string | null;
  lastSentSessionId?: string | null;
  onOpenSession?: (sessionId: string) => void;
  onBindSession?: (payload: CreateWorldBindingPayload) => Promise<void>;
  onSelectBoundScope: (scopeKey: string) => void;
  onBackToList: () => void;
  onOpenAdvanced: () => void;
}

export function WorldUnboundSessionPane({
  overview,
  currentSessionId,
  isNarrow,
  draft,
  onDraftChange,
  focusToken,
  inspirations,
  onPickInspiration,
  onFillIntent,
  onSendDraft,
  chatSending,
  lastSentNote,
  lastSentSessionId,
  onOpenSession,
  onBindSession,
  onSelectBoundScope,
  onBackToList,
  onOpenAdvanced,
}: WorldUnboundSessionPaneProps) {
  const [bindingScopeKey, setBindingScopeKey] = useState<string | null>(null);
  const [showAllUnbound, setShowAllUnbound] = useState(false);
  const [unboundQuery, setUnboundQuery] = useState("");

  const onlinePlatforms = new Set(
    overview.bots
      .filter((b) => b.transportState === "connected" || b.state === "connected")
      .map((b) => b.platform),
  );
  const allRecommended = selectRecommendedUnboundScopes(overview);
  const visibleUnbound = showAllUnbound
    ? selectRecommendedUnboundScopes(overview, unboundQuery)
    : allRecommended.slice(0, 3);

  const handleQuickBind = async (scope: WorldScopeNode) => {
    if (!onBindSession || !currentSessionId) return;
    setBindingScopeKey(scope.scopeKey);
    try {
      await onBindSession({
        scopeKey: scope.scopeKey,
        sessionId: currentSessionId,
        botId: scope.botId,
        platform: scope.platform,
        chatKind: scope.chatKind,
        chatLabel: scope.chatLabel,
        ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
        on: scope.capabilities.observeAll ? "all" : "mention",
        observe: false,
        back: scope.capabilities.proactiveSend ? "send" : "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: scope.capabilities.localHistoryEnabled,
      });
      toastSuccess(`已将「${scope.chatLabel}」绑定到当前对话`);
      onSelectBoundScope(scope.scopeKey);
    } catch (err) {
      toastError(friendlyWorldError(err, "绑定失败，请稍后重试。"));
    } finally {
      setBindingScopeKey(null);
    }
  };

  return (
    <div className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
      <div className="flex min-h-full flex-col gap-5">
        {isNarrow && (
          <div className="-mb-2 border-b border-line pb-2 text-xs">
            <TextAction onClick={onBackToList}>← 返回列表</TextAction>
          </div>
        )}

        <EntityHeader
          name="当前对话未绑定远程控制"
          level={2}
          meta={
            <>
              <Dot tone={onlinePlatforms.size > 0 ? "success" : "neutral"} />
              <span>
                {onlinePlatforms.size > 0
                  ? `${onlinePlatforms.size} 个平台在线 · 可绑定下方群聊，或在左侧查看其他群`
                  : "可让 AI 接入平台并绑定到当前对话"}
              </span>
            </>
          }
        />

        {onBindSession && allRecommended.length > 0 && (
          <RuledSection
            title="快速绑定到当前对话"
            count={allRecommended.length}
            level={3}
            actions={
              allRecommended.length > 3 ? (
                <TextAction
                  onClick={() => {
                    setShowAllUnbound((prev) => !prev);
                    if (showAllUnbound) setUnboundQuery("");
                  }}
                >
                  {showAllUnbound ? "收起" : `展开全部 (${allRecommended.length})`}
                </TextAction>
              ) : undefined
            }
          >
            {showAllUnbound && (
              <div className="mb-2">
                <SearchInput
                  variant="panel"
                  size="sm"
                  icon
                  value={unboundQuery}
                  onChange={setUnboundQuery}
                  placeholder="搜索未绑定群聊或平台…"
                  aria-label="搜索未绑定群聊"
                />
              </div>
            )}
            <div className="divide-y divide-line-muted">
              {visibleUnbound.length === 0 ? (
                <div className="py-3 text-center text-xs text-fg-muted">没有匹配的未绑定群聊</div>
              ) : (
                visibleUnbound.map((scope) => (
                  <ListRow
                    key={scope.scopeKey}
                    leading={<WorldPlatformIcon platform={scope.platform} size={15} />}
                    title={scope.topicLabel ? `${scope.chatLabel} / ${scope.topicLabel}` : scope.chatLabel}
                    meta={scope.platformLabel}
                    trailing={
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={bindingScopeKey === scope.scopeKey}
                        onClick={() => void handleQuickBind(scope)}
                      >
                        {bindingScopeKey === scope.scopeKey ? "绑定中…" : "绑定到此对话"}
                      </Button>
                    }
                  />
                ))
              )}
            </div>
          </RuledSection>
        )}

        <RuledSection title="跟 AI 说一声" level={2}>
          <WorldChatComposer
            draft={draft}
            onDraftChange={onDraftChange}
            focusToken={focusToken}
            inspirations={inspirations}
            onPickInspiration={onPickInspiration}
            sending={chatSending}
            lastSentNote={lastSentNote}
            lastSentSessionId={lastSentSessionId}
            onOpenSession={onOpenSession}
            onSend={onSendDraft}
          />
          <div className="mt-3 divide-y divide-line-muted border-t border-line-muted">
            {UNBOUND_INTENTS.map((item) => (
              <ListRow
                key={item.id}
                leading={<WorldIntentIcon icon={item.icon} size={15} />}
                title={item.title}
                description={item.example}
                meta="填入"
                onClick={() => onFillIntent(item.prompt, item.inspirations)}
              />
            ))}
          </div>
        </RuledSection>

        <div className="mt-auto border-t border-line pt-3 text-xs">
          <TextAction onClick={onOpenAdvanced}>查看底层配置与链路排查 →</TextAction>
        </div>
      </div>
    </div>
  );
}
