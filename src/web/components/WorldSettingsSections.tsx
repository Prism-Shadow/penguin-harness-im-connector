/**
 * Section components for `WorldSettingsPage`:
 * 1. Global Member Tool Security Policy (`SettingsGroup` + `PrefRow` + `ChoiceGroup`)
 * 2. Background Worker Max Concurrency (`PrefRow` + `Input`)
 * 3. Offline Transport Watermarks (`RuledSection` + `Table`)
 * 4. GitHub Webhook Callback URL (`CopyButton`) & Secret Rotation (`ConfirmModal`)
 */
import { useState } from "react";
import {
  Button,
  ChoiceGroup,
  ConfirmModal,
  CopyButton,
  Dot,
  EmptyState,
  Input,
  Notice,
  PasswordInput,
  PrefRow,
  RuledSection,
  SettingsGroup,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldMemberToolPolicy,
  WorldTransportWatermarkRecord,
} from "../../shared/vocabulary.js";
import type { WorldGitHubWebhookAccountStatus } from "../api";
import { WORLD_PLATFORM_META } from "../api-meta";
export {
  DEFAULT_CATCH_UP_GRACE_MS,
  OFFLINE_CATCH_UP_OPTIONS,
  OfflineCatchUpSection,
  WorldOfflineCatchUpSection,
  type OfflineCatchUpSectionProps,
} from "./WorldOfflineCatchUpSection";

/** Supported member tool security policy presets with display metadata. */
export const POLICY_OPTIONS: ReadonlyArray<{
  value: WorldMemberToolPolicy;
  label: string;
  badge: string;
  tone: "success" | "info" | "attention";
  desc: string;
}> = [
  {
    value: "chat_only",
    label: "纯聊天",
    badge: "默认",
    tone: "success",
    desc: "普通群友仅可自然语言问答，禁止联网抓取、读写本机文件与执行命令。",
  },
  {
    value: "web_readonly",
    label: "仅联网",
    badge: "推荐",
    tone: "info",
    desc: "允许普通群友联网检索与总结公开网页，依然禁止读取本机工作区与执行任意命令。",
  },
  {
    value: "workspace_readonly",
    label: "工作区只读",
    badge: "受控",
    tone: "info",
    desc: "允许普通群友联网检索及只读查看工作区文件，禁止修改文件与执行任意命令。",
  },
  {
    value: "inherit",
    label: "跟随桌面端",
    badge: "高权限",
    tone: "attention",
    desc: "继承桌面端完整工具权限，仅限完全可信的内部群。",
  },
];

const POLICY_CHOICES = POLICY_OPTIONS.map((opt) => ({
  value: opt.value,
  label: opt.label,
}));

export const DEFAULT_CALLBACK_TEMPLATE = "/api/world/webhooks/github/<accountName>";

/** Resolves a relative webhook path against `window.location.origin` when available. */
export function resolveWebhookUrl(pathOrTemplate: string): string {
  const trimmed = pathOrTemplate.trim() || DEFAULT_CALLBACK_TEMPLATE;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const origin =
    typeof window !== "undefined" && typeof window.location?.origin === "string"
      ? window.location.origin
      : "";
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return origin ? `${origin}${normalizedPath}` : normalizedPath;
}

function formatWatermarkTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso || "—";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Section 1: Global member tool security tier picker. */
export function MemberToolPolicySection({
  policy,
  savedPolicy,
  trustedAutoApprove = false,
  savingAutoApprove = false,
  loading,
  saving,
  onSelectPolicy,
  onSave,
  onToggleAutoApprove,
}: {
  policy: WorldMemberToolPolicy;
  savedPolicy: WorldMemberToolPolicy;
  trustedAutoApprove?: boolean;
  savingAutoApprove?: boolean;
  loading: boolean;
  saving: boolean;
  onSelectPolicy: (next: WorldMemberToolPolicy) => void;
  onSave: () => void;
  onToggleAutoApprove?: (next: boolean) => void;
}) {
  const savedLabel = POLICY_OPTIONS.find((o) => o.value === savedPolicy)?.label ?? savedPolicy;
  return (
    <div className="space-y-2.5">
      <SettingsGroup title="权限与安全">
        <PrefRow
          label="全局群友安全档位"
          hint={`当前生效：${savedLabel}`}
          info="新建机器人与未单独覆盖的群聊默认遵循此策略。纯聊天禁用本地文件与终端；仅只读允许检索工作区；跟随桌面端继承完整权限，仅限可信内部群。"
          wrapControl
        >
          <div className="flex flex-wrap items-center gap-2">
            <ChoiceGroup
              shape="chip"
              size="sm"
              aria-label="全局群友安全档位"
              value={policy}
              disabled={loading || saving}
              onChange={(v) => onSelectPolicy(v as WorldMemberToolPolicy)}
              options={POLICY_CHOICES}
            />
            <Button variant="primary" size="sm" disabled={loading || saving} onClick={onSave}>
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </PrefRow>
        {onToggleAutoApprove && (
          <PrefRow
            label="可信管理员自动过审批"
            hint={
              trustedAutoApprove
                ? "已开启：授权可信管理员在 IM 发起的插件改写与敏感操作将自动通过并留存历史"
                : "默认关闭：外部 IM 发起的插件改写与敏感操作需在「待处理中心」手动确认"
            }
            info="仅对已授权的可信管理员（trusted_controller）生效，普通群友仍严格受限；该开关只能在本机桌面端调整。"
          >
            <Switch
              aria-label="可信管理员自动过审批"
              checked={trustedAutoApprove}
              disabled={loading || savingAutoApprove}
              onChange={onToggleAutoApprove}
            />
          </PrefRow>
        )}
      </SettingsGroup>

      {policy === "inherit" && (
        <Notice tone="attention">
          「跟随桌面端」会向普通群友开放完整本地工具权限，请勿在公开群启用。
        </Notice>
      )}
      {trustedAutoApprove && (
        <Notice tone="attention">
          已开启可信管理员自动过审批：普通群友仍严格受限，但外部群聊或网页内容仍存在间接提示词注入风险，所有变更均保留快照与审批历史可随时回滚。
        </Notice>
      )}
    </div>
  );
}

