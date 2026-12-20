/**
 * Post-approval execution outcome banner rendered inside `WorldApprovalModal`.
 */
import { Badge, Button } from "@prismshadow/penguin-ui";
import type {
  WorldApprovalDeliveryResult,
  WorldApprovalKind,
} from "../../shared/vocabulary.js";

export interface ApprovedResultNotice {
  kind?: WorldApprovalKind;
  applied?: boolean;
  title: string;
  summary: string;
  mergedSha?: string;
  permissionHint?: string;
  newSessionId?: string;
  deliveryResults?: WorldApprovalDeliveryResult[];
}

export interface ApprovalResultBannerProps {
  result: ApprovedResultNotice;
  onDismiss?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onCloseModal: () => void;
}

export function ApprovalResultBanner({
  result,
  onDismiss,
  onOpenSession,
  onCloseModal,
}: ApprovalResultBannerProps) {
  const isFailure = result.applied === false;

  return (
    <div
      className={`space-y-2.5 rounded-xl border p-3 ${
        isFailure
          ? "border-red-500/40 bg-red-500/10"
          : "border-emerald-500/40 bg-emerald-500/10"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div
            className={`text-sm font-semibold ${
              isFailure
                ? "text-red-700 dark:text-red-300"
                : "text-emerald-700 dark:text-emerald-300"
            }`}
          >
            {isFailure ? "❌ 已批准，但执行失败" : "✅ 操作已批准生效"}
          </div>
          <div className="text-xs font-medium text-fg">{result.title}</div>
          <div className="break-words text-xs leading-relaxed text-fg-subtle">{result.summary}</div>
          {result.mergedSha && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-fg">
              <Badge tone="success" size="sm">
                合并提交 SHA
              </Badge>
              <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
                {result.mergedSha}
              </code>
            </div>
          )}
          {result.permissionHint && (
            <div className="mt-1.5 rounded-lg border border-amber-500/40 bg-surface/90 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg">
              <span className="font-medium text-amber-700 dark:text-amber-300">
                GitHub App 权限提示：
              </span>
              {result.permissionHint}
            </div>
          )}
          {result.deliveryResults && result.deliveryResults.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {result.deliveryResults.map((item) => (
                <div
                  key={item.scopeKey}
                  className="flex flex-wrap items-start gap-1.5 rounded-md border border-line/60 bg-surface/80 px-2 py-1 text-[11px]"
                >
                  <Badge tone={item.delivered ? "success" : "attention"} size="sm">
                    {item.delivered ? "✅ 已通知进群" : "⚠️ 未发进群通知"}
                  </Badge>
                  <span className="font-medium text-fg">「{item.chatLabel}」</span>
                  {!item.delivered && item.reason && (
                    <span className="text-fg-muted">{item.reason}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={() => onDismiss?.()}>
          继续留在这里
        </Button>
        {result.newSessionId && onOpenSession && (
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              onOpenSession(result.newSessionId!);
              onDismiss?.();
              onCloseModal();
            }}
          >
            打开新会话 →
          </Button>
        )}
      </div>
    </div>
  );
}
