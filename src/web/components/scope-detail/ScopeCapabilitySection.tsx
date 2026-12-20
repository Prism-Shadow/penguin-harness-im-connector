/**
 * Scope Capability Matrix & Live Connection Probe Section:
 * - Plain-Chinese capability summary pills, active vs passive distinction, pass-through hint,
 *   persisted cursor watermark, compatibility notice, capability matrix, live probe diagnostic card,
 *   and collapsible developer details.
 */
import { Badge, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldCursorRecord,
  WorldDiagnosticResult,
  WorldScopeCapabilityItem,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { COMPATIBILITY_BADGE_META } from "../../api-meta";
import { WorldDiagnosticCard } from "../WorldDiagnosticCard";
import { PASS_THROUGH_TOOLTIP } from "./scope-helpers";

/** Formats a capability reply-window TTL duration in milliseconds. */
function formatCapabilityTtl(ttlMs?: number): string | null {
  if (!ttlMs || ttlMs <= 0) return null;
  if (ttlMs >= 3_600_000) {
    return `回复窗口 ${Math.round((ttlMs / 3_600_000) * 10) / 10} 小时`;
  }
  if (ttlMs >= 60_000) return `回复窗口 ${Math.round(ttlMs / 60_000)} 分钟`;
  return `回复窗口 ${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
}

const CAPABILITY_STATUS_META: Readonly<
  Record<
    WorldScopeCapabilityItem["status"],
    { badge: string; prefix: string; tone: "success" | "attention" | "neutral" }
  >
> = {
  allowed: { badge: "✅ 可用", prefix: "✅", tone: "success" },
  locked: { badge: "🔒 未开通", prefix: "🔒", tone: "attention" },
  unsupported: { badge: "⛔ 平台不支持", prefix: "⛔", tone: "neutral" },
};

/** Formats the status badge text for a capability matrix item, ensuring a leading icon. */
function formatCapabilityStatusLabel(item: WorldScopeCapabilityItem): string {
  const meta = CAPABILITY_STATUS_META[item.status];
  if (!item.statusLabel) return meta.badge;
  return /^[✅🔒⛔]/.test(item.statusLabel) ? item.statusLabel : `${meta.prefix} ${item.statusLabel}`;
}

/** Renders a single capability matrix entry with status badge, TTL window, and unlock hint. */
function CapabilityMatrixRow({ item }: { item: WorldScopeCapabilityItem }) {
  const meta = CAPABILITY_STATUS_META[item.status];
  const ttlLabel = formatCapabilityTtl(item.ttlMs);
  const isApprovalGatedMerge = item.key === "github.pr.merge";

  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-line/60 bg-surface px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="break-words font-medium text-fg">{item.label}</span>
          {item.category === "platform" && (
            <Badge tone="info" size="sm">
              平台专属
            </Badge>
          )}
          {isApprovalGatedMerge && (
            <Badge tone="attention" size="sm">
              需本机审批
            </Badge>
          )}
          {ttlLabel && (
            <Badge tone="neutral" size="sm">
              {ttlLabel}
            </Badge>
          )}
        </div>
        <span className="shrink-0">
          <Badge tone={meta.tone} size="sm">
            {formatCapabilityStatusLabel(item)}
          </Badge>
        </span>
      </div>
      {item.reason && (
        <div className="mt-1 break-words text-[11px] leading-relaxed text-fg-muted">
          {item.reason}
        </div>
      )}
      {item.unlockHint && (item.status === "locked" || item.status === "unsupported") && (
        <div className="mt-1 break-words text-[11px] leading-relaxed text-accent">
          {item.status === "locked" ? "怎么开启：" : "提示："}
          {item.unlockHint}
        </div>
      )}
    </div>
  );
}

/** Props for `ScopeCapabilitySection`. */
export interface ScopeCapabilitySectionProps {
  selectedScope: WorldScopeNode;
  historyCount: number;
  selectedPassThrough: boolean;
  selectedCursors: readonly WorldCursorRecord[];
  activeBot: WorldBotInfo | null;
  activeDiagnostic: WorldDiagnosticResult | null;
  testingActiveBot: boolean;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
}

/** Displays scope capability pills, cursor watermarks, capability matrix, and live bot diagnostic card. */
export function ScopeCapabilitySection({
  selectedScope,
  historyCount,
  selectedPassThrough,
  selectedCursors,
  activeBot,
  activeDiagnostic,
  testingActiveBot,
  onTestBot,
}: ScopeCapabilitySectionProps) {
  const matrix = selectedScope.capabilityMatrix ?? [];

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-1.5">
        <Badge tone={selectedScope.capabilities.observeAll ? "info" : "neutral"} size="sm">
          {selectedScope.capabilities.observeAll ? "群里每句都会看" : "仅被 @ 时回复"}
        </Badge>
        <Badge tone={selectedScope.capabilities.proactiveSend ? "success" : "neutral"} size="sm">
          {selectedScope.capabilities.proactiveSend ? "支持主动发消息" : "支持回复原消息"}
        </Badge>
        <Badge tone={selectedScope.capabilities.localHistoryEnabled ? "info" : "neutral"} size="sm">
          {selectedScope.capabilities.localHistoryEnabled
            ? `本机记录已开（${historyCount} 条）`
            : "本机记录未开（保护隐私）"}
        </Badge>
        {selectedScope.compatibility && (
          <Badge tone={COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].tone} size="sm">
            {COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].label}
          </Badge>
        )}
      </div>

      <div className="space-y-1 rounded-lg border border-line/60 bg-surface-subtle/35 px-2.5 py-2 text-[11px] leading-relaxed text-fg-subtle">
        <div>
          <span className="font-medium text-fg">主动看/发（无需绑定，随时按需操作）：</span>
          随时直接读取历史、发消息或执行平台动作，不受绑定规则和收发脚本拦截。
        </div>
        <div>
          <span className="font-medium text-fg">被动收/发（通过绑定挂在对话两端，可挂脚本）：</span>
          按绑定规则自动接收消息进 AI、自动把回复原路发回，可在进 AI 前和发出前分别挂过滤脚本。
        </div>
      </div>

      {selectedPassThrough && (
        <div className="rounded-lg border border-accent/30 bg-accent/6 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
          🎯 精确直通 (Pass-Through)：{PASS_THROUGH_TOOLTIP}。
        </div>
      )}

      {selectedCursors.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/60 bg-surface-subtle/35 px-2.5 py-1.5 text-[11px] text-fg-muted">
          <span className="font-medium text-fg-subtle">已读游标：</span>
          {selectedCursors.map((cursor) => (
            <span
              key={`${cursor.consumer}:${cursor.scopeKey}`}
              className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg"
              title={`最近更新：${cursor.updatedAt}`}
            >
              {cursor.consumer} #{cursor.cursorSeq}
            </span>
          ))}
        </div>
      )}

      {selectedScope.compatibility && selectedScope.compatibility.status !== "compatible" && (
        <Notice tone={selectedScope.compatibility.status === "incompatible" ? "danger" : "attention"}>
          <div className="space-y-0.5 text-xs">
            <div className="font-medium">
              {COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].label}：
              {selectedScope.compatibility.reason}
            </div>
            {selectedScope.compatibility.warnings.length > 1 && (
              <div className="text-[11px] opacity-90">
                {selectedScope.compatibility.warnings.slice(1).join("；")}
              </div>
            )}
          </div>
        </Notice>
      )}

      {matrix.length > 0 && (
        <div className="space-y-2 overflow-hidden rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-xs font-semibold text-fg">
              {selectedScope.platform === "github"
                ? "当前代码仓讨论能做什么 / 不能做什么"
                : "这个群现在能做什么 / 不能做什么"}
            </span>
            <span className="text-[11px] text-fg-muted">
              {matrix.filter((c) => c.status === "allowed").length} 项可用 ·{" "}
              {matrix.filter((c) => c.status === "locked").length} 项未开通
            </span>
          </div>
          <div className="space-y-1.5">
            {matrix.map((item) => (
              <CapabilityMatrixRow key={item.key} item={item} />
            ))}
          </div>
        </div>
      )}

      {activeBot && (
        <WorldDiagnosticCard
          botLabel={activeBot.label}
          botStatusLabel={activeBot.statusLabel}
          diagnostic={activeDiagnostic}
          testing={testingActiveBot}
          onRunTest={() => void onTestBot(activeBot)}
        />
      )}

      <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-1.5 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none font-medium text-fg-subtle">开发者详情</summary>
        <div className="mt-1.5 space-y-0.5 font-mono">
          <div>scopeKey: {selectedScope.scopeKey}</div>
          <div>botId: {selectedScope.botId}</div>
          <div>platform: {selectedScope.platform}</div>
        </div>
      </details>
    </div>
  );
}
