/**
 * Section components for `WorldSettingsPage`:
 * 1. Global Member Tool Security Policy selector
 * 2. Background Worker Max Concurrency editor
 * 3. GitHub Webhook callback template & per-account secret rotation cards
 */
import { Badge, Button, Input, Notice } from "@prismshadow/penguin-ui";
import type { WorldMemberToolPolicy } from "../../shared/vocabulary.js";
import type { WorldGitHubWebhookAccountStatus } from "../api";
export {
  DEFAULT_CATCH_UP_GRACE_MS,
  OFFLINE_CATCH_UP_OPTIONS,
  OfflineCatchUpSection,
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
    label: "纯聊天最安全",
    badge: "默认推荐",
    tone: "success",
    desc: "普通群友仅可自然语言聊天问答，严禁读取电脑文件或执行终端命令。",
  },
  {
    value: "workspace_readonly",
    label: "仅只读查询",
    badge: "只读受控",
    tone: "info",
    desc: "允许普通群友让 AI 只读检索工作区资料，仍严格禁止修改文件与运行命令。",
  },
  {
    value: "inherit",
    label: "跟随桌面端",
    badge: "高权限注意",
    tone: "attention",
    desc: "仅建议用于完全可信的内部群：普通群友将继承桌面端完整工具权限。",
  },
];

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

