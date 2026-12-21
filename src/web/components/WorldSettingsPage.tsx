/**
 * Dedicated Settings Page (`Settings › Plugins › World`):
 * - Global Member Tool Security Policy (`chat_only` / `workspace_readonly` / `inherit`)
 * - Worker Max Concurrency (`1–20`, default `3`)
 * - Global Offline Catch-Up Strategy (`skip_to_now` / `digest_batch` / `replay_recent`) & Grace Window
 * - GitHub Webhook Callback URL template & per-account Webhook Secret rotation
 *   (NEVER renders plaintext secrets in DOM or console; only displays masked preview).
 */
import { useEffect, useState } from "react";
import type { SettingsPageProps } from "@prismshadow/penguin-web-plugin";
import { Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
} from "../../shared/vocabulary.js";
import {
  getWorldGlobalSettings,
  patchWorldGlobalSettings,
  rotateWorldWebhookSecret,
  type WorldGitHubWebhookAccountStatus,
  type WorldGlobalSettings,
} from "../api";
import { copyWorldText, friendlyWorldError } from "../api-meta";
import {
  DEFAULT_CALLBACK_TEMPLATE,
  DEFAULT_CATCH_UP_GRACE_MS,
  GitHubWebhookSection,
  MemberToolPolicySection,
  OfflineCatchUpSection,
  WorkerConcurrencySection,
} from "./WorldSettingsSections";

/** Props for `WorldSettingsPage`. */
export interface WorldSettingsPageProps extends Partial<SettingsPageProps> {
  /** Optional preloaded settings snapshot used in tests or SSR hydration. */
  initialSettings?: WorldGlobalSettings;
}

function graceMsToSeconds(ms?: number): number {
  const safe = typeof ms === "number" && Number.isFinite(ms) ? ms : DEFAULT_CATCH_UP_GRACE_MS;
  return Math.max(1, Math.min(3600, Math.round(safe / 1000)));
}

/** Manages per-account GitHub webhook secret input & rotation status. */
function useWebhookSecretState(
  setGithubAccounts: React.Dispatch<React.SetStateAction<WorldGitHubWebhookAccountStatus[]>>,
) {
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [rotatingAccount, setRotatingAccount] = useState<string | null>(null);
  const [rotatedStatus, setRotatedStatus] = useState<
    Record<string, { maskedPreview: string; rotatedAt: string }>
  >({});

  const handleRotateSecret = async (accountName: string) => {
    const customSecret = (secretInputs[accountName] ?? "").trim();
    setRotatingAccount(accountName);
    try {
      const res = await rotateWorldWebhookSecret({
        accountName,
        ...(customSecret ? { secret: customSecret } : {}),
      });
      setSecretInputs((prev) => ({ ...prev, [accountName]: "" }));
      setGithubAccounts((prev) =>
        prev.map((acc) =>
          acc.accountName === accountName ? { ...acc, hasWebhookSecret: true } : acc,
        ),
      );
      setRotatedStatus((prev) => ({
        ...prev,
        [accountName]: { maskedPreview: res.maskedPreview, rotatedAt: res.rotatedAt },
      }));
      toastSuccess(`已更新「${accountName}」的 GitHub Webhook 密钥（${res.maskedPreview}）`);
    } catch (err) {
      toastError(friendlyWorldError(err, "轮换 GitHub Webhook 密钥失败，请稍后重试。"));
    } finally {
      setRotatingAccount(null);
    }
  };

  return { secretInputs, setSecretInputs, rotatingAccount, rotatedStatus, handleRotateSecret };
}

