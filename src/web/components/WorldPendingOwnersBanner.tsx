/**
 * First-Message One-Click Owner Claim Strip ("待认主"):
 * Renders only when pending owner claims or a recent confirmation banner exist.
 */
import { useState } from "react";
import {
  Button,
  Dot,
  ListRow,
  RuledSection,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldPendingOwnerClaim } from "../../shared/vocabulary.js";
import { claimWorldFirstOwner, type ClaimWorldFirstOwnerResponse } from "../api";
import { friendlyWorldError } from "../api-meta";

function formatPendingOwnerSender(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (label) {
    return label.startsWith("@") ? label : `@${label}`;
  }
  return claim.senderId;
}

export interface WorldPendingOwnersBannerProps {
  pendingOwners: readonly WorldPendingOwnerClaim[];
  busy: boolean;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldPendingOwnersBanner({
  pendingOwners,
  busy,
  onClaimFirstOwner,
  onOpenSession,
  onRefresh,
}: WorldPendingOwnersBannerProps) {
  const [claimingOwnerKey, setClaimingOwnerKey] = useState<string | null>(null);
  const [claimSuccessBanner, setClaimSuccessBanner] = useState<{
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
        `已确认 ${senderDisplay} 为 ${claim.botLabel} 的可信主人`;
      setClaimSuccessBanner({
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
    <div className="space-y-2">
      {claimSuccessBanner && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2 text-xs">
          <span className="flex min-w-0 items-center gap-2 text-fg">
            <Dot tone="success" />
            <span className="truncate">{claimSuccessBanner.summary}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {claimSuccessBanner.sessionId && onOpenSession && (
              <TextAction onClick={() => onOpenSession(claimSuccessBanner.sessionId!)}>
                打开私聊
              </TextAction>
            )}
            <TextAction onClick={() => setClaimSuccessBanner(null)}>关闭</TextAction>
          </span>
        </div>
      )}

      {pendingOwners.length > 0 && (
        <RuledSection
          title="待确认认主"
          count={pendingOwners.length}
          level={3}
          info="首次给机器人发消息的人，确认后将设为本机可信主人并自动开启私聊。"
        >
          <div className="divide-y divide-line-muted">
            {pendingOwners.map((claim) => {
              const claimKey = `${claim.platform}:${claim.botId}:${claim.senderId}`;
              const senderDisplay = formatPendingOwnerSender(claim);
              const isClaiming = claimingOwnerKey === claimKey;
              return (
                <ListRow
                  key={claimKey}
                  leading={<Dot tone="attention" />}
                  title={`${senderDisplay} → ${claim.botLabel}`}
                  description={claim.firstMessagePreview}
                  meta={claim.platformLabel}
                  trailing={
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy || isClaiming}
                      onClick={() => void handleClaimOwner(claim)}
                    >
                      {isClaiming ? "确认中…" : "确认认主"}
                    </Button>
                  }
                />
              );
            })}
          </div>
        </RuledSection>
      )}
    </div>
  );
}
