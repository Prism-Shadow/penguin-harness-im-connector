/**
 * Collapsible multi-step dry-run sequence builder for `ExtensionDryRunTab`:
 * Queues 2–5 sequential events (trigger text or buttonId + optional `mockSessionText`)
 * sharing temporary KV state in one zero-side-effect `steps: [...]` dry-run call.
 */
import { Button, ChoiceGroup, CollapsibleSection, Input, TextAction } from "@prismshadow/penguin-ui";

export interface DryRunSequenceStep {
  id: string;
  kind: "message" | "interaction";
  text: string;
  buttonId: string;
  mockSessionText: string;
}

export interface DryRunStepsEditorProps {
  steps: readonly DryRunSequenceStep[];
  defaultCommandText: string;
  disabled: boolean;
  onChange: (next: DryRunSequenceStep[]) => void;
}

const STEP_KIND_OPTIONS = [
  { value: "message", label: "消息/指令" },
  { value: "interaction", label: "按钮点击" },
] as const;

const MAX_STEPS = 5;

function makeStep(index: number, kind: "message" | "interaction", text: string): DryRunSequenceStep {
  return {
    id: `step-${Date.now()}-${index}`,
    kind,
    text: kind === "message" ? text : "",
    buttonId: kind === "interaction" ? `action_${index + 1}` : "",
    mockSessionText: "",
  };
}

export function DryRunStepsEditor({
  steps,
  defaultCommandText,
  disabled,
  onChange,
}: DryRunStepsEditorProps) {
  const update = (idx: number, patch: Partial<DryRunSequenceStep>) => {
    onChange(steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };
  const initTwo = () => onChange([makeStep(0, "message", defaultCommandText), makeStep(1, "interaction", "")]);
  const addStep = () => {
    if (steps.length < MAX_STEPS) onChange([...steps, makeStep(steps.length, "message", defaultCommandText)]);
  };
  const removeStep = (idx: number) => {
    const next = steps.filter((_, i) => i !== idx);
    onChange(next.length < 2 ? [] : next);
  };

  return (
    <div data-testid="extension-dry-run-steps-editor">
      <CollapsibleSection
        title="多步连续试跑（共享临时状态）"
        meta={steps.length > 0 ? `已编排 ${steps.length} 步` : "可选 · 2–5 步串联"}
        defaultOpen={steps.length > 0}
      >
        <div className="space-y-3 p-3">
          <p className="text-xs text-fg-muted">
            按顺序连续执行多步事件并共享临时状态（如先发指令再点按钮），不写入真实数据。
          </p>
          {steps.length === 0 ? (
            <Button size="sm" disabled={disabled} onClick={initTwo}>
              + 编排多步序列（2 步）
            </Button>
          ) : (
            <>
              <div className="divide-y divide-line-muted rounded-md border border-line-muted">
                {steps.map((step, idx) => (
                  <div key={step.id} className="space-y-2 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-fg">步骤 {idx + 1}</span>
                      <div className="flex items-center gap-2">
                        <ChoiceGroup
                          shape="chip"
                          size="sm"
                          aria-label={`步骤 ${idx + 1} 类型`}
                          value={step.kind}
                          onChange={(v) => update(idx, { kind: v as "message" | "interaction" })}
                          options={STEP_KIND_OPTIONS}
                        />
                        {steps.length > 2 && (
                          <TextAction disabled={disabled} onClick={() => removeStep(idx)}>移除</TextAction>
                        )}
                      </div>
                    </div>
                    <Input
                      size="sm"
                      aria-label={step.kind === "interaction" ? `步骤 ${idx + 1} 按钮 ID` : `步骤 ${idx + 1} 触发文本`}
                      value={step.kind === "interaction" ? step.buttonId : step.text}
                      disabled={disabled}
                      placeholder={step.kind === "interaction" ? "按钮 ID，如 confirm_digest" : `指令或消息文本，如 ${defaultCommandText}`}
                      onChange={(e) =>
                        update(idx, step.kind === "interaction" ? { buttonId: e.target.value } : { text: e.target.value })
                      }
                    />
                    <Input
                      size="sm"
                      aria-label={`步骤 ${idx + 1} 模拟 AI 返回`}
                      value={step.mockSessionText}
                      disabled={disabled}
                      placeholder="可选：本步 mockSessionText"
                      onChange={(e) => update(idx, { mockSessionText: e.target.value })}
                    />
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button size="sm" disabled={disabled || steps.length >= MAX_STEPS} onClick={addStep}>
                  + 添加步骤 ({steps.length}/{MAX_STEPS})
                </Button>
                <TextAction disabled={disabled} onClick={() => onChange([])}>清空序列</TextAction>
              </div>
            </>
          )}
        </div>
      </CollapsibleSection>
    </div>
  );
}
