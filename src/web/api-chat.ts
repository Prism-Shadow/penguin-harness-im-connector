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
