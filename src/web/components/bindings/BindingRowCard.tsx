/**
 * Single Binding Row Card rendered inside `WorldBindingsView`:
 * Inline display-name rename, isolation/filter/delivery badges, wakeup/back/emit
 * segmented controls, decoupled proactive-tool & desktop broadcast switches,
 * split/markdown/retainHistory mini switches, and collapsible technical details.
 */
import { useState } from "react";
import {
  Badge,
  Button,
  Input,
  Notice,
  Segmented,
  Switch,
} from "@prismshadow/penguin-ui";
import type {
  WorldBackMode,
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldEmitMode,
  WorldPlatform,
  WorldScopeIsolationInfo,
} from "../../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../../api";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
  getGitHubResourceBadgeMeta,
} from "../../api-meta";

type InboundTriggerChoice = "observe" | "mention" | "all";

export const BINDING_PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub 代码仓",
};

const TRIGGER_HELP: Readonly<Record<InboundTriggerChoice, string>> = {
  observe: "群里消息只看不插嘴；开启「保存本机记录」后会静默留存群聊背景，等你随时来问。",
  mention: "推荐：群里有人 @ 机器人才自动回复；若平台开通了全量消息且开启本机记录，普通群消息仍会静默留存。",
  all: "群里每一句话都会自动唤醒 AI 回复，适合 1 对 1 私聊或专属小群。",
};

const BACK_HELP: Readonly<Record<WorldBackMode, string>> = {
  off: "群消息触发的回答只留在电脑对话里，不自动发回群里。",
  reply: "推荐：引用群友原消息回复，仅针对群里发来的消息，不影响你在电脑里自己和 AI 聊天。",
  send: "把群消息触发的回答作为一条新消息发到群里（不会自动发你电脑端私聊，除非下方开启「播报模式」）。",
};

const EMIT_HELP: Readonly<Record<WorldEmitMode, string>> = {
  final: "等 AI 彻底想好、写完完整回答再一次发出去（最省心）。",
  each: "AI 每思考出一段就立刻发一条，适合长任务实时播报。",
};

function triggerChoiceOf(b: WorldBindingRecord): InboundTriggerChoice {
  if (b.observe && b.on === "off") return "observe";
  if (b.on === "all") return "all";
  return "mention";
}