/** Section 2: Background worker concurrency limit numeric input. */
export function WorkerConcurrencySection({
  maxWorkersInput,
  savedMaxWorkers,
  concurrencyValid,
  loading,
  saving,
  onChangeInput,
  onSave,
}: {
  maxWorkersInput: string;
  savedMaxWorkers: number;
  concurrencyValid: boolean;
  loading: boolean;
  saving: boolean;
  onChangeInput: (next: string) => void;
  onSave: () => void;
}) {
  return (
    <SettingsGroup title="并发控制">
      <PrefRow
        label="Worker 最大并发"
        hint={`范围 1–20 · 当前生效：${savedMaxWorkers}`}
        info="控制同时运行的独立后台任务 Worker 数量（默认 3），防止多群并发过载。"
      >
        <div className="flex items-center gap-2">
          <Input
            type="number"
            size="sm"
            aria-label="Worker 最大并发上限"
            min={1}
            max={20}
            step={1}
            value={maxWorkersInput}
            disabled={loading || saving}
            onChange={(e) => onChangeInput(e.target.value)}
            className="w-20"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={loading || saving || !concurrencyValid}
            onClick={onSave}
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </div>
      </PrefRow>
    </SettingsGroup>
  );
}

function formatCompactScope(scopeKey: string, accountName: string): string {
  if (scopeKey === "*") return `${accountName}（整号）`;
  const segs = scopeKey.split("/");
  if (segs.length >= 2) {
    const tail = segs.slice(-2).join("/");
    return tail.length > 28 ? `${tail.slice(0, 26)}…` : tail;
  }
  return scopeKey.length > 28 ? `${scopeKey.slice(0, 26)}…` : scopeKey;
}

