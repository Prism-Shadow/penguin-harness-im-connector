/**
 * Crisp platform brand marks (Feishu, Telegram, Discord, QQ, WeChat, GitHub) and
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
  color?: string;
  label: string;
  content: ReactNode;
}

const PLATFORM_BRANDS: Readonly<Record<WorldPlatform, BrandGlyph>> = {
  feishu: {
    color: "#3370FF",
    label: "飞书",
    content: (
      <>
        <path
          fill="currentColor"
          d="M4.2 5.4c3.8 1.2 7.3 3.7 9.6 7.1l4.8-3.2c.5-.3 1.1.1 1 .7-.7 4.2-3.4 7.7-7.4 9.2-3.4 1.3-7.3.6-9.8-1.9-.3-.3-.2-.8.2-.9 2.3-.7 4.3-2 5.9-3.7-2.2-1.8-3.7-4.2-4.7-6.7-.1-.4.1-.7.4-.6z"
        />
        <path
          fill="currentColor"
          fillOpacity="0.55"
          d="M9.7 3.6c3.2 1.1 5.9 3.1 7.7 5.7l-3.6 2.4C12.3 9 10.4 6.6 8 4.9c-.4-.3-.1-1 .4-1.1.4-.1.9-.2 1.3-.2z"
        />
      </>
    ),
  },
  telegram: {
    color: "#229ED9",
    label: "Telegram",
    content: (
      <path
        fill="currentColor"
        d="M21.4 4.3 3.1 11.4c-.9.35-.88 1.63.03 1.94l4.52 1.54 1.75 5.42c.24.74 1.17.95 1.7.38l2.56-2.72 4.68 3.43c.65.48 1.58.13 1.75-.66l2.63-15.14c.16-.89-.68-1.61-1.32-1.29zM9.4 14.3l8.6-5.7-6.6 7.1-.4 3-1.2-3.8-.4-.6z"
      />
    ),
  },
  discord: {
    color: "#5865F2",
    label: "Discord",
    content: (
      <path
        fill="currentColor"
        d="M19.3 5.3a16.8 16.8 0 0 0-4.1-1.3l-.5 1a15.3 15.3 0 0 0-5.4 0l-.5-1a16.8 16.8 0 0 0-4.1 1.3C2.1 9.2 1.4 13 1.7 16.8a17 17 0 0 0 5.1 2.6l1.1-1.8c-.6-.2-1.2-.5-1.7-.9l.4-.3c3.3 1.5 6.9 1.5 10.2 0l.4.3c-.5.4-1.1.7-1.7.9l1.1 1.8a17 17 0 0 0 5.1-2.6c.4-4.4-.7-8.2-2.4-11.5zM8.7 14.5c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2zm6.6 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2z"
      />
    ),
  },
  qq: {
    color: "#12B7F5",
    label: "QQ",
    content: (
      <path
        fill="currentColor"
        d="M12 2.4c-3.8 0-6.2 2.8-6.2 6.8 0 .7.1 1.3.2 1.9-1.1 1.2-1.9 2.9-1.9 4.3 0 .8.4 1.1.9.9.5-.2 1-.9 1.4-1.6.5 1.3 1.4 2.4 2.5 3.1-.9.4-1.5 1-1.5 1.6 0 .8 1.2 1.2 2.9 1.2.8 0 1.4-.1 1.7-.3.3.2.9.3 1.7.3 1.7 0 2.9-.4 2.9-1.2 0-.6-.6-1.2-1.5-1.6 1.1-.7 2-1.8 2.5-3.1.4.7.9 1.4 1.4 1.6.5.2.9-.1.9-.9 0-1.4-.8-3.1-1.9-4.3.1-.6.2-1.2.2-1.9 0-4-2.4-6.8-6.2-6.8zm-2 5.4a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8zm4 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8zm-2 2.4c1.3 0 2.3.5 2.3 1s-1 .9-2.3.9-2.3-.4-2.3-.9 1-1 2.3-1z"
      />
    ),
  },
  wechat: {
    color: "#07C160",
    label: "微信",
    content: (
      <path
        fill="currentColor"
        d="M9.4 4C5.3 4 2 6.8 2 10.2c0 2 1.1 3.7 2.8 4.8l-.7 2.2 2.5-1.3c.9.2 1.8.4 2.8.4h.5a5.6 5.6 0 0 1-.3-1.8c0-3.2 2.9-5.7 6.5-5.7.3 0 .6 0 .9.1C16.4 6.1 13.2 4 9.4 4zm-2.5 4.8a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8zm4.8 0a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8zm4.4 1.5c-3.2 0-5.8 2.2-5.8 4.9s2.6 4.9 5.8 4.9c.7 0 1.4-.1 2.1-.3l2 .9-.5-1.8c1.3-.9 2.1-2.2 2.1-3.7 0-2.7-2.6-4.9-5.7-4.9zm-2 4.1a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5zm4 0a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5z"
      />
    ),
  },
  github: {
    label: "GitHub",
    content: (
      <path
        fill="currentColor"
        d="M12 2.5a9.5 9.5 0 0 0-3 18.5c.47.09.64-.2.64-.45v-1.7c-2.62.57-3.17-1.12-3.17-1.12-.43-1.08-1.05-1.37-1.05-1.37-.86-.59.06-.58.06-.58.95.07 1.45.98 1.45.98.84 1.44 2.21 1.03 2.75.79.09-.61.33-1.03.6-1.26-2.09-.24-4.29-1.05-4.29-4.66 0-1.03.37-1.87.97-2.53-.1-.24-.42-1.2.09-2.5 0 0 .8-.25 2.61.97a9.1 9.1 0 0 1 4.76 0c1.81-1.22 2.61-.97 2.61-.97.51 1.3.19 2.26.09 2.5.61.66.97 1.5.97 2.53 0 3.62-2.2 4.42-4.3 4.65.34.29.64.87.64 1.75v2.59c0 .25.17.55.65.45A9.5 9.5 0 0 0 12 2.5z"
      />
    ),
  },
};

/** Renders the brand vector icon for a supported World IM/GitHub platform. */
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
      className={`inline-flex shrink-0 items-center justify-center ${brand.color ? "" : "text-fg"} ${className}`}
      style={brand.color ? { color: brand.color } : undefined}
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
