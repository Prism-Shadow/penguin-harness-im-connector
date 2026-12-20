/**
 * Scope Binding Editor Form / Modal for creating a new group/DM reply rule.
 */
import { useMemo, useState } from "react";
import { Button, FieldLabel, Input, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldChatKind,
  WorldOverviewResponse,
  WorldPlatform,
} from "../../../shared/vocabulary.js";
import type { CreateWorldBindingPayload } from "../../api";
import { BINDING_PLATFORM_LABELS } from "./BindingRowCard";

const PLATFORM_CHAT_ID_PLACEHOLDERS: Readonly<Record<WorldPlatform, string>> = {
  qq: "例如：3E5D8A1F...（group_openid / user_openid，留空仅限本地模拟）",
  feishu: "例如：oc_a1b2c3d4...（飞书群 chat_id，留空仅限本地模拟）",
  telegram: "例如：-1001234567890（Telegram chat_id，留空仅限本地模拟）",
  discord: "例如：123456789012345678（频道 ID，留空仅限本地模拟）",
  wechat: "例如：微信号/对端标识（留空仅限本地模拟）",
  github: "例如：SXP-Simon/world-sandbox-test（owner/repo 代码仓标识）",
};

function extractChatIdFromScopeKey(scopeKey: string): string {
  const parts = scopeKey.split("/");
  if (parts[0] === "github" && parts[2] === "repo" && parts[3] && parts[4]) {
    return `${parts[3]}/${parts[4]}`;
  }
  return parts[3] ?? "";
}

export interface BindingEditorModalProps {
  overview: WorldOverviewResponse;
  sessionId: string;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onClose: () => void;
}

