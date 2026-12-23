/**
 * Host AI chat submission helpers for the World console.
 * Dispatches user instructions to the active host session (or creates and opens
 * a fresh host session when none is active) via `@prismshadow/penguin-web-plugin`.
 */
import { apiFetch, navigate } from "@prismshadow/penguin-web-plugin";
import { createHostSession, listHostAgents, listHostProjects } from "./api-accounts";

export interface SendWorldChatResult {
  sessionId: string;
  createdNewSession: boolean;
  queued?: boolean;
}

export interface SendWorldChatOptions {
  sessionId?: string;
  text: string;
  projectId?: string;
  agentId?: string;
  onNavigateSession?: (sessionId: string) => void;
}

interface HostSessionTaskResponse {
  queued?: boolean;
  taskId?: string;
}

/** Sends a plain-text user task to an existing host AI chat session. */
export function sendHostSessionTask(
  sessionId: string,
  text: string,
): Promise<HostSessionTaskResponse> {
  return apiFetch<HostSessionTaskResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
    {
      method: "POST",
      body: {
        input: [{ type: "text", text }],
        queueIfBusy: true,
      },
      server: null,
    },
  );
}

async function createFallbackHostSession(
  projectId?: string,
  agentId?: string,
): Promise<string> {
  let pid = projectId?.trim() || "";
  if (!pid) {
    const projectRes = await listHostProjects();
    pid = projectRes.projects[0]?.projectId?.trim() || "";
  }
  if (!pid) {
    throw new Error("还没有可用的工作区项目，请先在左侧创建一个项目。");
  }

  let aid = agentId?.trim() || "";
  if (!aid) {
    const agentRes = await listHostAgents(pid);
    aid = agentRes.agents[0]?.agentId?.trim() || "";
  }
  if (!aid) {
    throw new Error("还没有可用的 AI 助手，请先在项目中配置助手。");
  }

  const created = await createHostSession(pid, aid);
  const newId = created.session?.sessionId?.trim() || "";
  if (!newId) {
    throw new Error("新建对话失败，请稍后重试。");
  }
  return newId;
}

/**
 * Sends a message to the specified host AI chat session, creating and navigating
 * to a new host session automatically when no active `sessionId` is available.
 */
export async function sendMessageToAiChat(
  options: SendWorldChatOptions,
): Promise<SendWorldChatResult> {
  const trimmed = options.text.trim();
  if (!trimmed) {
    throw new Error("请输入要发给 AI 的内容。");
  }

  let targetSessionId = options.sessionId?.trim() || "";
  let createdNewSession = false;

  if (!targetSessionId) {
    targetSessionId = await createFallbackHostSession(options.projectId, options.agentId);
    createdNewSession = true;
    if (options.onNavigateSession) {
      options.onNavigateSession(targetSessionId);
    } else {
      navigate(`/chat/${encodeURIComponent(targetSessionId)}`);
    }
  }

  const res = await sendHostSessionTask(targetSessionId, trimmed);
  return {
    sessionId: targetSessionId,
    createdNewSession,
    ...(res?.queued ? { queued: true } : {}),
  };
}

function findHostChatComposerTextarea(): HTMLTextAreaElement | null {
  if (typeof document === "undefined") return null;
  const isEligible = (el: HTMLTextAreaElement): boolean => {
    if (el.disabled || el.readOnly) return false;
    if (el.closest('[data-world-panel="true"], [role="dialog"]')) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const exact = document.querySelectorAll<HTMLTextAreaElement>(
    'textarea[aria-label="输入消息"], textarea[aria-label="Message"], textarea[aria-label="Send a message"]',
  );
  for (const el of exact) {
    if (isEligible(el)) return el;
  }
  const all = document.querySelectorAll<HTMLTextAreaElement>("textarea");
  for (const el of all) {
    if (!isEligible(el)) continue;
    const hint = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("placeholder") ?? ""}`;
    if (/输入消息|type a message|send a message|enter/i.test(hint)) return el;
  }
  return null;
}

/**
 * Prefills Penguin's native bottom chat composer textarea so the user can edit
 * and send using the single unified host composer (zero duplicate input boxes).
 */
export function fillHostChatComposer(text: string): boolean {
  const el = findHostChatComposerTextarea();
  if (!el) return false;
  const prevValue = el.value;
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  if (valueSetter) {
    valueSetter.call(el, text);
  } else {
    el.value = text;
  }
  const tracker = (el as HTMLTextAreaElement & { _valueTracker?: { setValue?: (v: string) => void } })
    ._valueTracker;
  tracker?.setValue?.(prevValue === text ? "" : prevValue);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.focus();
  try {
    const end = el.value.length;
    el.setSelectionRange(end, end);
  } catch {
    // Non-fatal in environments without selection range support.
  }
  return true;
}

/** Prefills Penguin's native bottom composer, falling back to clipboard if hidden (e.g. fullscreen dock). */
export async function prefillHostComposerOrCopy(
  text: string,
): Promise<"filled" | "copied" | "failed"> {
  if (fillHostChatComposer(text)) return "filled";
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return "copied";
    }
  } catch {
    // ignore clipboard errors
  }
  return "failed";
}
