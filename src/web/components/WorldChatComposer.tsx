/**
 * Lightweight inspiration pill bar for `WorldSimpleView` and `WorldUnboundSessionPane`.
 * Deliberately renders ZERO duplicate `<textarea>` or send button — clicking any intent
 * or inspiration pill directly prefills Penguin's single native bottom chat composer.
 */
import type { SimpleIntentInspiration } from "./WorldSimpleIntents";

export interface WorldChatComposerProps {
  draft?: string;
  inspirations?: readonly SimpleIntentInspiration[];
  onPickInspiration?: (prompt: string) => void;
  /** @deprecated Legacy props kept optional for backwards compatibility; host composer owns text input. */
  onDraftChange?: (next: string) => void;
  focusToken?: number;
  sending?: boolean;
  placeholder?: string;
  lastSentNote?: string | null;
  lastSentSessionId?: string | null;
  onOpenSession?: (sessionId: string) => void;
  onSend?: () => void | Promise<void>;
}

export function WorldChatComposer({
  draft = "",
  inspirations,
  onPickInspiration,
}: WorldChatComposerProps) {
  if (!inspirations || inspirations.length === 0) return null;

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5" aria-label="快捷表达示例">
      <span className="text-xs text-fg-muted">例如这样说：</span>
      {inspirations.map((item) => {
        const active = draft === item.prompt;
        return (
          <button
            key={item.label}
            type="button"
            onClick={() => onPickInspiration?.(item.prompt)}
            className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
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
  );
}
