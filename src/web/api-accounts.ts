/**
 * Account, controller, security, approval, auth, and host-session API wrappers
 * for the World Management API (`/api/world/...`). Re-exported by `src/web/api.ts`.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldAccountCredentialsInput,
  WorldAccountRecord,
  WorldAccountTestRequest,
  WorldAuthChallenge,
  WorldBackMode,
  WorldBindingRecord,
  WorldDiagnosticResult,
  WorldGroupJoinPolicy,
  WorldMemberToolPolicy,
  WorldOneTimeAuthSubmit,
  WorldOnMode,
  WorldPlatform,
  WorldRecentSpeakerRecord,
  WorldResolveApprovalResponse,
  WorldSessionGranularity,
  WorldTrustedControllerRecord,
  WorldTurnProgressMode,
} from "../shared/vocabulary.js";

export interface TestWorldAccountPayload extends WorldAccountTestRequest {
  liveProbe?: boolean;
  apiBaseUrl?: string;
  gatewayUrl?: string;
}

export function testWorldAccountConnection(
  payload: TestWorldAccountPayload,
): Promise<WorldDiagnosticResult> {
  return apiFetch<WorldDiagnosticResult>("/api/world/accounts/test", {
    method: "POST",
    body: {
      ...payload,
      ...(payload.liveProbe !== undefined ? { liveProbe: payload.liveProbe } : {}),
      ...(payload.apiBaseUrl ? { apiBaseUrl: payload.apiBaseUrl } : {}),
      ...(payload.gatewayUrl ? { gatewayUrl: payload.gatewayUrl } : {}),
    },
    server: null,
  });
}

export interface WorldAccountTransportConfig {
  liveTransport?: boolean;
  apiBaseUrl?: string;
  gatewayUrl?: string;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  installationId?: string;
  repos?: string[];
}

export interface CreateWorldAccountPayload {
  name?: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession?: boolean;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  retainHistory?: boolean;
  enabled?: boolean;
  config?: (WorldAccountTransportConfig & Record<string, unknown>) | Record<string, unknown>;
  credentials?: WorldAccountCredentialsInput;
  sessionId?: string;
}

export function createWorldAccount(
  body: CreateWorldAccountPayload,
): Promise<{ account: WorldAccountRecord }> {
  return apiFetch("/api/world/accounts", { method: "POST", body, server: null });
}

export const saveWorldAccount = createWorldAccount;

export function deleteWorldAccount(name: string): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export interface WorldAccountControllersResponse {
  ok?: boolean;
  removed?: boolean;
  accountName: string;
  controllers: WorldTrustedControllerRecord[];
  recentSpeakers: WorldRecentSpeakerRecord[];
}

export function grantWorldAccountController(
  accountName: string,
  body: {
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
  },
): Promise<WorldAccountControllersResponse> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(accountName)}/controllers`, {
    method: "POST",
    body,
    server: null,
  });
}

export function revokeWorldAccountController(
  accountName: string,
  senderId: string,
): Promise<WorldAccountControllersResponse> {
  return apiFetch(
    `/api/world/accounts/${encodeURIComponent(accountName)}/controllers/${encodeURIComponent(senderId)}`,
    { method: "DELETE", server: null },
  );
}

export interface UpdateWorldAccountSecurityPayload {
  memberToolPolicy?: WorldMemberToolPolicy;
  turnProgressMode?: WorldTurnProgressMode;
}

export interface UpdateWorldAccountSecurityResponse {
  ok: true;
  accountName: string;
  memberToolPolicy?: WorldMemberToolPolicy;
  turnProgressMode?: WorldTurnProgressMode;
}

export function updateWorldAccountSecurity(
  accountName: string,
  body: UpdateWorldAccountSecurityPayload,
): Promise<UpdateWorldAccountSecurityResponse> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(accountName)}/security`, {
    method: "PATCH",
    body,
    server: null,
  });
}

export const updateAccountSecurity = updateWorldAccountSecurity;

export function updateAccountProgressMode(
  accountName: string,
  turnProgressMode: WorldTurnProgressMode,
): Promise<UpdateWorldAccountSecurityResponse> {
  return updateWorldAccountSecurity(accountName, { turnProgressMode });
}

export interface ClaimWorldFirstOwnerPayload {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface ClaimWorldFirstOwnerResponse {
  ok: boolean;
  accountName?: string;
  senderId?: string;
  label?: string;
  boundPrivateChat?: boolean;
  binding?: WorldBindingRecord;
  sessionId?: string;
  summary?: string;
  message?: string;
}

export function claimWorldFirstOwner(
  input: ClaimWorldFirstOwnerPayload,
): Promise<ClaimWorldFirstOwnerResponse> {
  return apiFetch<ClaimWorldFirstOwnerResponse>("/api/world/auth/claim-owner", {
    method: "POST",
    body: {
      platform: input.platform,
      botId: input.botId,
      senderId: input.senderId,
      ...(input.label ? { label: input.label } : {}),
      ...(input.bindPrivateChat !== undefined ? { bindPrivateChat: input.bindPrivateChat } : {}),
    },
    server: null,
  });
}

export function createWorldOneTimeAuth(
  platform: WorldPlatform,
): Promise<{ submit: WorldOneTimeAuthSubmit; challenge?: WorldAuthChallenge }> {
  return apiFetch("/api/world/auth/onetime", {
    method: "POST",
    body: { platform },
    server: null,
  });
}

export interface ResolveWorldApprovalOptions {
  note?: string;
  viewVersion?: number;
  interactionId?: string;
}

export function resolveWorldApproval(
  id: string,
  decision: "approve" | "reject",
  noteOrOpts?: string | ResolveWorldApprovalOptions,
): Promise<WorldResolveApprovalResponse> {
  const opts: ResolveWorldApprovalOptions =
    typeof noteOrOpts === "string" ? { note: noteOrOpts } : (noteOrOpts ?? {});
  return apiFetch(`/api/world/approvals/${encodeURIComponent(id)}/resolve`, {
    method: "POST",
    body: {
      decision,
      ...(opts.note ? { note: opts.note } : {}),
      ...(opts.viewVersion !== undefined ? { viewVersion: opts.viewVersion } : {}),
      ...(opts.interactionId ? { interactionId: opts.interactionId } : {}),
    },
    server: null,
  });
}

export interface SendWorldApprovalCardResponse {
  ok: boolean;
  approvalId?: string;
  targetScopeKey?: string;
  delivered?: boolean;
  receiptId?: string;
  reason?: string;
}

export function sendApprovalCardToIm(
  approvalId: string,
  targetScopeKey?: string,
): Promise<SendWorldApprovalCardResponse> {
  return apiFetch<SendWorldApprovalCardResponse>(
    `/api/world/approvals/${encodeURIComponent(approvalId)}/card`,
    {
      method: "POST",
      body: targetScopeKey ? { targetScopeKey } : {},
      server: null,
    },
  );
}

// Host project / agent / session helpers via `apiFetch` directly (zero penguin-web imports).

export function listHostProjects(): Promise<{
  projects: Array<{ projectId: string; name?: string | null }>;
}> {
  return apiFetch("/api/projects", { server: null });
}

export function listHostAgents(
  projectId: string,
): Promise<{ agents: Array<{ agentId: string; name?: string | null }> }> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/agents`, { server: null });
}

export function listHostSessions(
  projectId: string,
  agentId: string,
  limit = 20,
): Promise<{ sessions: Array<{ sessionId: string; title?: string | null }> }> {
  return apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/sessions`,
    { query: { limit, excludeOrg: 1 }, server: null },
  );
}

export function getHostSession(
  sessionId: string,
): Promise<{ session: { sessionId: string; provider?: string; modelId?: string } }> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { server: null });
}

export function createHostSession(
  projectId: string,
  agentId: string,
  body: { provider?: string; modelId?: string } = {},
): Promise<{ session: { sessionId: string } }> {
  return apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/sessions`,
    { method: "POST", body, server: null },
  );
}

export function patchHostSession(
  sessionId: string,
  body: { title?: string },
): Promise<{ session: { sessionId: string; title?: string | null } }> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body,
    server: null,
  });
}