/** Manages global settings fetching and policy/concurrency/offline-catch-up mutations. */
function useWorldSettingsState(initialSettings?: WorldGlobalSettings) {
  const initGraceSec = graceMsToSeconds(initialSettings?.catchUpGraceMs);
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
  const [catchUpMode, setCatchUpMode] = useState<WorldOfflineCatchUpMode>(
    initialSettings?.defaultOfflineCatchUp ?? "skip_to_now",
  );
  const [savedCatchUpMode, setSavedCatchUpMode] = useState<WorldOfflineCatchUpMode>(
    initialSettings?.defaultOfflineCatchUp ?? "skip_to_now",
  );
  const [graceSecondsInput, setGraceSecondsInput] = useState<string>(String(initGraceSec));
  const [savedGraceSeconds, setSavedGraceSeconds] = useState<number>(initGraceSec);
  const [webhookTemplate, setWebhookTemplate] = useState<string>(
    initialSettings?.webhookCallbackTemplate || DEFAULT_CALLBACK_TEMPLATE,
  );
  const [githubAccounts, setGithubAccounts] = useState<WorldGitHubWebhookAccountStatus[]>(
    initialSettings?.githubAccounts ?? [],
  );
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [savingWorkers, setSavingWorkers] = useState(false);
  const [savingCatchUp, setSavingCatchUp] = useState(false);
  const webhook = useWebhookSecretState(setGithubAccounts);

  const applySettings = (next: WorldGlobalSettings) => {
    setPolicy(next.defaultMemberToolPolicy);
    setSavedPolicy(next.defaultMemberToolPolicy);
    setMaxWorkersInput(String(next.maxConcurrentWorkers));
    setSavedMaxWorkers(next.maxConcurrentWorkers);
    if (next.defaultOfflineCatchUp) {
      setCatchUpMode(next.defaultOfflineCatchUp);
      setSavedCatchUpMode(next.defaultOfflineCatchUp);
    }
    if (next.catchUpGraceMs !== undefined) {
      const sec = graceMsToSeconds(next.catchUpGraceMs);
      setGraceSecondsInput(String(sec));
      setSavedGraceSeconds(sec);
    }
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
        if (!cancelled && res?.settings) applySettings(res.settings);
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

  const handleSaveCatchUp = async () => {
    const sec = Number(graceSecondsInput);
    if (!Number.isInteger(sec) || sec < 1 || sec > 3600) {
      toastError("离线判定宽限期必须为 1–3600 之间的整数秒。");
      return;
    }
    const catchUpGraceMs = sec * 1000;
    setSavingCatchUp(true);
    try {
      const res = await patchWorldGlobalSettings({
        defaultOfflineCatchUp: catchUpMode,
        catchUpGraceMs,
      });
      if (res?.settings) applySettings(res.settings);
      else {
        setSavedCatchUpMode(catchUpMode);
        setSavedGraceSeconds(sec);
      }
      toastSuccess(`已保存离线恢复策略（宽限期 ${sec} 秒）`);
    } catch (err) {
      toastError(friendlyWorldError(err, "保存离线恢复策略失败，请稍后重试。"));
    } finally {
      setSavingCatchUp(false);
    }
  };

  return {
    loading, loadError, policy, setPolicy, savedPolicy, maxWorkersInput, setMaxWorkersInput,
    savedMaxWorkers, catchUpMode, setCatchUpMode, savedCatchUpMode, graceSecondsInput,
    setGraceSecondsInput, savedGraceSeconds, webhookTemplate, githubAccounts, savingPolicy,
    savingWorkers, savingCatchUp, ...webhook, handleSavePolicy, handleSaveConcurrency,
    handleSaveCatchUp,
  };
}

/** Admin settings page managing global World tool policy, concurrency, offline catch-up, and GitHub webhooks. */
export function WorldSettingsPage({ initialSettings }: WorldSettingsPageProps) {
  const s = useWorldSettingsState(initialSettings);
  const parsedConcurrency = Number(s.maxWorkersInput);
  const concurrencyValid =
    Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 20;
  const parsedGraceSec = Number(s.graceSecondsInput);
  const graceValid =
    Number.isInteger(parsedGraceSec) && parsedGraceSec >= 1 && parsedGraceSec <= 3600;

  const handleCopyText = async (value: string, label: string) => {
    const ok = await copyWorldText(value);
    if (ok) toastSuccess(`已复制${label}`);
    else toastError("复制失败，请手动选中复制。");
  };

  return (
    <div className="space-y-4 text-sm">
      {s.loadError && <Notice tone="danger">{s.loadError}</Notice>}

      <MemberToolPolicySection
        policy={s.policy}
        savedPolicy={s.savedPolicy}
        loading={s.loading}
        saving={s.savingPolicy}
        onSelectPolicy={s.setPolicy}
        onSave={() => void s.handleSavePolicy()}
      />

      <WorkerConcurrencySection
        maxWorkersInput={s.maxWorkersInput}
        savedMaxWorkers={s.savedMaxWorkers}
        concurrencyValid={concurrencyValid}
        loading={s.loading}
        saving={s.savingWorkers}
        onChangeInput={s.setMaxWorkersInput}
        onSave={() => void s.handleSaveConcurrency()}
      />

      <OfflineCatchUpSection
        mode={s.catchUpMode}
        savedMode={s.savedCatchUpMode}
        graceSecondsInput={s.graceSecondsInput}
        savedGraceSeconds={s.savedGraceSeconds}
        graceValid={graceValid}
        loading={s.loading}
        saving={s.savingCatchUp}
        onSelectMode={s.setCatchUpMode}
        onChangeGraceSeconds={s.setGraceSecondsInput}
        onSave={() => void s.handleSaveCatchUp()}
      />

      <GitHubWebhookSection
        webhookTemplate={s.webhookTemplate}
        githubAccounts={s.githubAccounts}
        secretInputs={s.secretInputs}
        rotatingAccount={s.rotatingAccount}
        rotatedStatus={s.rotatedStatus}
        onChangeSecretInput={(name, next) =>
          s.setSecretInputs((prev) => ({ ...prev, [name]: next }))
        }
        onCopyText={(val, lbl) => void handleCopyText(val, lbl)}
        onRotateSecret={(name) => void s.handleRotateSecret(name)}
      />
    </div>
  );
}
