/**
 * First-Message One-Click Owner Claim Banner ("👋 收到首次打招呼，确认认主").
 */
import { useState } from "react";
import { Badge, Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type { WorldPendingOwnerClaim } from "../../shared/vocabulary.js";
import { claimWorldFirstOwner, type ClaimWorldFirstOwnerResponse } from "../api";
import { friendlyWorldError } from "../api-meta";

/** Formats a first-owner claim sender's display handle or ID. */
function formatPendingOwnerSender(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (label) {
    return label.startsWith("@") ? label : `@${label}`;
  }
  return claim.senderId;
}

/** Props for `WorldPendingOwnersBanner`. */
export interface WorldPendingOwnersBannerProps {
  pendingOwners: readonly WorldPendingOwnerClaim[];
  busy: boolean;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

/** Displays pending first-message owner claim cards with one-click local confirmation. */
export function WorldPendingOwnersBanner({
  pendingOwners,
  busy,
  onClaimFirstOwner,
  onOpenSession,
  onRefresh,
}: WorldPendingOwnersBannerProps) {
  const [claimingOwnerKey, setClaimingOwnerKey] = useState<string | null>(null);
  const [claimSuccessBanner, setClaimSuccessBanner] = useState<{
    senderDisplay: string;
    botLabel: string;
    summary: string;
    sessionId?: string;
  } | null>(null);

  const handleClaimOwner = async (claim: WorldPendingOwnerClaim) => {
    const key = `${claim.platform}:${claim.botId}:${claim.senderId}`;
    setClaimingOwnerKey(key);
    const senderDisplay = formatPendingOwnerSender(claim);
    try {
      const res = onClaimFirstOwner
        ? await onClaimFirstOwner(claim)
        : await claimWorldFirstOwner({
            platform: claim.platform,
            botId: claim.botId,
            senderId: claim.senderId,
            ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
            bindPrivateChat: true,
          });
      const summary =
        res?.summary ||
        res?.message ||
        `已确认「${senderDisplay}」为「${claim.botLabel}」的本机可信主人并自动开启私聊`;
      setClaimSuccessBanner({
        senderDisplay,
        botLabel: claim.botLabel,
        summary,
        ...(res?.sessionId ? { sessionId: res.sessionId } : {}),
      });
      if (!onClaimFirstOwner) {
        toastSuccess(summary);
        await onRefresh();
      }
    } catch (err) {
      if (!onClaimFirstOwner) {
        toastError(friendlyWorldError(err, "确认认主失败，请稍后重试。"));
      }
    } finally {
      setClaimingOwnerKey(null);
    }
  };

  if (!claimSuccessBanner && pendingOwners.length === 0) {
    return null;
  }

  return (
    <>
      {claimSuccessBanner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold text-fg">✅ 已确认可信主人并开启私聊</div>
            <div className="text-[11px] leading-relaxed text-fg-subtle">
              {claimSuccessBanner.summary}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {claimSuccessBanner.sessionId && onOpenSession && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => onOpenSession(claimSuccessBanner.sessionId!)}
              >
                打开私聊对话 →
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setClaimSuccessBanner(null)}>
              知道了
            </Button>
          </div>
        </div>
      )}

      {pendingOwners.length > 0 && (
        <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-fg">👋 收到首次打招呼，确认认主</span>
              <Badge tone="attention" size="sm">
                免抄 ID · 一键认主
              </Badge>
            </div>
            {pendingOwners.length > 1 && (
              <span className="text-[11px] text-fg-muted">待确认 {pendingOwners.length} 位</span>
            )}
          </div>
          <div className="space-y-2">
            {pendingOwners.map((claim) => {
              const claimKey = `${claim.platform}:${claim.botId}:${claim.senderId}`;
              const senderDisplay = formatPendingOwnerSender(claim);
              const isClaiming = claimingOwnerKey === claimKey;
              return (
                <div
                  key={claimKey}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface p-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-xs leading-relaxed text-fg">
                      「<span className="font-semibold">{senderDisplay}</span>」刚给「
                      <span className="font-semibold">{claim.botLabel}</span>」
                      <span className="text-fg-muted">（{claim.platformLabel}）</span>
                      发了消息，确认设为本机可信主人并自动开启私聊吗？
                    </div>
                    {claim.firstMessagePreview && (
                      <div className="truncate text-[11px] text-fg-muted">
                        打招呼内容：「{claim.firstMessagePreview}」
                      </div>
                    )}
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || isClaiming}
                    onClick={() => void handleClaimOwner(claim)}
                  >
                    {isClaiming ? "正在确认…" : "确认认主并开启私聊"}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
