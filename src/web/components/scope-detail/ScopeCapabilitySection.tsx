/**
 * Scope Capability Matrix Table & Connection Probe inside Section 3 ("能力与安全"):
 * Uses Penguin native frameless `Table` (`能力` | `状态` with 6px `Dot` | `说明/操作`).
 * Zero card-in-card nesting, zero marketing prose.
 */
import {
  Button,
  Dot,
  Notice,
  RuledSection,
  SettingRow,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldCursorRecord,
  WorldDiagnosticResult,
  WorldScopeCapabilityItem,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { COMPATIBILITY_BADGE_META } from "../../api-meta";
import { PASS_THROUGH_TOOLTIP } from "./scope-helpers";

function formatCapabilityTtl(ttlMs?: number): string | null {
  if (!ttlMs || ttlMs <= 0) return null;
  if (ttlMs >= 3_600_000) return `窗口 ${Math.round((ttlMs / 3_600_000) * 10) / 10} 小时`;
  if (ttlMs >= 60_000) return `窗口 ${Math.round(ttlMs / 60_000)} 分钟`;
  return `窗口 ${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
}

const CAPABILITY_STATUS_META: Readonly<
  Record<WorldScopeCapabilityItem["status"], { label: string; tone: "success" | "attention" | "neutral" }>
> = {
  allowed: { label: "可用", tone: "success" },
  locked: { label: "未开通", tone: "attention" },
  unsupported: { label: "不支持", tone: "neutral" },
};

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

export function ScopeCapabilitySection({
  selectedScope,
  selectedPassThrough,
  selectedCursors,
  activeBot,
  activeDiagnostic,
  testingActiveBot,
  onTestBot,
}: ScopeCapabilitySectionProps) {
  const matrix = selectedScope.capabilityMatrix ?? [];
  const allowedCount = matrix.filter((c) => c.status === "allowed").length;

  return (
    <div className="space-y-4">
      {selectedScope.compatibility && selectedScope.compatibility.status !== "compatible" && (
        <Notice tone={selectedScope.compatibility.status === "incompatible" ? "danger" : "attention"}>
          <div className="text-xs">
            <span className="font-medium">
              {COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].label}：
            </span>
            {selectedScope.compatibility.reason}
          </div>
        </Notice>
      )}

      {matrix.length > 0 && (
        <RuledSection
          title="平台能力"
          count={matrix.length}
          level={3}
          info="由当前平台协议与绑定规则共同决定的真实可用能力。"
          actions={
            <span className="text-xs tabular-nums text-fg-muted">
              {allowedCount}/{matrix.length} 可用
            </span>
          }
        >
          <Table size="sm" framed={false} caption="空间平台能力表">
            <TableHead>
              <TableHeaderCell>能力</TableHeaderCell>
              <TableHeaderCell>状态</TableHeaderCell>
              <TableHeaderCell>说明</TableHeaderCell>
            </TableHead>
            <TableBody>
              {matrix.map((item) => {
                const meta = CAPABILITY_STATUS_META[item.status];
                const ttl = formatCapabilityTtl(item.ttlMs);
                const detailParts: string[] = [];
                if (item.key === "github.pr.merge") detailParts.push("需本机审批");
                if (ttl) detailParts.push(ttl);
                if (item.unlockHint && item.status !== "allowed") {
                  detailParts.push(item.unlockHint);
                } else if (item.reason) {
                  detailParts.push(item.reason);
                }
                return (
                  <TableRow key={item.key}>
                    <TableCell className="font-medium text-fg">{item.label}</TableCell>
                    <TableCell nowrap>
                      <span className="inline-flex items-center gap-1.5">
                        <Dot tone={meta.tone} />
                        <span>{meta.label}</span>
                      </span>
                    </TableCell>
                    <TableCell className="text-fg-muted">
                      {detailParts.join(" · ") || "—"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </RuledSection>
      )}

      {(selectedPassThrough || selectedCursors.length > 0 || activeBot) && (
        <div className="divide-y divide-line-muted border-t border-line-muted">
          {selectedPassThrough && (
            <SettingRow
              title="路由模式"
              info={PASS_THROUGH_TOOLTIP}
            >
              <span className="flex items-center gap-1.5 text-xs text-fg-subtle">
                <Dot tone="info" />
                <span>直通 Worker</span>
              </span>
            </SettingRow>
          )}

          {selectedCursors.length > 0 && (
            <SettingRow
              title="已读游标"
              info="持久化记录各消费方已处理到的最新消息序号，用于增量拉取未读。"
            >
              <span className="font-mono text-xs text-fg-muted">
                {selectedCursors.map((c) => `${c.consumer}#${c.cursorSeq}`).join(" · ")}
              </span>
            </SettingRow>
          )}

          {activeBot && (
            <SettingRow
              title="连接体检"
              description={
                activeDiagnostic
                  ? `${activeDiagnostic.statusLabel} · ${activeDiagnostic.summary}`
                  : activeBot.statusLabel
              }
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={testingActiveBot}
                onClick={() => void onTestBot(activeBot)}
              >
                {testingActiveBot ? "检测中…" : "测试连接"}
              </Button>
            </SettingRow>
          )}
        </div>
      )}

      <details className="border-t border-line-muted pt-2 text-xs text-fg-muted">
        <summary className="cursor-pointer select-none py-1 text-fg-subtle hover:text-fg">
          技术标识
        </summary>
        <div className="mt-1 space-y-1 pl-3 font-mono text-[11px]">
          <div>scopeKey: {selectedScope.scopeKey}</div>
          <div>botId: {selectedScope.botId}</div>
          <div>platform: {selectedScope.platform}</div>
        </div>
      </details>
    </div>
  );
}
