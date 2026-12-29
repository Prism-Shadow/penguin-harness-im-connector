/**
 * Official-geometry brand vector marks (Feishu/Lark, Telegram, Discord, QQ, WeChat, GitHub)
 * sourced from official/Iconify public vector paths (zero external runtime deps), plus
 * Penguin-native line icons (`GlyphIcon` + `ICONS`) for World IM trees & controls.
 */
import { useState, type ReactNode } from "react";
import { GlyphIcon, ICONS } from "@prismshadow/penguin-ui";
import type { WorldAvatarTargetKind, WorldPlatform, WorldScopeNode } from "../../shared/vocabulary.js";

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
  viewBox: string;
  content: ReactNode;
}

const PLATFORM_BRANDS: Readonly<Record<WorldPlatform, BrandGlyph>> = {
  /** Official Feishu / Lark 3-tone brand mark (feishucdn favicon-logo.svg). */
  feishu: {
    label: "飞书",
    viewBox: "0 0 16 16",
    content: (
      <>
        <path
          fill="#00D6B9"
          d="M8.56 8.26L9.81 7.03c.3-.29.66-.56 1.07-.77.22-.11.46-.21.7-.29-.27-1.07-.77-2.06-1.46-2.92-.13-.17-.34-.26-.55-.26H3.95c-.06 0-.11.05-.11.11 0 .03.02.06.04.08 1.92 1.41 3.52 3.22 4.67 5.3z"
        />
        <path
          fill="#3370FF"
          d="M6.32 13.22c2.91 0 5.44-1.6 6.76-3.97l.14-.26c-.28.53-.69.96-1.22 1.27-.58.33-1.25.44-1.91.35-.73-.1-1.56-.37-2.48-.76l-1.08-.49c-1.73-.86-3.29-2.02-4.61-3.43-.04-.04-.11-.04-.15 0-.02.02-.03.05-.03.08v5.37c0 .23.12.45.31.58 1.26.85 2.75 1.29 4.27 1.29z"
        />
        <path
          fill="#133C9A"
          d="M14.87 6.22c-.98-.48-2.1-.58-3.16-.29-.52.14-1.01.36-1.46.65-.22.14-.42.31-.61.49L8.51 8.31c-.48.44-1.03.84-1.66 1.18l.75.34c.84.36 1.62.62 2.34.76.76.14 1.54.03 2.21-.38.45-.27.83-.69 1.07-1.22l.75-1.5c.22-.48.52-.91.9-1.27z"
        />
      </>
    ),
  },
  /** Official Telegram mark (Iconify logos:telegram). */
  telegram: {
    label: "Telegram",
    viewBox: "0 0 256 256",
    content: (
      <>
        <circle cx="128" cy="128" r="128" fill="#229ED9" />
        <path
          fill="#FFFFFF"
          d="M57.94 126.65q55.98-24.38 74.64-32.15c35.56-14.79 42.94-17.35 47.76-17.44 1.06-.02 3.42.25 4.96 1.49 1.28 1.05 1.64 2.47 1.82 3.47.16 1 .38 3.27.2 5.04-1.92 20.24-10.26 69.36-14.5 92.03-1.78 9.59-5.32 12.81-8.74 13.12-7.44.68-13.08-4.91-20.28-9.63-11.26-7.39-17.62-11.98-28.56-19.19-12.64-8.33-4.44-12.91 2.76-20.39 1.88-1.96 34.64-31.75 35.26-34.45.08-.34.16-1.6-.6-2.26-.74-.67-1.84-.44-2.64-.26-1.14.26-19.12 12.15-54 35.69-5.1 3.51-9.72 5.22-13.88 5.13-4.56-.1-13.36-2.58-19.9-4.71-8-2.61-14.38-3.98-13.82-8.41.28-2.3 3.46-4.66 9.52-7.07z"
        />
      </>
    ),
  },
  /** Official Discord Clyde mark (Iconify logos:discord-icon). */
  discord: {
    label: "Discord",
    viewBox: "0 0 256 256",
    content: (
      <g transform="translate(0 28)">
        <path
          fill="#5865F2"
          d="M216.86 16.6A208.5 208.5 0 0 0 164.04 0c-2.28 4.11-4.93 9.65-6.77 14.05q-29.54-4.44-58.53 0C96.91 9.65 94.19 4.11 91.89 0a207.8 207.8 0 0 0-52.86 16.64C5.62 67.15-3.44 116.4 1.09 164.96c22.17 16.56 43.65 26.61 64.78 33.19A161 161 0 0 0 79.74 175.3a136.4 136.4 0 0 1-21.85-10.63 109 109 0 0 0 5.36-4.24c42.12 19.7 87.89 19.7 129.51 0a132 132 0 0 0 5.36 4.24 136 136 0 0 1-21.89 10.65c4.01 8.02 8.64 15.67 13.87 22.85 21.14-6.58 42.65-16.64 64.82-33.21 5.32-56.29-9.08-105.09-38.06-148.36zM85.47 135.1c-12.65 0-23.02-11.81-23.02-26.18s10.15-26.2 23.02-26.2 23.24 11.8 23.02 26.2c.02 14.38-10.15 26.18-23.02 26.18zm85.05 0c-12.65 0-23.01-11.81-23.01-26.18s10.15-26.2 23.01-26.2c12.87 0 23.24 11.8 23.02 26.2 0 14.38-10.15 26.18-23.02 26.18z"
        />
      </g>
    ),
  },
  /** Official Tencent QQ mark (Iconify thesvg-color:qq). */
  qq: {
    label: "QQ",
    viewBox: "0 0 24 24",
    content: (
      <path
        fill="#1EBAFC"
        d="M21.395 15.035a40 40 0 0 0-.803-2.264l-1.079-2.695c.001-.032.014-.562.014-.836C19.526 4.632 17.351 0 12 0S4.474 4.632 4.474 9.241c0 .274.013.804.014.836l-1.08 2.695a39 39 0 0 0-.802 2.264c-1.021 3.283-.69 4.643-.438 4.673.54.065 2.103-2.472 2.103-2.472 0 1.469.756 3.387 2.394 4.771-.612.188-1.363.479-1.845.835-.434.32-.379.646-.301.778.343.578 5.883.369 7.482.189 1.6.18 7.14.389 7.483-.189.078-.132.132-.458-.301-.778-.483-.356-1.233-.646-1.846-.836 1.637-1.384 2.393-3.302 2.393-4.771 0 0 1.563 2.537 2.103 2.472.251-.03.581-1.39-.438-4.673z"
      />
    ),
  },
  /** Official WeChat dual-bubble mark (Iconify thesvg-color:wechat). */
  wechat: {
    label: "微信",
    viewBox: "0 0 24 24",
    content: (
      <path
        fill="#07C160"
        d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.33.33 0 0 0 .167-.054l1.903-1.114a.86.86 0 0 1 .717-.098 10.2 10.2 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348M5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18m5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.72.72 0 0 1 .598.082l1.584.926a.3.3 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.6.6 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z"
      />
    ),
  },
  /** Official GitHub Octocat mark (Iconify mdi:github). */
  github: {
    label: "GitHub",
    viewBox: "0 0 24 24",
    content: (
      <path
        fill="currentColor"
        d="M12 2A10 10 0 0 0 2 12c0 4.42 2.87 8.17 6.84 9.5.5.08.66-.23.66-.5v-1.69c-2.77.6-3.36-1.34-3.36-1.34-.46-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.87 1.52 2.34 1.07 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.92 0-1.11.38-2 1.03-2.71-.1-.25-.45-1.29.1-2.64 0 0 .84-.27 2.75 1.02.79-.22 1.65-.33 2.5-.33s1.71.11 2.5.33c1.91-1.29 2.75-1.02 2.75-1.02.55 1.35.2 2.39.1 2.64.65.71 1.03 1.6 1.03 2.71 0 3.82-2.34 4.66-4.57 4.91.36.31.69.92.69 1.85V21c0 .27.16.59.67.5C19.14 20.16 22 16.42 22 12A10 10 0 0 0 12 2z"
      />
    ),
  },
};

