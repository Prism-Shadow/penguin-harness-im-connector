/**
 * Multi-color brand vector marks (Feishu, Telegram, Discord, QQ, WeChat, GitHub) and
 * Penguin-native line icons (`GlyphIcon` + `ICONS`) for World IM trees & simple controls.
 */
import type { ReactNode } from "react";
import { GlyphIcon, ICONS } from "@prismshadow/penguin-ui";
import type { WorldPlatform, WorldScopeNode } from "../../shared/vocabulary.js";

export type WorldReplyModeIconKind = "auto" | "mention" | "paused" | "unbound";

export type WorldIntentIconKey =
  | "sliders"
  | "shieldCheck"
  | "helpCircle"
  | "history"
  | "bubbleLines"
  | "robot"
  | "gitBranch"
  | "checkCircle"
  | "plug"
  | "users"
  | "sparkles"
  | "clock";

interface BrandGlyph {
  label: string;
  content: ReactNode;
}

const PLATFORM_BRANDS: Readonly<Record<WorldPlatform, BrandGlyph>> = {
  feishu: {
    label: "飞书",
    content: (
      <>
        <path
          fill="#00D6B9"
          d="M11.6 13.4c2.4-2.5 5.6-4.3 9.2-5 .6-.1 1 .5.8 1-1.9 5.1-6.1 9.1-11.5 10.6-1.4.4-2.9.4-4.2 0 2.4-1.7 4.4-4 5.7-6.6z"
        />
        <path
          fill="#3370FF"
          d="M3.8 4.4c-.6-.3-1.2.2-1.1.8 1 5.6 4.1 10.5 8.8 13.4 1.6 1 3.5 1.4 5.3 1.1-2-1.7-3.4-4-4-6.6-.9-3.6-4.1-6.7-9-8.7z"
        />
        <path
          fill="#1456F0"
          d="M12.8 13.1c.6 2.5 1.9 4.7 3.8 6.4-2.1.5-4.3.2-6.2-.8 1-1.8 1.8-3.7 2.4-5.6z"
        />
      </>
    ),
  },
  telegram: {
    label: "Telegram",
    content: (
      <>
        <circle cx="12" cy="12" r="10.5" fill="#26A5E4" />
        <path
          fill="#FFFFFF"
          d="M17.6 7.4 5.9 11.9c-.62.24-.6 1.12.03 1.33l2.92.98 1.13 3.55c.14.43.68.56 1 .24l1.62-1.62 3.12 2.3c.45.33 1.09.09 1.2-.46l1.73-9.82c.12-.66-.48-1.22-1.05-1z"
        />
        <path
          fill="#CFEBF9"
          d="M8.85 14.21 16 9.5l-5.15 5.45-.5 2.78-1.5-3.52z"
        />
      </>
    ),
  },
  discord: {
    label: "Discord",
    content: (
      <>
        <rect x="1.5" y="1.5" width="21" height="21" rx="5.5" fill="#5865F2" />
        <path
          fill="#FFFFFF"
          d="M17.3 7.2a12.4 12.4 0 0 0-3-.94l-.37.74a11.3 11.3 0 0 0-3.86 0l-.37-.74a12.4 12.4 0 0 0-3 .94C4.8 10.05 4.3 12.82 4.55 15.56a12.5 12.5 0 0 0 3.72 1.88l.8-1.3c-.44-.17-.86-.37-1.26-.6l.3-.24c2.42 1.12 5.36 1.12 7.78 0l.3.24c-.4.23-.82.43-1.26.6l.8 1.3a12.5 12.5 0 0 0 3.72-1.88c.3-3.18-.5-5.92-2.15-8.36z"
        />
        <circle cx="9.6" cy="12.6" r="1.25" fill="#5865F2" />
        <circle cx="14.4" cy="12.6" r="1.25" fill="#5865F2" />
      </>
    ),
  },
  qq: {
    label: "QQ",
    content: (
      <>
        <ellipse cx="8.6" cy="20.4" rx="2.9" ry="1.35" fill="#FFA726" />
        <ellipse cx="15.4" cy="20.4" rx="2.9" ry="1.35" fill="#FFA726" />
        <path
          fill="#1A1A1A"
          stroke="rgba(255,255,255,0.18)"
          strokeWidth="0.6"
          d="M12 2.2c-3.7 0-6.1 2.7-6.1 6.7 0 .8.1 1.5.25 2.1-1.2 1.25-2.05 3.1-2.05 4.65 0 .95.55 1.35 1.15 1.05.55-.28 1.05-1 1.45-1.75.7 2.4 2.65 4.25 5.3 4.25s4.6-1.85 5.3-4.25c.4.75.9 1.47 1.45 1.75.6.3 1.15-.1 1.15-1.05 0-1.55-.85-3.4-2.05-4.65.15-.6.25-1.3.25-2.1 0-4-2.4-6.7-6.1-6.7z"
        />
        <ellipse cx="12" cy="15.4" rx="4.3" ry="3.7" fill="#FFFFFF" />
        <path
          fill="#E62E2D"
          d="M6.3 11.4c1.7 1.15 3.7 1.7 5.7 1.7s4-.55 5.7-1.7c.2.65.25 1.35.1 1.95-1.7 1.05-3.7 1.55-5.8 1.55s-4.1-.5-5.8-1.55c-.15-.6-.1-1.3.1-1.95z"
        />
        <path
          fill="#E62E2D"
          d="M7.7 13.5h2.1v3.7c0 .35-.35.58-.68.42l-1.1-.52a.45.45 0 0 1-.32-.43V13.5z"
        />
        <ellipse cx="9.9" cy="7.5" rx="1.25" ry="1.65" fill="#FFFFFF" />
        <circle cx="10.2" cy="7.6" r="0.6" fill="#1A1A1A" />
        <ellipse cx="14.1" cy="7.5" rx="1.25" ry="1.65" fill="#FFFFFF" />
        <circle cx="13.8" cy="7.6" r="0.6" fill="#1A1A1A" />
        <path
          fill="#FFA726"
          d="M12 9.4c1.65 0 2.95.65 2.95 1.35S13.65 12.1 12 12.1s-2.95-.65-2.95-1.35S10.35 9.4 12 9.4z"
        />
      </>
    ),
  },
  wechat: {
    label: "微信",
    content: (
      <>
        <path
          fill="#07C160"
          d="M9.3 3.4C4.9 3.4 1.4 6.4 1.4 10.1c0 2.15 1.2 4.05 3.05 5.3l-.75 2.4 2.75-1.4c.92.25 1.88.38 2.85.38 4.35 0 7.9-3 7.9-6.68S13.65 3.4 9.3 3.4z"
        />
        <circle cx="6.7" cy="8.5" r="1.05" fill="#FFFFFF" />
        <circle cx="11.9" cy="8.5" r="1.05" fill="#FFFFFF" />
        <path
          fill="#E9FBF0"
          stroke="#07C160"
          strokeWidth="1.25"
          strokeLinejoin="round"
          d="M15.8 10.1c-3.55 0-6.45 2.4-6.45 5.35 0 2.95 2.9 5.35 6.45 5.35.75 0 1.5-.12 2.2-.33l2.2 1.1-.6-1.95c1.6-1.02 2.65-2.5 2.65-4.17 0-2.95-2.9-5.35-6.45-5.35z"
        />
        <circle cx="13.65" cy="14.6" r="0.95" fill="#07C160" />
        <circle cx="17.95" cy="14.6" r="0.95" fill="#07C160" />
      </>
    ),
  },
  github: {
    label: "GitHub",
    content: (
      <>
        <circle
          cx="12"
          cy="12"
          r="10.2"
          fill="#24292F"
          stroke="rgba(255,255,255,0.16)"
          strokeWidth="0.7"
        />
        <path
          fill="#FFFFFF"
          d="M9.64 20.15v-1.7c-2.62.57-3.17-1.12-3.17-1.12-.43-1.08-1.05-1.37-1.05-1.37-.86-.59.06-.58.06-.58.95.07 1.45.98 1.45.98.84 1.44 2.21 1.03 2.75.79.09-.61.33-1.03.6-1.26-2.09-.24-4.29-1.05-4.29-4.66 0-1.03.37-1.87.97-2.53-.1-.24-.42-1.2.09-2.5 0 0 .8-.25 2.61.97a9.1 9.1 0 0 1 4.76 0c1.81-1.22 2.61-.97 2.61-.97.51 1.3.19 2.26.09 2.5.61.66.97 1.5.97 2.53 0 3.62-2.2 4.42-4.3 4.65.34.29.64.87.64 1.75v2.15a9.4 9.4 0 0 1-4.79-.03z"
        />
      </>
    ),
  },
};