/** Section 3: Persisted transport watermarks table. */
export function OfflineWatermarksSection({
  watermarks,
  loading,
  onRefresh,
}: {
  watermarks: readonly WorldTransportWatermarkRecord[];
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <RuledSection
      title="离线同步水位"
      count={watermarks.length}
      info="记录每个机器人最近已处理的消息位置，用于断线重连后防重放和离线恢复。"
      actions={
        <TextAction disabled={loading} onClick={onRefresh}>
          {loading ? "刷新中" : "刷新"}
        </TextAction>
      }
    >
      {watermarks.length === 0 ? (
        <EmptyState title="暂无离线水位记录" description="机器人连接并收到消息后会自动写入。" />
      ) : (
        <Table size="sm" caption="离线同步水位" tableClassName="table-fixed">
          <TableHead>
            <TableHeaderCell className="w-16">平台</TableHeaderCell>
            <TableHeaderCell>空间</TableHeaderCell>
            <TableHeaderCell className="w-40">水位</TableHeaderCell>
            <TableHeaderCell align="right" className="w-24">更新时间</TableHeaderCell>
          </TableHead>
          <TableBody>
            {watermarks.map((w) => (
              <TableRow key={`${w.platform}:${w.accountName}:${w.scopeKey}`}>
                <TableCell nowrap>{WORLD_PLATFORM_META[w.platform]?.label ?? w.platform}</TableCell>
                <TableCell className="truncate font-mono text-fg-muted" title={w.scopeKey}>
                  {formatCompactScope(w.scopeKey, w.accountName)}
                </TableCell>
                <TableCell className="truncate font-mono" title={w.cursorValue || ""}>
                  {w.cursorValue || "—"}
                </TableCell>
                <TableCell numeric nowrap className="text-fg-muted">
                  {formatWatermarkTime(w.updatedAt || w.lastOnlineAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </RuledSection>
  );
}

/** Section 4: GitHub Webhook callback template & secret rotation guarded by `ConfirmModal`. */
export function GitHubWebhookSection({
  webhookTemplate,
  githubAccounts,
  secretInputs,
  rotatingAccount,
  rotatedStatus,
  onChangeSecretInput,
  onRotateSecret,
}: {
  webhookTemplate: string;
  githubAccounts: readonly WorldGitHubWebhookAccountStatus[];
  secretInputs: Readonly<Record<string, string>>;
  rotatingAccount: string | null;
  rotatedStatus: Readonly<Record<string, { maskedPreview: string; rotatedAt: string }>>;
  onChangeSecretInput: (accountName: string, next: string) => void;
  onCopyText?: (value: string, label: string) => void;
  onRotateSecret: (accountName: string) => void;
}) {
  const [confirmAccount, setConfirmAccount] = useState<string | null>(null);
  const resolvedTemplateUrl = resolveWebhookUrl(webhookTemplate);

  return (
    <RuledSection
      title="GitHub Webhook"
      count={githubAccounts.length}
      info="将回调地址配置到 GitHub App 或仓库 Webhook。签名密钥仅写入本机保险库，页面绝不回显明文。"
    >
      <SettingsGroup>
        <PrefRow label="回调地址模板" wrapControl>
          <div className="flex min-w-0 items-center gap-1.5">
            <code
              className="truncate font-mono text-xs text-fg"
              style={{ maxWidth: 280 }}
              title={resolvedTemplateUrl}
            >
              {resolvedTemplateUrl}
            </code>
            <CopyButton text={resolvedTemplateUrl} label="复制回调模板" size="sm" />
          </div>
        </PrefRow>

        {githubAccounts.length === 0 ? (
          <div className="py-3 text-xs text-fg-muted">
            尚未接入 GitHub 账号，在 World 面板添加 GitHub 机器人后可在此轮换密钥。
          </div>
        ) : (
          githubAccounts.map((acc) => {
            const callbackUrl = resolveWebhookUrl(
              acc.callbackPath || `/api/world/webhooks/github/${acc.accountName}`,
            );
            const rotated = rotatedStatus[acc.accountName];
            const isRotating = rotatingAccount === acc.accountName;
            return (
              <div key={acc.accountName} className="space-y-2 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm">
                    <Dot tone={acc.hasWebhookSecret ? "success" : "attention"} />
                    <span className="font-medium text-fg">{acc.accountName}</span>
                    <span className="font-mono text-xs text-fg-muted">{acc.botId}</span>
                    <span className="text-xs text-fg-muted">
                      {acc.hasWebhookSecret ? "已配置密钥" : "未配置密钥"}
                    </span>
                    {rotated && (
                      <span className="font-mono text-xs text-fg-muted">
                        · 指纹 {rotated.maskedPreview}
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <div className="w-44">
                      <PasswordInput
                        size="sm"
                        autoComplete="new-password"
                        aria-label={`${acc.accountName} 自定义 Webhook 密钥`}
                        placeholder="留空自动生成"
                        value={secretInputs[acc.accountName] ?? ""}
                        disabled={isRotating}
                        onChange={(e) => onChangeSecretInput(acc.accountName, e.target.value)}
                      />
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isRotating}
                      onClick={() => setConfirmAccount(acc.accountName)}
                    >
                      {isRotating ? "轮换中…" : "轮换密钥"}
                    </Button>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                  <code className="min-w-0 truncate font-mono" title={callbackUrl}>
                    {callbackUrl}
                  </code>
                  <CopyButton text={callbackUrl} label="复制回调地址" size="sm" />
                </div>
              </div>
            );
          })
        )}
      </SettingsGroup>

      <ConfirmModal
        open={confirmAccount !== null}
        title="确认轮换 Webhook 密钥"
        tone="danger"
        confirmLabel="确认轮换"
        cancelLabel="取消"
        busy={rotatingAccount !== null}
        onClose={() => setConfirmAccount(null)}
        onConfirm={() => {
          if (!confirmAccount) return;
          const target = confirmAccount;
          setConfirmAccount(null);
          onRotateSecret(target);
        }}
      >
        <p className="text-sm text-fg">
          确认为 <span className="font-mono font-medium">{confirmAccount}</span> 轮换 Webhook 签名密钥？
        </p>
        <p className="mt-1 text-xs text-fg-muted">
          旧密钥将立即失效，需同步更新 GitHub Webhook 配置。明文密钥直接写入本机保险库，不在页面回显。
        </p>
      </ConfirmModal>
    </RuledSection>
  );
}
