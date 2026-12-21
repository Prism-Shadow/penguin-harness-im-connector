/**
 * Interactive Pending Questions Strip ("待确认提问"):
 * Renders clean ruled rows with desktop click-to-answer option buttons.
 */
import { useState } from "react";
import {
  Button,
  Dot,
  ListRow,
  RuledSection,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
} from "../../shared/vocabulary.js";
import { answerWorldQuestion } from "../api";
import { friendlyWorldError } from "../api-meta";

const QUESTION_STATUS_META: Readonly<
  Record<WorldQuestionStatus, { label: string; tone: "attention" | "success" | "neutral" }>
> = {
  pending: { label: "待回答", tone: "attention" },
  answered: { label: "已回答", tone: "success" },
  expired: { label: "已超时", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

function formatQuestionAnsweredBy(answeredBy?: string): string | undefined {
  const trimmed = answeredBy?.trim();
  if (!trimmed) return undefined;
  return trimmed === "local_desktop" ? "电脑端" : trimmed;
}

export interface WorldQuestionsStripProps {
  questions: readonly WorldQuestionRecord[];
  scopeLabelByKey: ReadonlyMap<string, string>;
  busy: boolean;
  onRefresh: () => Promise<void>;
}

export function WorldQuestionsStrip({
  questions,
  scopeLabelByKey,
  busy,
  onRefresh,
}: WorldQuestionsStripProps) {
  const [answeringQuestionId, setAnsweringQuestionId] = useState<string | null>(null);

  if (questions.length === 0) {
    return null;
  }

  const handleAnswerQuestion = async (
    question: WorldQuestionRecord,
    opt: WorldQuestionOption,
  ) => {
    setAnsweringQuestionId(question.id);
    try {
      const res = await answerWorldQuestion(question.id, opt.id);
      if (res.duplicate) {
        toastSuccess("该提问已回答");
      } else {
        toastSuccess(res.summary || `已选择：${opt.label}`);
      }
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "提交回答失败，请稍后重试。"));
    } finally {
      setAnsweringQuestionId(null);
    }
  };

  const pendingCount = questions.filter((q) => q.status === "pending").length;

  return (
    <RuledSection
      title="待确认提问"
      count={pendingCount > 0 ? pendingCount : questions.length}
      level={3}
      info="AI 发起的选择题，在电脑端或群聊中任一处点选后结果实时同步。"
    >
      <div className="divide-y divide-line-muted">
        {questions.map((q) => {
          const statusMeta = QUESTION_STATUS_META[q.status] ?? QUESTION_STATUS_META.pending;
          const scopeDisplay = scopeLabelByKey.get(q.scopeKey) ?? q.scopeKey;
          const chosenOpt = q.options.find((o) => o.id === q.selectedOptionId);
          const chosenLabel = chosenOpt?.label || q.answerText || q.selectedOptionId || "已确认";
          const answeredBy = formatQuestionAnsweredBy(q.answeredBy);
          const descParts = [scopeDisplay];
          if (q.status === "answered") {
            descParts.push(`已选：${chosenLabel}${answeredBy ? `（${answeredBy}）` : ""}`);
          } else if (q.status === "expired") {
            descParts.push("已超时");
          }

          return (
            <ListRow
              key={q.id}
              leading={<Dot tone={statusMeta.tone} />}
              title={q.question}
              description={descParts.join(" · ")}
              meta={q.status !== "pending" ? statusMeta.label : undefined}
              trailing={
                q.status === "pending" ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {q.options.map((opt) => (
                      <Button
                        key={opt.id}
                        variant="secondary"
                        size="sm"
                        disabled={busy || answeringQuestionId === q.id}
                        title={opt.description}
                        onClick={() => void handleAnswerQuestion(q, opt)}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </div>
                ) : undefined
              }
            />
          );
        })}
      </div>
    </RuledSection>
  );
}