/** Renders the multi-color brand vector icon for a supported World IM/GitHub platform. */
export function WorldPlatformIcon({
  platform,
  size = 16,
  className = "",
  showTitle = true,
}: {
  platform: WorldPlatform;
  size?: number;
  className?: string;
  showTitle?: boolean;
}) {
  const brand = PLATFORM_BRANDS[platform] ?? PLATFORM_BRANDS.telegram;
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${className}`}
      title={showTitle ? brand.label : undefined}
      aria-hidden={!showTitle || undefined}
      data-platform-icon={platform}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        {brand.content}
      </svg>
    </span>
  );
}

/** Renders a Penguin-native glyph indicating whether a scope is a group, DM, topic, or GitHub item. */
export function WorldScopeKindIcon({
  scope,
  size = 14,
  className = "text-fg-muted",
}: {
  scope: WorldScopeNode;
  size?: number;
  className?: string;
}) {
  let d: string = ICONS.users;
  if (scope.platform === "github") {
    d = scope.scopeKey.includes("/pr/") ? ICONS.gitBranch : ICONS.hash;
  } else if (scope.chatKind === "private") {
    d = ICONS.user;
  } else if (scope.topicLabel) {
    d = ICONS.hash;
  }
  return <GlyphIcon d={d} size={size} className={`shrink-0 ${className}`} />;
}

/** Compact visual status indicator replacing verbose text in IM scope lists (tooltip shows full meaning). */
export function WorldReplyModeIcon({
  kind,
  label,
  size = 13,
}: {
  kind: WorldReplyModeIconKind;
  label: string;
  size?: number;
}) {
  if (kind === "mention") {
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-xs font-semibold text-tone-success-fg"
      >
        @
      </span>
    );
  }
  if (kind === "auto") {
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-tone-success-fg"
      >
        <GlyphIcon d={ICONS.zap} size={size} />
      </span>
    );
  }
  if (kind === "paused") {
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-fg-muted"
      >
        <GlyphIcon d={ICONS.pause} size={size} />
      </span>
    );
  }
  return (
    <span
      title={label}
      aria-label={label}
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-fg-subtle"
    >
      <GlyphIcon d={ICONS.eyeOff} size={size} />
    </span>
  );
}

const INTENT_GLYPH_MAP: Readonly<Record<WorldIntentIconKey, string>> = {
  sliders: ICONS.sliders,
  shieldCheck: ICONS.shieldCheck,
  helpCircle: ICONS.helpCircle,
  history: ICONS.history,
  bubbleLines: ICONS.bubbleLines,
  robot: ICONS.robot,
  gitBranch: ICONS.gitBranch,
  checkCircle: ICONS.checkCircle,
  plug: ICONS.plug,
  users: ICONS.users,
  sparkles: ICONS.sparkles,
  clock: ICONS.clock,
};

/** Renders a Penguin-native leading glyph for clickable AI intent suggestions. */
export function WorldIntentIcon({
  icon,
  size = 15,
  className = "text-fg-muted",
}: {
  icon: WorldIntentIconKey;
  size?: number;
  className?: string;
}) {
  return <GlyphIcon d={INTENT_GLYPH_MAP[icon] ?? ICONS.sparkles} size={size} className={`shrink-0 ${className}`} />;
}