/** Renders the official brand vector icon for a supported World IM/GitHub platform. */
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
      className={`inline-flex shrink-0 items-center justify-center text-fg ${className}`}
      title={showTitle ? brand.label : undefined}
      aria-hidden={!showTitle || undefined}
      data-platform-icon={platform}
    >
      <svg
        width={size}
        height={size}
        viewBox={brand.viewBox}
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

const FAILED_AVATAR_URLS = new Set<string>();

/** Builds the reusable same-origin `/api/world/avatar` URL for any World consumer. */
export function buildWorldAvatarUrl(params: {
  platform: WorldPlatform;
  botId: string;
  kind: WorldAvatarTargetKind;
  targetId?: string;
  scopeKey?: string;
}): string {
  const qs = new URLSearchParams({
    platform: params.platform,
    botId: params.botId,
    kind: params.kind,
  });
  if (params.targetId) qs.set("targetId", params.targetId);
  if (params.scopeKey) qs.set("scopeKey", params.scopeKey);
  return `/api/world/avatar?${qs.toString()}`;
}

/**
 * Reusable platform-aware avatar image with graceful zero-flicker fallback
 * to the official `WorldPlatformIcon` (or monogram initial) when unavailable.
 */
export function WorldAvatar({
  platform,
  botId,
  kind,
  targetId,
  scopeKey,
  label,
  size = 20,
  showPlatformBadge = false,
  className = "",
}: {
  platform: WorldPlatform;
  botId: string;
  kind: WorldAvatarTargetKind;
  targetId?: string;
  scopeKey?: string;
  label?: string;
  size?: number;
  showPlatformBadge?: boolean;
  className?: string;
}) {
  const url = botId ? buildWorldAvatarUrl({ platform, botId, kind, targetId, scopeKey }) : "";
  const [failed, setFailed] = useState(() => !url || FAILED_AVATAR_URLS.has(url));

  if (failed || !url) {
    return <WorldPlatformIcon platform={platform} size={size} className={className} />;
  }

  const badgeSize = Math.max(10, Math.round(size * 0.52));
  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
      title={label}
    >
      <img
        src={url}
        alt={label ?? platform}
        loading="lazy"
        width={size}
        height={size}
        onError={() => {
          if (FAILED_AVATAR_URLS.size > 500) FAILED_AVATAR_URLS.clear();
          FAILED_AVATAR_URLS.add(url);
          setFailed(true);
        }}
        className={`h-full w-full object-cover ${kind === "chat" ? "rounded-md" : "rounded-full"}`}
      />
      {showPlatformBadge && (
        <span
          className="absolute -bottom-0.5 -right-0.5 inline-flex items-center justify-center rounded-full bg-surface p-[1px]"
          style={{ width: badgeSize + 2, height: badgeSize + 2 }}
        >
          <WorldPlatformIcon platform={platform} size={badgeSize} showTitle={false} />
        </span>
      )}
    </span>
  );
}
