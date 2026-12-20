/**
 * Collapsible form for creating/updating a dual-direction hook filter rule.
 */
import { useEffect, useState } from "react";
import { Badge, Button, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldInboundFilterKind,
} from "../../shared/vocabulary.js";
import {
  createWorldFilterFromPreset,
  listWorldFilterPresets,
  type CreateWorldFilterFromPresetResponse,
  type UpsertWorldFilterInput,
  type WorldFilterPresetItem,
} from "../api";
import { copyWorldText, friendlyWorldError } from "../api-meta";
import { DEFAULT_WORLD_FILTER_PRESETS, resolveEffectiveFilterPresets } from "./filter-preset-meta";

export interface FilterRuleFormProps {
  bindings: readonly WorldBindingRecord[];
  defaultScopeKey: string;
  busy: boolean;
  onSubmit: (input: UpsertWorldFilterInput) => Promise<void>;
  onCancel: () => void;
  onRefresh?: () => Promise<void>;
  onPresetCreated?: (res: CreateWorldFilterFromPresetResponse) => Promise<void> | void;
}

export function FilterRuleForm({
  bindings,
  defaultScopeKey,
  busy,
  onSubmit,
  onCancel,
  onRefresh,
  onPresetCreated,
}: FilterRuleFormProps) {
  const [presets, setPresets] = useState<readonly WorldFilterPresetItem[]>(
    DEFAULT_WORLD_FILTER_PRESETS,
  );
  const [creatingPresetId, setCreatingPresetId] = useState<string | null>(null);
  const [presetFeedback, setPresetFeedback] = useState<{
    title: string;
    filterName: string;
    scriptPath: string;
  } | null>(null);
  const [direction, setDirection] = useState<WorldHookFilterDirection>("inbound");
  const [name, setName] = useState("");
  const [bindingName, setBindingName] = useState("");
  const [scopeKey, setScopeKey] = useState(defaultScopeKey || "*");
  const [kind, setKind] = useState<WorldInboundFilterKind>("command");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [timeoutMs, setTimeoutMs] = useState("5000");
  const [debounceMs, setDebounceMs] = useState("4000");
  const [onError, setOnError] = useState<WorldHookFilterOnError>("drop");

  useEffect(() => {
    let cancelled = false;
    void listWorldFilterPresets()
      .then((res) => {
        if (!cancelled) {
          setPresets(resolveEffectiveFilterPresets(res?.presets));
        }
      })
      .catch(() => {
        // Keep instant static fallback metadata when offline or endpoint unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleCreatePreset = async (preset: WorldFilterPresetItem) => {
    const targetScopeKey = scopeKey.trim() || defaultScopeKey || "*";
    setCreatingPresetId(preset.id);
    try {
      const res = await createWorldFilterFromPreset({
        presetId: preset.id,
        scopeKey: targetScopeKey,
        enabled: true,
      });
      const filterName = res.filter?.name || preset.defaultName;
      const scriptPath = res.scriptPath || "";
      setPresetFeedback({
        title: preset.title,
        filterName,
        scriptPath,
      });
      toastSuccess(
        scriptPath
          ? `已一键创建「${preset.title}」，可编辑脚本：${scriptPath}`
          : `已一键创建「${preset.title}」（${filterName}）`,
      );
      await onPresetCreated?.(res);
      await onRefresh?.();
    } catch (err) {
      toastError(friendlyWorldError(err, "一键创建预设过滤规则失败，请稍后重试。"));
    } finally {
      setCreatingPresetId(null);
    }
  };

  const handleCopyScriptPath = async (scriptPath: string) => {
    const ok = await copyWorldText(scriptPath);
    if (ok) toastSuccess("已复制脚本路径");
    else toastError("复制失败，请手动选中复制。");
  };

  const handleDirectionChange = (nextDirection: WorldHookFilterDirection) => {
    setDirection(nextDirection);
    if (nextDirection === "outbound") {
      setKind("command");
      if (onError === "dispatch") setOnError("drop");
    } else if (onError === "send") {
      setOnError("drop");
    }
  };

  const handleBindingChange = (nextBindingName: string) => {
    setBindingName(nextBindingName);
    if (nextBindingName) {
      const matched = bindings.find((b) => b.name === nextBindingName);
      if (matched) setScopeKey(matched.scopeKey);
    }
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toastError("请先填写过滤规则名称。");
      return;
    }
    const effectiveKind: WorldInboundFilterKind = direction === "outbound" ? "command" : kind;
    let config: Record<string, unknown>;
    if (effectiveKind === "debounce") {
      const parsedWindow = Number(debounceMs);
      const windowMs =
        Number.isFinite(parsedWindow) && parsedWindow >= 200 ? Math.round(parsedWindow) : 4000;
      config = { windowMs };
    } else {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        toastError("请先填写要执行的脚本命令。");
        return;
      }
      const args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
      const parsedTimeout = Number(timeoutMs);
      config = {
        command: trimmedCommand,
        ...(args.length > 0 ? { args } : {}),
        ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
          ? { timeoutMs: Math.round(parsedTimeout) }
          : {}),
      };
    }

    await onSubmit({
      name: trimmedName,
      scopeKey: scopeKey.trim() || defaultScopeKey || "*",
      direction,
      ...(bindingName.trim() ? { bindingName: bindingName.trim() } : {}),
      kind: effectiveKind,
      config,
      onError,
      enabled: true,
    });
  };

  return (
    <div className="space-y-2.5 rounded-lg border border-line bg-surface p-2.5">
      <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-fg">一键使用预设模板</span>
            <Badge tone="info" size="sm">
              零代码
            </Badge>
          </div>
          <span className="text-[11px] text-fg-muted">
            作用范围：<code className="font-mono text-fg">{scopeKey.trim() || defaultScopeKey || "*"}</code>
          </span>
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {presets.map((preset) => {
            const isCreating = creatingPresetId === preset.id;
            return (
              <div
                key={preset.id}
                className="flex flex-col justify-between gap-1.5 rounded-md border border-line/70 bg-surface p-2"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="text-xs font-medium text-fg">{preset.title}</span>
                    <Badge tone={preset.direction === "outbound" ? "attention" : "info"} size="sm">
                      {preset.direction === "outbound" ? "被动发送" : "被动接收"}
                    </Badge>
                  </div>
                  <p className="text-[11px] leading-snug text-fg-muted">{preset.description}</p>
                  <p className="text-[10px] text-fg-subtle">{preset.sampleBehavior}</p>
                </div>
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="truncate font-mono text-[10px] text-fg-muted">
                    {preset.defaultName}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || creatingPresetId !== null}
                    onClick={() => void handleCreatePreset(preset)}
                  >
                    {isCreating ? "创建中…" : "一键创建"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
        {presetFeedback && (
          <Notice tone="info">
            <div className="space-y-1 text-[11px]">
              <div className="font-medium text-fg">
                已创建预设「{presetFeedback.title}」（规则名：{presetFeedback.filterName}）
              </div>
              {presetFeedback.scriptPath ? (
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 break-all font-mono text-[11px] text-fg-subtle">
                    可编辑脚本：{presetFeedback.scriptPath}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleCopyScriptPath(presetFeedback.scriptPath)}
                  >
                    复制路径
                  </Button>
                </div>
              ) : (
                <div className="text-fg-muted">内置防抖合批规则已生效，无需本地脚本文件。</div>
              )}
            </div>
          </Notice>
        )}
      </div>

      <div className="border-t border-line/60 pt-2 text-xs font-medium text-fg">
        或自定义新增过滤规则
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">过滤方向</span>
          <select
            aria-label="过滤方向"
            value={direction}
            onChange={(e) => handleDirectionChange(e.target.value as WorldHookFilterDirection)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <option value="inbound">被动接收（进 AI 前）</option>
            <option value="outbound">被动发送（发出前）</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">规则名称</span>
          <input
            type="text"
            aria-label="规则名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={direction === "outbound" ? "例如：mask-internal-ip" : "例如：sample-30pct"}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">绑定专属（可选）</span>
          <select
            aria-label="挂载到绑定"
            value={bindingName}
            onChange={(e) => handleBindingChange(e.target.value)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <option value="">按空间/通配生效（不限单条绑定）</option>
            {bindings.map((b) => (
              <option key={b.name} value={b.name}>
                绑定专属：{b.name}（{b.chatLabel}
                {b.topicLabel ? ` / ${b.topicLabel}` : ""}）
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">
            作用范围（scopeKey 或通配 *）
          </span>
          <input
            type="text"
            aria-label="作用范围"
            value={scopeKey}
            onChange={(e) => setScopeKey(e.target.value)}
            placeholder="* 或 telegram/* 或具体 scopeKey"
            className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">规则类型</span>
          <select
            aria-label="规则类型"
            value={direction === "outbound" ? "command" : kind}
            onChange={(e) => setKind(e.target.value as WorldInboundFilterKind)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <option value="command">自定义脚本</option>
            {direction === "inbound" && <option value="debounce">连发防抖</option>}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">脚本异常兜底策略</span>
          <select
            aria-label="异常兜底策略"
            value={onError}
            onChange={(e) => setOnError(e.target.value as WorldHookFilterOnError)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <option value="drop">异常安全拦截（推荐）</option>
            {direction === "inbound" ? (
              <option value="dispatch">异常时仍放行进 AI</option>
            ) : (
              <option value="send">异常时照常发出（不推荐）</option>
            )}
          </select>
        </label>
      </div>

      {direction === "inbound" && kind === "debounce" ? (
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-fg-subtle">合批等待窗口（毫秒）</span>
          <input
            type="number"
            aria-label="合批等待窗口（毫秒）"
            min={200}
            step={500}
            value={debounceMs}
            onChange={(e) => setDebounceMs(e.target.value)}
            className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          />
        </label>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="space-y-1 sm:col-span-2">
            <span className="block text-[11px] font-medium text-fg-subtle">脚本命令</span>
            <input
              type="text"
              aria-label="脚本命令"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={
                direction === "outbound"
                  ? "例如：node ./scripts/mask-ip.mjs"
                  : "例如：node ./scripts/sample-30pct.mjs"
              }
              className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium text-fg-subtle">超时（毫秒）</span>
            <input
              type="number"
              aria-label="超时时间（毫秒）"
              min={200}
              step={500}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
              className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
          </label>
          <label className="space-y-1 sm:col-span-3">
            <span className="block text-[11px] font-medium text-fg-subtle">
              命令参数（空格分隔，可选）
            </span>
            <input
              type="text"
              aria-label="命令参数"
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              placeholder="例如：--strict --redact-ip"
              className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
          </label>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-fg-muted">
          脚本在独立子进程执行，绝不传入任何平台密钥或 Token。
        </span>
        <div className="flex items-center gap-1.5">
          <Button variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={
              busy ||
              !name.trim() ||
              ((direction === "outbound" || kind === "command") && !command.trim())
            }
            onClick={() => void handleSave()}
          >
            {busy ? "保存中…" : "保存过滤规则"}
          </Button>
        </div>
      </div>
    </div>
  );
}
