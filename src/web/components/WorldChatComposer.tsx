/**
 * Editable inline AI chat composer for `WorldSimpleView`.
 * Supports external prefill focus (`focusToken`), Enter-to-send / Shift+Enter
 * newline, IME composition safety, and quiet last-sent session feedback.
 */
import { useEffect, useRef, type KeyboardEvent } from "react";
import { Button, Dot, GlyphIcon, ICONS, TextAction } from "@prismshadow/penguin-ui";

export interface WorldChatComposerProps {
  draft: string;
  onDraftChange: (next: string) => void;
  focusToken?: number;
  sending?: boolean;
  placeholder?: string;
  inspirations?: readonly { label: string; prompt: string }[];
  onPickInspiration?: (prompt: string) => void;
  lastSentNote?: string | null;
  lastSentSessionId?: string | null;
  onOpenSession?: (sessionId: string) => void;
  onSend: () => void | Promise<void>;
}

const DEFAULT_PLACEHOLDER = "直接告诉 AI 你想做什么，点下方快捷项可先填入再修改…";

export function WorldChatComposer({
  draft,
  onDraftChange,
  focusToken = 0,
  sending = false,
  placeholder = DEFAULT_PLACEHOLDER,
  inspirations,
  onPickInspiration,
  lastSentNote,
  lastSentSessionId,
  onOpenSession,
  onSend,
}: WorldChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!focusToken || focusToken <= 0) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [focusToken]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!draft.trim() || sending) return;
    void onSend();
  };

  const canSend = Boolean(draft.trim()) && !sending;

  return (
    <div className="space-y-2">
      <textarea
        ref={textareaRef}
        rows={3}
        aria-label="发送给 AI 的消息"
        placeholder={placeholder}
        value={draft}
        disabled={sending}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={handleKeyDown}
        className="w-full resize-y rounded-control border border-line bg-control px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none disabled:opacity-60"
      />

      {inspirations && inspirations.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="快捷表达示例">
          <span className="text-xs text-fg-muted">例如这样说：</span>
          {inspirations.map((item) => {
            const active = draft === item.prompt;
            return (
              <button
                key={item.label}
                type="button"
                disabled={sending}
                onClick={() => onPickInspiration?.(item.prompt)}
                className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors disabled:opacity-60 ${
                  active
                    ? "border-line-emphasis bg-surface-muted text-fg"
                    : "border-line bg-surface-muted/60 text-fg-subtle hover:border-line-emphasis hover:text-fg"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg-muted">
          {lastSentNote ? (
            <>
              <Dot tone="success" />
              <span className="truncate">{lastSentNote}</span>
              {lastSentSessionId && onOpenSession && (
                <TextAction onClick={() => onOpenSession(lastSentSessionId)}>
                  查看对话
                </TextAction>
              )}
            </>
          ) : (
            <span className="text-fg-subtle">Enter 发送 · Shift+Enter 换行</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {draft.length > 0 && !sending && (
            <TextAction onClick={() => onDraftChange("")}>清空</TextAction>
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={!canSend}
            onClick={() => void onSend()}
          >
            <GlyphIcon d={ICONS.paperPlane} size={13} />
            <span>{sending ? "发送中…" : "发送给 AI"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
