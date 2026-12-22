/**
 * Dry-run result & multi-step execution summary panel used by `ExtensionDryRunTab`.
 */
import {
  Dot,
  KeyValue,
  KeyValueRow,
  ListRow,
  Notice,
  RuledSection,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionDryRunResult,
  WorldExtensionDryRunStepResult,
} from "../../../shared/vocabulary.js";
import {
  EXTENSION_HOOK_LABELS,
  resolveExtensionDecisionSummary,
} from "./extension-helpers";

function DryRunResultBox({
  label,
  content,
  muted = false,
}: {
  label: string;
  content: string;
  muted?: boolean;
}) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-fg-muted">{label}</div>
      <pre
        className={`${muted ? "max-h-40 text-fg-muted" : "max-h-44 break-words text-fg"} overflow-auto whitespace-pre-wrap rounded-md border border-line-muted bg-surface px-3 py-2 font-mono text-xs`}
      >
        {content}
      </pre>
    </div>
  );
}

function DryRunStepsSummary({ steps }: { steps: readonly WorldExtensionDryRunStepResult[] }) {
  return (
    <div className="space-y-1.5" data-testid="extension-dry-run-steps">
      <div className="text-xs font-medium text-fg-muted">分步执行结果 ({steps.length})</div>
      <div className="divide-y divide-line-muted rounded-md border border-line-muted">
        {steps.map((step) => {
          const stepSummary = resolveExtensionDecisionSummary(step.decision);
          const hookLabel = EXTENSION_HOOK_LABELS[step.hook] ?? step.hook;
          const detail =
            step.error ||
            step.repliedText ||
            step.handoffPrompt ||
            (step.logs.length > 0 ? step.logs[0] : undefined);
          return (
            <ListRow
              key={`${step.index}:${step.hook}`}
              leading={<Dot tone={step.error ? "danger" : stepSummary.tone} />}
              title={`步骤 ${step.index + 1} · ${hookLabel}`}
              meta={step.error ? "执行异常" : stepSummary.label}
              description={detail}
              trailing={
                <span className="font-mono text-xs tabular-nums text-fg-muted">
                  {step.durationMs}ms
                </span>
              }
            />
          );
        })}
      </div>
    </div>
  );
}

export function DryRunResultPanel({ result }: { result: WorldExtensionDryRunResult }) {
  const summary = resolveExtensionDecisionSummary(result.decision);
  const hookLabel = EXTENSION_HOOK_LABELS[result.hook] ?? result.hook;
  const textOverride =
    result.decision.action === "modify" ? result.decision.textOverride : undefined;
  const reason =
    "reason" in result.decision && typeof result.decision.reason === "string"
      ? result.decision.reason
      : undefined;

  return (
    <RuledSection title="试跑结果" level={3}>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-muted bg-surface-muted/40 px-3 py-2">
          <span className="inline-flex items-center gap-2 text-sm font-medium text-fg">
            <Dot tone={result.ok ? summary.tone : "danger"} />
            <span>{result.ok ? summary.label : "执行异常"}</span>
            <span className="text-xs font-normal text-fg-muted">· {hookLabel}</span>
          </span>
          <span className="font-mono text-xs tabular-nums text-fg-muted">
            耗时 {result.durationMs}ms
          </span>
        </div>

        {(reason || !result.ok) && (
          <KeyValue size="xs">
            <KeyValueRow label="判定动作" mono>
              {result.decision.action}
            </KeyValueRow>
            {reason && <KeyValueRow label="说明">{reason}</KeyValueRow>}
          </KeyValue>
        )}

        {result.repliedText && (
          <DryRunResultBox label="0 Token 秒回内容" content={result.repliedText} />
        )}
        {result.handoffPrompt && (
          <DryRunResultBox label="转交 AI 提示词" content={result.handoffPrompt} />
        )}
        {textOverride && <DryRunResultBox label="改写后正文" content={textOverride} />}

        {result.error && (
          <Notice tone="danger">
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">
              {result.error}
            </pre>
          </Notice>
        )}

        {Array.isArray(result.steps) && result.steps.length > 0 && (
          <DryRunStepsSummary steps={result.steps} />
        )}

        {result.logs.length > 0 && (
          <DryRunResultBox
            label={`执行日志 (${result.logs.length})`}
            content={result.logs.join("\n")}
            muted
          />
        )}
      </div>
    </RuledSection>
  );
}