export function BindingEditorModal({
  overview,
  sessionId,
  busy,
  onCreateBinding,
  onClose,
}: BindingEditorModalProps) {
  const [selectedDiscoveredKey, setSelectedDiscoveredKey] = useState("");
  const [newPlatform, setNewPlatform] = useState<WorldPlatform>("qq");
  const [newBotId, setNewBotId] = useState(overview.bots[0]?.botId ?? "");
  const [newChatKind, setNewChatKind] = useState<WorldChatKind>("group");
  const [newChatLabel, setNewChatLabel] = useState("");
  const [newChatId, setNewChatId] = useState("");
  const [newTopicLabel, setNewTopicLabel] = useState("");

  const pickableScopes = useMemo(() => {
    const map = new Map<
      string,
      {
        scopeKey: string;
        platform: WorldPlatform;
        botId: string;
        chatKind: WorldChatKind;
        chatLabel: string;
        topicLabel?: string;
        discovered: boolean;
      }
    >();
    for (const d of overview.discoveredScopes ?? []) {
      map.set(d.scopeKey, {
        scopeKey: d.scopeKey,
        platform: d.platform,
        botId: d.botId,
        chatKind: d.chatKind,
        chatLabel: d.chatLabel,
        ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
        discovered: true,
      });
    }
    for (const s of overview.scopes) {
      if (!map.has(s.scopeKey)) {
        map.set(s.scopeKey, {
          scopeKey: s.scopeKey,
          platform: s.platform,
          botId: s.botId,
          chatKind: s.chatKind,
          chatLabel: s.chatLabel,
          ...(s.topicLabel ? { topicLabel: s.topicLabel } : {}),
          discovered: Boolean(s.discovered),
        });
      }
    }
    return [...map.values()];
  }, [overview.discoveredScopes, overview.scopes]);

  const handleSelectPickableScope = (scopeKey: string) => {
    setSelectedDiscoveredKey(scopeKey);
    const chosen = pickableScopes.find((s) => s.scopeKey === scopeKey);
    if (!chosen) return;
    setNewPlatform(chosen.platform);
    setNewBotId(chosen.botId);
    setNewChatKind(chosen.chatKind);
    setNewChatLabel(chosen.chatLabel);
    setNewChatId(extractChatIdFromScopeKey(chosen.scopeKey));
    setNewTopicLabel(chosen.topicLabel ?? "");
  };

  const handleAddBinding = async () => {
    const label = newChatLabel.trim();
    const botId = newBotId.trim() || "default";
    if (!label) return;
    const topic = newTopicLabel.trim();
    const explicitChatId = newChatId.trim();
    const chatSegment = explicitChatId || label.replace(/\s+/g, "-");
    const chosenExisting = pickableScopes.find((s) => s.scopeKey === selectedDiscoveredKey);
    const scopeKey =
      chosenExisting &&
      chosenExisting.platform === newPlatform &&
      chosenExisting.botId === botId &&
      chosenExisting.chatKind === newChatKind &&
      (explicitChatId === "" ||
        explicitChatId === extractChatIdFromScopeKey(chosenExisting.scopeKey)) &&
      topic === (chosenExisting.topicLabel ?? "")
        ? chosenExisting.scopeKey
        : newPlatform === "github"
          ? topic
            ? /^\d+$/.test(topic.replace(/^#/, ""))
              ? `github/${botId}/repo/${chatSegment}/issue/${topic.replace(/^#/, "")}`
              : `github/${botId}/repo/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`
            : `github/${botId}/repo/${chatSegment}`
          : topic
            ? `${newPlatform}/${botId}/${newChatKind}/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`
            : `${newPlatform}/${botId}/${newChatKind}/${chatSegment}`;

    await onCreateBinding({
      scopeKey,
      sessionId,
      botId,
      platform: newPlatform,
      chatKind: newChatKind,
      chatLabel: label,
      ...(topic ? { topicLabel: topic } : {}),
      on: "mention",
      observe: false,
      back: newPlatform === "qq" ? "reply" : "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
    });
    onClose();
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
      <Notice tone="info">
        <span className="font-medium">不用手动查群 ID / openid：</span>
        先在手机里私聊机器人或在群里 @ 它发一句话，这个群就会自动出现在下方列表里供你点选（QQ 机器人还会自动尝试读取真实群名）。
      </Notice>

      {pickableScopes.length > 0 && (
        <div className="space-y-1">
          <FieldLabel>从已发现的群 / 私聊一键选择（推荐）</FieldLabel>
          <select
            aria-label="从已发现的群或私聊一键选择"
            value={selectedDiscoveredKey}
            onChange={(e) => handleSelectPickableScope(e.target.value)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
          >
            <option value="">-- 选择一个已有或刚发现的聊天（自动填好真实 ID）--</option>
            {pickableScopes.map((s) => {
              const shortId = extractChatIdFromScopeKey(s.scopeKey);
              return (
                <option key={s.scopeKey} value={s.scopeKey}>
                  {s.discovered ? "✨ 新发现 · " : ""}
                  [{BINDING_PLATFORM_LABELS[s.platform]}] {s.chatLabel}
                  {s.topicLabel ? ` / ${s.topicLabel}` : ""}
                  {shortId
                    ? ` (${shortId.length > 14 ? `${shortId.slice(0, 6)}…${shortId.slice(-4)}` : shortId})`
                    : ""}
                </option>
              );
            })}
          </select>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <FieldLabel>聊天软件</FieldLabel>
          <select
            value={newPlatform}
            onChange={(e) => {
              setNewPlatform(e.target.value as WorldPlatform);
              setSelectedDiscoveredKey("");
            }}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
          >
            <option value="qq">QQ</option>
            <option value="feishu">飞书</option>
            <option value="telegram">Telegram</option>
            <option value="discord">Discord</option>
            <option value="wechat">微信</option>
            <option value="github">GitHub（代码仓）</option>
          </select>
        </div>
        <div className="space-y-1">
          <FieldLabel>聊天类型</FieldLabel>
          <select
            value={newChatKind}
            onChange={(e) => {
              setNewChatKind(e.target.value as WorldChatKind);
              setSelectedDiscoveredKey("");
            }}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
          >
            <option value="group">群聊 / 频道</option>
            <option value="private">私聊</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <FieldLabel>机器人 ID</FieldLabel>
          <Input
            value={newBotId}
            onChange={(e) => {
              setNewBotId(e.target.value);
              setSelectedDiscoveredKey("");
            }}
            placeholder="例如：1906706705（App ID）"
          />
        </div>
        <div className="space-y-1">
          <FieldLabel required>显示名称（备注名，方便自己认）</FieldLabel>
          <Input
            value={newChatLabel}
            onChange={(e) => setNewChatLabel(e.target.value)}
            placeholder="例如：4 人测试群、工作沟通群"
          />
        </div>
      </div>

      <div className="space-y-1">
        <FieldLabel>平台真实群 ID / openid（选填；留空仅用于本地模拟）</FieldLabel>
        <Input
          value={newChatId}
          onChange={(e) => {
            setNewChatId(e.target.value);
            setSelectedDiscoveredKey("");
          }}
          placeholder={PLATFORM_CHAT_ID_PLACEHOLDERS[newPlatform]}
        />
        <div className="text-[11px] text-fg-muted">
          填真实群聊请优先用上方自动发现选择；只有在离线模拟或已拿到真实群 ID（如 QQ group_openid）时才需要手动填。
        </div>
      </div>

      <div className="space-y-1">
        <FieldLabel>话题 / 子线程（可选）</FieldLabel>
        <Input
          value={newTopicLabel}
          onChange={(e) => setNewTopicLabel(e.target.value)}
          placeholder="例如：发布讨论"
        />
      </div>

      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy || newChatLabel.trim() === ""}
          onClick={() => void handleAddBinding()}
        >
          保存规则
        </Button>
      </div>
    </div>
  );
}