/** Section 1: Global member tool security tier picker and save action. */
export function MemberToolPolicySection({
  policy,
  savedPolicy,
  loading,
  saving,
  onSelectPolicy,
  onSave,
}: {
  policy: WorldMemberToolPolicy;
  savedPolicy: WorldMemberToolPolicy;
  loading: boolean;
  saving: boolean;
  onSelectPolicy: (next: WorldMemberToolPolicy) => void;
  onSave: () => void;
}) {
  const activePolicyMeta =
    POLICY_OPTIONS.find((item) => item.value === policy) ?? POLICY_OPTIONS[0]!;
  return (
    <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">全局群友工具安全档位</h3>
          <p className="mt-0.5 text-xs text-fg-muted">
            新建机器人账号与未单独覆盖的群聊默认遵循此安全策略。
          </p>
        </div>
        <Badge tone={activePolicyMeta.tone} size="sm">
          {activePolicyMeta.label} · {activePolicyMeta.badge}
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {POLICY_OPTIONS.map((opt) => {
          const selected = opt.value === policy;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={selected}
              disabled={loading || saving}
              onClick={() => onSelectPolicy(opt.value)}
              className={`rounded-lg border p-2.5 text-left transition-colors ${
                selected
                  ? "border-accent bg-accent/10 text-fg"
                  : "border-line bg-surface-subtle/40 text-fg-subtle hover:border-line-strong"
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-fg">{opt.label}</span>
                <Badge tone={opt.tone} size="sm">
                  {opt.badge}
                </Badge>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-fg-muted">{opt.desc}</p>
            </button>
          );
        })}
      </div>

      {policy === "inherit" && (
        <Notice tone="attention">
          注意：选择「跟随桌面端」后，普通群友将具备与桌面端相同的工具权限，请勿在公开群中使用。
        </Notice>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-fg-muted">
          当前已生效：
          <strong className="font-medium text-fg">
            {POLICY_OPTIONS.find((o) => o.value === savedPolicy)?.label ?? savedPolicy}
          </strong>
        </span>
        <Button variant="primary" size="sm" disabled={loading || saving} onClick={onSave}>
          {saving ? "保存中…" : "保存安全档位"}
        </Button>
      </div>
    </section>
  );
}

/** Section 2: Background worker concurrency limit numeric input and save action. */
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
    <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">Worker 后台并发上限</h3>
          <p className="mt-0.5 text-xs text-fg-muted">
            控制同时运行的独立代码任务 Worker 数量（范围 1–20，默认 3），防止多群并发过载。
          </p>
        </div>
        <Badge tone="info" size="sm">
          当前上限：{savedMaxWorkers}
        </Badge>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1">
          <span className="block text-xs font-medium text-fg-subtle">
            最大并发 Worker 数（1–20）
          </span>
          <Input
            type="number"
            aria-label="Worker 最大并发上限"
            min={1}
            max={20}
            step={1}
            value={maxWorkersInput}
            disabled={loading || saving}
            onChange={(e) => onChangeInput(e.target.value)}
          />
        </label>
        <Button
          variant="primary"
          size="sm"
          disabled={loading || saving || !concurrencyValid}
          onClick={onSave}
        >
          {saving ? "保存中…" : "保存并发上限"}
        </Button>
      </div>
    </section>
  );
}

/** Section 3: GitHub Webhook callback template copy card and per-account secret rotation list. */
export function GitHubWebhookSection({
  webhookTemplate,
  githubAccounts,
  secretInputs,
  rotatingAccount,
  rotatedStatus,
  onChangeSecretInput,
  onCopyText,
  onRotateSecret,
}: {
  webhookTemplate: string;
  githubAccounts: readonly WorldGitHubWebhookAccountStatus[];
  secretInputs: Readonly<Record<string, string>>;
  rotatingAccount: string | null;
  rotatedStatus: Readonly<Record<string, { maskedPreview: string; rotatedAt: string }>>;
  onChangeSecretInput: (accountName: string, next: string) => void;
  onCopyText: (value: string, label: string) => void;
  onRotateSecret: (accountName: string) => void;
}) {
  const resolvedTemplateUrl = resolveWebhookUrl(webhookTemplate);
  return (
    <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">GitHub Webhook 回调与密钥轮换</h3>
          <p className="mt-0.5 text-xs text-fg-muted">
            将下方回调地址配置到 GitHub App / Repository Webhook，并在此安全生成或轮换签名密钥。
          </p>
        </div>
        <Badge tone="neutral" size="sm">
          {githubAccounts.length} 个 GitHub 账号
        </Badge>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/80 bg-surface-subtle/50 px-3 py-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="text-[11px] font-medium text-fg-subtle">Webhook 回调 URL 模板</div>
          <code className="block break-all font-mono text-xs text-fg">{resolvedTemplateUrl}</code>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onCopyText(resolvedTemplateUrl, "Webhook 回调模板")}
        >
          复制模板
        </Button>
      </div>

      {githubAccounts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line/80 bg-surface-subtle/30 px-3 py-2.5 text-xs text-fg-muted">
          暂未接入 GitHub 账号。前往「World 远程控制 → 添加机器人 → GitHub（代码仓）」接入后，即可在此管理专属 Webhook 密钥。
        </div>
      ) : (
        <div className="space-y-2.5">
          {githubAccounts.map((acc) => {
            const callbackUrl = resolveWebhookUrl(
              acc.callbackPath || `/api/world/webhooks/github/${acc.accountName}`,
            );
            const rotated = rotatedStatus[acc.accountName];
            const isRotating = rotatingAccount === acc.accountName;
            return (
              <div
                key={acc.accountName}
                className="space-y-2 rounded-lg border border-line/80 bg-surface-subtle/30 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-fg">{acc.accountName}</span>
                    <span className="font-mono text-[11px] text-fg-muted">({acc.botId})</span>
                    <Badge tone={acc.hasWebhookSecret ? "success" : "attention"} size="sm">
                      {acc.hasWebhookSecret ? "已配置密钥" : "未配置密钥"}
                    </Badge>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onCopyText(callbackUrl, "回调地址")}
                  >
                    复制回调地址
                  </Button>
                </div>

                <div className="break-all font-mono text-[11px] text-fg-muted">{callbackUrl}</div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-[200px] flex-1">
                    <Input
                      type="password"
                      autoComplete="new-password"
                      aria-label={`${acc.accountName} 自定义 Webhook 密钥`}
                      placeholder="可选：留空由服务端安全随机生成，或输入自定义密钥"
                      value={secretInputs[acc.accountName] ?? ""}
                      disabled={isRotating}
                      onChange={(e) => onChangeSecretInput(acc.accountName, e.target.value)}
                    />
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isRotating}
                    onClick={() => onRotateSecret(acc.accountName)}
                  >
                    {isRotating ? "轮换中…" : "生成/轮换密钥"}
                  </Button>
                </div>

                {rotated && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-subtle">
                    <Badge tone="success" size="sm">
                      已安全写入保险库
                    </Badge>
                    <span className="font-mono">脱敏指纹：{rotated.maskedPreview}</span>
                    <span className="text-fg-muted">（明文密钥绝不在页面回显）</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
