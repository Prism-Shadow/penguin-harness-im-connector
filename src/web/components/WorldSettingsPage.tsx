/**
 * Dedicated Settings Page (`Settings › Plugins › World`):
 * - Global Member Tool Security Policy (`chat_only` / `workspace_readonly` / `inherit`)
 * - Worker Max Concurrency (`1–20`, default `3`)
 * - GitHub Webhook Callback URL template & per-account Webhook Secret rotation
 *   (NEVER renders plaintext secrets in DOM or console; only displays masked preview).
 */
import { useEffect, useState } from "react";
import type { SettingsPageProps } from "@prismshadow/penguin-web-plugin";
import { Badge, Button, Input, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type { WorldMemberToolPolicy } from "../../shared/vocabulary.js";
import {
  getWorldGlobalSettings,
  patchWorldGlobalSettings,
  rotateWorldWebhookSecret,
  type WorldGitHubWebhookAccountStatus,
  type WorldGlobalSettings,
} from "../api";
import { copyWorldText, friendlyWorldError } from "../api-meta";

const POLICY_OPTIONS: ReadonlyArray<{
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

const DEFAULT_CALLBACK_TEMPLATE = "/api/world/webhooks/github/<accountName>";

function resolveWebhookUrl(pathOrTemplate: string): string {
  const trimmed = pathOrTemplate.trim() || DEFAULT_CALLBACK_TEMPLATE;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const origin =
    typeof window !== "undefined" && typeof window.location?.origin === "string"
      ? window.location.origin
      : "";
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return origin ? `${origin}${normalizedPath}` : normalizedPath;
}

export interface WorldSettingsPageProps extends Partial<SettingsPageProps> {
  initialSettings?: WorldGlobalSettings;
}

export function WorldSettingsPage({ initialSettings }: WorldSettingsPageProps) {
  const [loading, setLoading] = useState(!initialSettings);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<WorldMemberToolPolicy>(
    initialSettings?.defaultMemberToolPolicy ?? "chat_only",
  );
  const [savedPolicy, setSavedPolicy] = useState<WorldMemberToolPolicy>(
    initialSettings?.defaultMemberToolPolicy ?? "chat_only",
  );
  const [maxWorkersInput, setMaxWorkersInput] = useState<string>(
    String(initialSettings?.maxConcurrentWorkers ?? 3),
  );
  const [savedMaxWorkers, setSavedMaxWorkers] = useState<number>(
    initialSettings?.maxConcurrentWorkers ?? 3,
  );
  const [webhookTemplate, setWebhookTemplate] = useState<string>(
    initialSettings?.webhookCallbackTemplate || DEFAULT_CALLBACK_TEMPLATE,
  );
  const [githubAccounts, setGithubAccounts] = useState<WorldGitHubWebhookAccountStatus[]>(
    initialSettings?.githubAccounts ?? [],
  );

  const [savingPolicy, setSavingPolicy] = useState(false);
  const [savingWorkers, setSavingWorkers] = useState(false);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [rotatingAccount, setRotatingAccount] = useState<string | null>(null);
  const [rotatedStatus, setRotatedStatus] = useState<
    Record<string, { maskedPreview: string; rotatedAt: string }>
  >({});

  const applySettings = (next: WorldGlobalSettings) => {
    setPolicy(next.defaultMemberToolPolicy);
    setSavedPolicy(next.defaultMemberToolPolicy);
    setMaxWorkersInput(String(next.maxConcurrentWorkers));
    setSavedMaxWorkers(next.maxConcurrentWorkers);
    setWebhookTemplate(next.webhookCallbackTemplate || DEFAULT_CALLBACK_TEMPLATE);
    setGithubAccounts(Array.isArray(next.githubAccounts) ? next.githubAccounts : []);
  };

  useEffect(() => {
    if (initialSettings) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void getWorldGlobalSettings()
      .then((res) => {
        if (!cancelled && res?.settings) {
          applySettings(res.settings);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(friendlyWorldError(err, "加载 World 全局设置失败，请稍后刷新重试。"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialSettings]);

  const handleSavePolicy = async () => {
    setSavingPolicy(true);
    try {
      const res = await patchWorldGlobalSettings({ defaultMemberToolPolicy: policy });
      if (res?.settings) applySettings(res.settings);
      else setSavedPolicy(policy);
      toastSuccess("已保存全局群友安全档位");
    } catch (err) {
      toastError(friendlyWorldError(err, "保存全局群友安全档位失败，请稍后重试。"));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleSaveConcurrency = async () => {
    const parsed = Number(maxWorkersInput);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      toastError("Worker 最大并发上限必须为 1–20 之间的整数。");
      return;
    }
    setSavingWorkers(true);
    try {
      const res = await patchWorldGlobalSettings({ maxConcurrentWorkers: parsed });
      if (res?.settings) applySettings(res.settings);
      else setSavedMaxWorkers(parsed);
      toastSuccess(`已更新 Worker 最大并发上限为 ${parsed}`);
    } catch (err) {
      toastError(friendlyWorldError(err, "保存 Worker 并发上限失败，请稍后重试。"));
    } finally {
      setSavingWorkers(false);
    }
  };

  const handleCopyText = async (value: string, label: string) => {
    const ok = await copyWorldText(value);
    if (ok) toastSuccess(`已复制${label}`);
    else toastError("复制失败，请手动选中复制。");
  };

  const handleRotateSecret = async (accountName: string) => {
    const customSecret = (secretInputs[accountName] ?? "").trim();
    setRotatingAccount(accountName);
    try {
      const res = await rotateWorldWebhookSecret({
        accountName,
        ...(customSecret ? { secret: customSecret } : {}),
      });
      // Immediately scrub any custom input from component state so plaintext never lingers.
      setSecretInputs((prev) => ({ ...prev, [accountName]: "" }));
      setGithubAccounts((prev) =>
        prev.map((acc) =>
          acc.accountName === accountName ? { ...acc, hasWebhookSecret: true } : acc,
        ),
      );
      setRotatedStatus((prev) => ({
        ...prev,
        [accountName]: {
          maskedPreview: res.maskedPreview,
          rotatedAt: res.rotatedAt,
        },
      }));
      toastSuccess(`已更新「${accountName}」的 GitHub Webhook 密钥（${res.maskedPreview}）`);
    } catch (err) {
      toastError(friendlyWorldError(err, "轮换 GitHub Webhook 密钥失败，请稍后重试。"));
    } finally {
      setRotatingAccount(null);
    }
  };

  const activePolicyMeta =
    POLICY_OPTIONS.find((item) => item.value === policy) ?? POLICY_OPTIONS[0]!;
  const resolvedTemplateUrl = resolveWebhookUrl(webhookTemplate);
  const parsedConcurrency = Number(maxWorkersInput);
  const concurrencyValid =
    Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 20;

  return (
    <div className="space-y-4 text-sm">
      {loadError && <Notice tone="danger">{loadError}</Notice>}

      {/* 1. Global Member Tool Security Policy */}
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
                disabled={loading || savingPolicy}
                onClick={() => setPolicy(opt.value)}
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
          <Button
            variant="primary"
            size="sm"
            disabled={loading || savingPolicy}
            onClick={() => void handleSavePolicy()}
          >
            {savingPolicy ? "保存中…" : "保存安全档位"}
          </Button>
        </div>
      </section>

      {/* 2. Worker Max Concurrency */}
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
              disabled={loading || savingWorkers}
              onChange={(e) => setMaxWorkersInput(e.target.value)}
            />
          </label>
          <Button
            variant="primary"
            size="sm"
            disabled={loading || savingWorkers || !concurrencyValid}
            onClick={() => void handleSaveConcurrency()}
          >
            {savingWorkers ? "保存中…" : "保存并发上限"}
          </Button>
        </div>
      </section>

      {/* 3. GitHub Webhook Callback & Secret Rotation */}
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
            onClick={() => void handleCopyText(resolvedTemplateUrl, "Webhook 回调模板")}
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
                      onClick={() => void handleCopyText(callbackUrl, "回调地址")}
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
                        onChange={(e) =>
                          setSecretInputs((prev) => ({
                            ...prev,
                            [acc.accountName]: e.target.value,
                          }))
                        }
                      />
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isRotating}
                      onClick={() => void handleRotateSecret(acc.accountName)}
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
    </div>
  );
}
