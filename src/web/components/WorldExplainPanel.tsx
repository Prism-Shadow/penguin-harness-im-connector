/**
 * Beginner-Friendly Side-Effect-Free Simulation Panel ("模拟试跑"):
 * Preview what the bot WOULD do without sending real messages, saving history, or spending tokens.
 */
import { useState } from "react";
import { Badge, Button, FieldLabel, Input, Notice, Switch } from "@prismshadow/penguin-ui";
import type {
  WorldExplainPreset,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { explainWorldRouting } from "../api";
import { COMPATIBILITY_BADGE_META, friendlyWorldError } from "../api-meta";

interface ScenarioPill {
  preset: WorldExplainPreset;
  label: string;
  hint: string;
}

const SCENARIO_PILLS: readonly ScenarioPill[] = [
  { preset: "plain_group", label: "群里随便聊（没 @）", hint: "群友普通闲聊，没有点名机器人" },
  { preset: "mention_group", label: "群里有人 @ 机器人", hint: "群里有人显式 @ 了机器人提问" },
  { preset: "rich_parts", label: "带 @ 的图文消息", hint: "同时包含 @ 提及和图片/文字的富消息" },
  { preset: "channel_button", label: "点了卡片按钮", hint: "有人在频道里点了一下交互卡片按钮" },
  { preset: "topic_button", label: "话题里点按钮", hint: "有人在话题或子线程里点了交互按钮" },
  { preset: "board_event", label: "非聊天的看板通知", hint: "不支持聊天的只读看板消息（验证自动拦截）" },
];

const DECISION_META = {
  matched: { label: "会唤醒回复", tone: "success" },
  skipped: { label: "保持安静", tone: "neutral" },
  incompatible: { label: "类型不兼容", tone: "danger" },
} as const;

const ACTION_LABELS: Record<string, string> = {
  reply: "回复原消息",
  send: "直接发消息到群里",
  "interaction.ack": "响应按钮点击",
  react: "发一个表情回应",
  edit: "修改刚发出的消息",
  recall: "撤回消息",
};

/** Formats a capability TTL duration in milliseconds as a concise Chinese window label. */
function formatTtl(ttlMs?: number): string | null {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  const mins = Math.round(ttlMs / 60_000);
  if (mins >= 60) return `限时 ${Math.round(mins / 60)} 小时内`;
  if (mins >= 1) return `限时 ${mins} 分钟内`;
  return `限时 ${Math.max(1, Math.round(ttlMs / 1000))} 秒内`;
}

/** Summarizes the highest-priority routing verdict from an explain dry-run response. */
function getVerdict(result: WorldExplainResponse): {
  tone: "success" | "neutral" | "danger";
  headline: string;
  detail: string;
} {
  const matched = result.matches.find((m) => m.decision === "matched");
  if (matched) return { tone: "success", headline: "✅ 会唤醒 AI 回复", detail: matched.reason };
  const incompatible = result.matches.find((m) => m.decision === "incompatible");
  if (incompatible) {
    return { tone: "danger", headline: "⛔ 无法接入（类型不兼容）", detail: incompatible.reason };
  }
  const skipped = result.matches[0];
  return {
    tone: "neutral",
    headline: "⏭️ 保持安静（跳过）",
    detail: skipped?.reason || "当前规则不会因为这条消息打扰群聊。",
  };
}

/** Renders the scope/platform selectors, preset scenario pills, and dry-run trigger controls. */
function ExplainScenarioForm({
  scopes,
  selectedScopeKey,
  selectedScope,
  platform,
  preset,
  customText,
  overrideMention,
  mentioned,
  running,
  onSelectScope,
  onChangePlatform,
  onSelectPreset,
  onChangeText,
  onToggleMention,
  onRun,
}: {
  scopes: readonly WorldScopeNode[];
  selectedScopeKey: string;
  selectedScope: WorldScopeNode | null;
  platform: WorldPlatform | "board";
  preset: WorldExplainPreset;
  customText: string;
  overrideMention: boolean;
  mentioned: boolean;
  running: boolean;
  onSelectScope: (next: string) => void;
  onChangePlatform: (next: WorldPlatform | "board") => void;
  onSelectPreset: (next: WorldExplainPreset) => void;
  onChangeText: (next: string) => void;
  onToggleMention: (next: boolean) => void;
  onRun: () => void;
}) {
  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <FieldLabel>要测试哪个群聊</FieldLabel>
          <select
            value={selectedScopeKey}
            onChange={(e) => onSelectScope(e.target.value)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
          >
            <option value="">检查全部规则（不指定单个群）</option>
            {scopes.map((s) => (
              <option key={s.scopeKey} value={s.scopeKey}>
                [{s.platformLabel}] {s.chatLabel}
                {s.topicLabel ? ` / ${s.topicLabel}` : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <FieldLabel>模拟聊天软件</FieldLabel>
          <select
            value={preset === "board_event" ? "board" : platform}
            disabled={preset === "board_event" || Boolean(selectedScope)}
            onChange={(e) => onChangePlatform(e.target.value as WorldPlatform | "board")}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg disabled:opacity-60"
          >
            <option value="qq">QQ</option>
            <option value="feishu">飞书</option>
            <option value="telegram">Telegram</option>
            <option value="discord">Discord</option>
            <option value="wechat">微信</option>
            <option value="github">GitHub（代码仓）</option>
            <option value="board">只读看板（不支持聊天示例）</option>
          </select>
        </div>
      </div>

      <div className="space-y-1.5">
        <FieldLabel>点一个常见场景试试</FieldLabel>
        <div className="flex flex-wrap gap-1.5">
          {SCENARIO_PILLS.map((pill) => {
            const active = preset === pill.preset;
            return (
              <button
                key={pill.preset}
                type="button"
                title={pill.hint}
                onClick={() => onSelectPreset(pill.preset)}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  active
                    ? "border-accent bg-accent/12 font-medium text-fg"
                    : "border-line bg-surface-subtle/50 text-fg-subtle hover:bg-surface-subtle hover:text-fg"
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
        <Input
          value={customText}
          onChange={(e) => onChangeText(e.target.value)}
          placeholder="可选：自己编一句测试消息（留空直接用默认示例）"
        />
        <div className="flex items-center gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-1">
          <span className="whitespace-nowrap text-[11px] text-fg-subtle">假装有 @ 机器人</span>
          <Switch
            checked={
              overrideMention ? mentioned : preset !== "plain_group" && preset !== "board_event"
            }
            onChange={onToggleMention}
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-fg-muted">
          {SCENARIO_PILLS.find((p) => p.preset === preset)?.hint}
        </span>
        <Button variant="primary" size="sm" disabled={running} onClick={onRun}>
          {running ? "正在试跑…" : "开始模拟试跑"}
        </Button>
      </div>
    </div>
  );
}

/** Renders the simulation verdict, per-binding rule match reasons, available actions, and event metadata. */
function ExplainResultBreakdown({ result }: { result: WorldExplainResponse }) {
  const verdict = getVerdict(result);
  const verdictBoxClass =
    verdict.tone === "success"
      ? "border-emerald-500/40 bg-emerald-500/10"
      : verdict.tone === "danger"
        ? "border-red-500/40 bg-red-500/10"
        : "border-line bg-surface-subtle/60";

  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
      <div className={`space-y-1 rounded-xl border p-2.5 ${verdictBoxClass}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold text-fg">{verdict.headline}</span>
          <Badge tone="success" size="sm">
            纯模拟 · 未真发送
          </Badge>
        </div>
        <div className="text-xs leading-relaxed text-fg-subtle">{verdict.detail}</div>
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-fg">涉及的规则判断（{result.matches.length}）</div>
        <div className="space-y-1.5">
          {result.matches.map((m, idx) => {
            const meta = DECISION_META[m.decision];
            const compatMeta = m.compatibility ? COMPATIBILITY_BADGE_META[m.compatibility.status] : null;
            return (
              <div
                key={`${m.bindingName}-${idx}`}
                className="space-y-1 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={meta.tone} size="sm">
                      {meta.label}
                    </Badge>
                    <span className="font-medium text-fg">{m.bindingName}</span>
                  </div>
                  {compatMeta && m.compatibility?.status !== "compatible" && (
                    <Badge tone={compatMeta.tone} size="sm">
                      {compatMeta.label}
                    </Badge>
                  )}
                </div>
                <div className="leading-relaxed text-fg-subtle">{m.reason}</div>
                {m.compatibility && m.compatibility.warnings.length > 0 && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-400">
                    小提醒：{m.compatibility.warnings.join("；")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="space-y-1.5 border-t border-line/70 pt-2.5">
        <div className="text-xs font-medium text-fg">机器人此刻能做 / 不能做的动作</div>
        <div className="space-y-1.5">
          {result.actions.map((act) => {
            const ttl = formatTtl(act.ttlMs);
            return (
              <div
                key={act.name}
                className={`rounded-lg border px-2.5 py-2 text-xs ${
                  act.available ? "border-line/70 bg-surface" : "border-line/50 bg-surface-subtle/30 opacity-80"
                }`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={act.available ? "success" : "neutral"} size="sm">
                    {act.available ? "可以做" : "此刻不能"}
                  </Badge>
                  <span className="font-medium text-fg">{ACTION_LABELS[act.name] ?? act.name}</span>
                  {ttl && <span className="text-[11px] text-fg-muted">（{ttl}）</span>}
                </div>
                <div className="mt-0.5 text-[11px] leading-relaxed text-fg-muted">{act.reason}</div>
              </div>
            );
          })}
        </div>
      </div>

      <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-1.5 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none font-medium text-fg-subtle">开发者详情</summary>
        <div className="mt-1.5 space-y-0.5 font-mono">
          <div>
            eventType: {result.eventSummary.type} v{result.eventSummary.version}
          </div>
          <div>
            platform: {result.eventSummary.platform} · kind: {result.eventSummary.kind}
          </div>
          {result.eventSummary.hasParts && <div>partsCount: {result.eventSummary.partsCount ?? 0}</div>}
          <div>actions: {result.actions.map((a) => a.name).join(", ")}</div>
        </div>
      </details>
    </div>
  );
}

/** Interactive side-effect-free routing dry-run panel for testing World rules and capabilities. */
export function WorldExplainPanel({ overview }: { overview: WorldOverviewResponse }) {
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(
    overview.scopes[0]?.scopeKey ?? "",
  );
  const [platform, setPlatform] = useState<WorldPlatform | "board">(
    overview.scopes[0]?.platform ?? "discord",
  );
  const [preset, setPreset] = useState<WorldExplainPreset>("mention_group");
  const [customText, setCustomText] = useState("");
  const [overrideMention, setOverrideMention] = useState(false);
  const [mentioned, setMentioned] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<WorldExplainResponse | null>(null);

  const selectedScope = overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? null;

  const runExplain = async (nextPreset?: WorldExplainPreset) => {
    const activePreset = nextPreset ?? preset;
    setRunning(true);
    setError(null);
    try {
      const effectivePlatform =
        activePreset === "board_event" ? "board" : (selectedScope?.platform ?? platform);
      const res = await explainWorldRouting({
        preset: activePreset,
        ...(selectedScope && activePreset !== "board_event"
          ? { scopeKey: selectedScope.scopeKey }
          : {}),
        platform: effectivePlatform,
        ...(customText.trim() !== "" ? { text: customText.trim() } : {}),
        ...(overrideMention ? { mentioned } : {}),
      });
      setResult(res);
    } catch (err) {
      setError(friendlyWorldError(err, "模拟试跑暂时不可用，请稍后重试。"));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-3">
      <Notice tone="info">
        点下面任意一个生活场景，看看机器人<strong>如果收到这条消息会怎么做</strong>——纯模拟，
        <strong>绝对不会真的发消息给任何人，也不会消耗模型</strong>。
      </Notice>

      <ExplainScenarioForm
        scopes={overview.scopes}
        selectedScopeKey={selectedScopeKey}
        selectedScope={selectedScope}
        platform={platform}
        preset={preset}
        customText={customText}
        overrideMention={overrideMention}
        mentioned={mentioned}
        running={running}
        onSelectScope={(next) => {
          setSelectedScopeKey(next);
          const found = overview.scopes.find((s) => s.scopeKey === next);
          if (found) setPlatform(found.platform);
        }}
        onChangePlatform={setPlatform}
        onSelectPreset={(next) => {
          setPreset(next);
          setOverrideMention(false);
        }}
        onChangeText={setCustomText}
        onToggleMention={(next) => {
          setOverrideMention(true);
          setMentioned(next);
        }}
        onRun={() => void runExplain()}
      />

      {error && <Notice tone="danger">{error}</Notice>}
      {result && <ExplainResultBreakdown result={result} />}
    </div>
  );
}