function resolveBindingIsolation(
  b: WorldBindingRecord,
  allBindings: readonly WorldBindingRecord[],
): WorldScopeIsolationInfo {
  if (b.isolation) return b.isolation;
  const peers = allBindings.filter(
    (other) => other.scopeKey !== b.scopeKey && other.sessionId === b.sessionId,
  );
  if (peers.length > 0) {
    const seen = new Set<string>();
    const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
    for (const p of peers) {
      if (seen.has(p.scopeKey)) continue;
      seen.add(p.scopeKey);
      sharedWith.push({
        scopeKey: p.scopeKey,
        chatLabel: p.chatLabel,
        ...(p.topicLabel ? { topicLabel: p.topicLabel } : {}),
        platformLabel: BINDING_PLATFORM_LABELS[p.platform] ?? p.platform,
      });
    }
    return {
      mode: "shared",
      label: `与 ${sharedWith.length} 个群共享上下文`,
      summary: "共享后两边互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立对话（不串群）",
    summary: "这个群拥有独立 AI 记忆，不与其他群串台。",
    sharedWith: [],
  };
}

function MiniSwitchRow({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex min-w-[180px] flex-1 items-center justify-between gap-3 rounded-lg border border-line/60 bg-surface-subtle/40 px-3 py-2">
      <span className="min-w-0 text-[11px] leading-snug text-fg">{label}</span>
      <div className="shrink-0">
        <Switch checked={checked} disabled={disabled} onChange={onChange} />
      </div>
    </div>
  );
}

export interface BindingRowCardProps {
  binding: WorldBindingRecord;
  allBindings: readonly WorldBindingRecord[];
  latestDelivery?: WorldDeliveryRecord;
  boundTitle: string;
  busy: boolean;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onOpenSession?: (sessionId: string) => void;
}

export function BindingRowCard({
  binding: b,
  allBindings,
  latestDelivery,
  boundTitle,
  busy,
  onPatchBinding,
  onDeleteBinding,
  onSplitIndependent,
  onOpenSession,
}: BindingRowCardProps) {
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(b.chatLabel);

  const triggerChoice = triggerChoiceOf(b);
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = b.compatibility;
  const isolation = resolveBindingIsolation(b, allBindings);
  const sharedNames = isolation.sharedWith
    .slice(0, 2)
    .map((p) => p.chatLabel)
    .join("、");
  const sharedBadgeText =
    isolation.sharedWith.length > 0
      ? `🔗 与「${sharedNames}${isolation.sharedWith.length > 2 ? ` 等 ${isolation.sharedWith.length} 个群` : ""}」共享上下文`
      : "🔗 共享上下文";
  const ghBadge = b.platform === "github" ? getGitHubResourceBadgeMeta(b.scopeKey) : null;

  const handleSaveRename = async () => {
    const nextLabel = renameDraft.trim();
    if (!nextLabel) {
      setRenaming(false);
      return;
    }
    await onPatchBinding(b.name, { chatLabel: nextLabel });
    setRenaming(false);
  };

  const handleTriggerChange = (choice: InboundTriggerChoice) => {
    if (choice === "observe") {
      void onPatchBinding(b.name, { on: "off", observe: true });
    } else if (choice === "mention") {
      void onPatchBinding(b.name, { on: "mention", observe: false });
    } else {
      void onPatchBinding(b.name, { on: "all", observe: true });
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge tone={b.platform === "github" ? "neutral" : "info"} size="sm">
            {BINDING_PLATFORM_LABELS[b.platform]}
          </Badge>
          {renaming ? (
            <div className="flex items-center gap-1">
              <Input
                aria-label="修改显示备注名"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleSaveRename();
                  if (e.key === "Escape") setRenaming(false);
                }}
                className="h-6 w-32 text-xs"
              />
              <Button
                variant="primary"
                size="sm"
                disabled={busy || renameDraft.trim() === ""}
                onClick={() => void handleSaveRename()}
              >
                保存
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setRenaming(false)}>
                取消
              </Button>
            </div>
          ) : (
            <>
              <span className="truncate text-xs font-semibold text-fg">
                {b.chatLabel}
                {b.topicLabel ? ` / ${b.topicLabel}` : ""}
              </span>
              <button
                type="button"
                className="text-[11px] text-fg-muted underline-offset-2 hover:text-fg hover:underline"
                onClick={() => {
                  setRenameDraft(b.chatLabel);
                  setRenaming(true);
                }}
              >
                改备注
              </button>
            </>
          )}
          {ghBadge ? (
            <Badge tone={ghBadge.tone} size="sm">
              {ghBadge.label}
            </Badge>
          ) : (
            <Badge tone="neutral" size="sm">
              {b.chatKind === "private" ? "私聊" : "群聊"}
            </Badge>
          )}
          <Badge tone={isolation.mode === "shared" ? "attention" : "success"} size="sm">
            {isolation.mode === "shared" ? sharedBadgeText : "🔒 独立对话（不串群）"}
          </Badge>
          {b.isPassThrough && (
            <span title="精确绑定优先于账号级 Router 默认会话，摘绑后自动回落">
              <Badge tone="info" size="sm">
                🎯 精确直通 (Pass-Through)
              </Badge>
            </span>
          )}
          {b.inboundFilter && (
            <Badge tone="info" size="sm">
              被动接收脚本：{b.inboundFilter}
            </Badge>
          )}
          {b.outboundFilter && (
            <Badge tone="attention" size="sm">
              被动发送脚本：{b.outboundFilter}
            </Badge>
          )}
          {compat && (
            <Badge tone={COMPATIBILITY_BADGE_META[compat.status].tone} size="sm">
              {COMPATIBILITY_BADGE_META[compat.status].label}
            </Badge>
          )}
          {deliveryMeta && (
            <Badge tone={deliveryMeta.tone} size="sm">
              {deliveryMeta.label}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenSession && (
            <Button variant="secondary" size="sm" onClick={() => onOpenSession(b.sessionId)}>
              打开对话 →
            </Button>
          )}
          <Switch
            checked={b.enabled}
            disabled={busy}
            onChange={(enabled) => void onPatchBinding(b.name, { enabled })}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void onDeleteBinding(b.name)}
          >
            移除
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
        <span>
          绑定对话：<span className="font-medium text-fg-subtle">{boundTitle}</span>
        </span>
        {isolation.mode === "shared" && onSplitIndependent && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void onSplitIndependent(b.scopeKey)}
          >
            拆成独立对话
          </Button>
        )}
      </div>

      {isolation.mode === "shared" && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          {isolation.summary || "共享后这些群互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。"}
        </div>
      )}

      {b.isPassThrough && (
        <div className="rounded-lg border border-accent/30 bg-accent/6 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          🎯 精确直通：精确绑定优先于账号级 Router 默认会话，摘绑后自动回落。
        </div>
      )}

      {compat && compat.status !== "compatible" && (
        <Notice tone={compat.status === "incompatible" ? "danger" : "attention"}>
          <span className="text-xs">{compat.reason}</span>
        </Notice>
      )}

      {latestDelivery && deliveryMeta && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-1.5 text-[11px] text-fg-subtle">
          <Badge tone={deliveryMeta.tone} size="sm">
            {deliveryMeta.label}
          </Badge>
          <span>{latestDelivery.reason || deliveryMeta.hint}</span>
        </div>
      )}

      <div className="space-y-1">
        <div className="text-[11px] font-medium text-fg">群里来消息时，何时唤醒 AI</div>
        <Segmented<InboundTriggerChoice>
          cols={3}
          value={triggerChoice}
          onChange={handleTriggerChange}
          options={[
            { value: "observe", label: "仅旁听" },
            { value: "mention", label: "被 @ 才回复" },
            { value: "all", label: "每句都回复" },
          ]}
        />
        <div className="text-[11px] text-fg-muted">{TRIGGER_HELP[triggerChoice]}</div>
      </div>

      <div className="space-y-1">
        <div className="text-[11px] font-medium text-fg">群友找它时，回复怎么发回群里</div>
        <Segmented<WorldBackMode>
          cols={3}
          value={b.back}
          onChange={(back) => void onPatchBinding(b.name, { back })}
          options={[
            { value: "off", label: "不自动发" },
            { value: "reply", label: "回复原消息" },
            { value: "send", label: "发新消息到群里" },
          ]}
        />
        <div className="text-[11px] text-fg-muted">{BACK_HELP[b.back]}</div>
      </div>

      <div className="space-y-2 rounded-lg border border-line/60 bg-surface-subtle/35 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-fg">允许 AI 按你的指令主动发群消息</div>
            <div className="text-[10.5px] leading-snug text-fg-muted">
              你在电脑里明确说「帮我往群里发一句…」时才发送，平时私聊 AI 绝不发进群。
            </div>
          </div>
          <Switch
            checked={b.allowProactiveTool !== false}
            disabled={busy}
            onChange={(allowProactiveTool) => void onPatchBinding(b.name, { allowProactiveTool })}
          />
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line/50 pt-2">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-fg">电脑端对话自动同步进群（播报模式）</div>
            <div className="text-[10.5px] leading-snug text-fg-muted">
              默认关闭防误发；开启后，你在左侧电脑直接跟 AI 聊的每一句回复都会自动发到该群。
            </div>
          </div>
          <Switch
            checked={b.syncDesktopOutput === true}
            disabled={busy}
            onChange={(syncDesktopOutput) => void onPatchBinding(b.name, { syncDesktopOutput })}
          />
        </div>
        {b.syncDesktopOutput === true && (
          <Notice tone="attention">
            <span className="text-[11px]">
              播报模式已开启：你在电脑主聊天窗里直接与 AI 的对话回复也会自动发进「{b.chatLabel}」。
            </span>
          </Notice>
        )}
      </div>

      <div className="space-y-1">
        <div className="text-[11px] font-medium text-fg">发送节奏</div>
        <Segmented<WorldEmitMode>
          cols={2}
          value={b.emit}
          onChange={(emit) => void onPatchBinding(b.name, { emit })}
          options={[
            { value: "final", label: "想好再一次发" },
            { value: "each", label: "边想边发" },
          ]}
        />
        <div className="text-[11px] text-fg-muted">{EMIT_HELP[b.emit]}</div>
      </div>

      <div className="flex flex-wrap gap-2 pt-0.5">
        <MiniSwitchRow
          label="每行拆成一条"
          checked={b.split}
          disabled={busy}
          onChange={(split) => void onPatchBinding(b.name, { split })}
        />
        <MiniSwitchRow
          label="漂亮排版 (Markdown)"
          checked={b.markdown}
          disabled={busy}
          onChange={(markdown) => void onPatchBinding(b.name, { markdown })}
        />
        <MiniSwitchRow
          label="保存本机记录"
          checked={b.retainHistory}
          disabled={busy}
          onChange={(retainHistory) => void onPatchBinding(b.name, { retainHistory })}
        />
      </div>

      <details className="rounded-lg border border-line/50 bg-surface-subtle/30 px-2.5 py-1 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none">技术详情</summary>
        <div className="mt-1 space-y-0.5 font-mono">
          <div>binding: {b.name}</div>
          <div>scopeKey: {b.scopeKey}</div>
          <div>sessionId: {b.sessionId}</div>
        </div>
      </details>
    </div>
  );
}
