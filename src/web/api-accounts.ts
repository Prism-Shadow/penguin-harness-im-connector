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
  WorldOfflineCatchUpMode,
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

/** Runs staged connectivity & credential diagnostics against a bot account configuration. */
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
  offlineCatchUp?: WorldOfflineCatchUpMode;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  retainHistory?: boolean;
  enabled?: boolean;
  config?: (WorldAccountTransportConfig & Record<string, unknown>) | Record<string, unknown>;
  credentials?: WorldAccountCredentialsInput;
  sessionId?: string;
}

/** Creates or updates a World bot account configuration and persists credentials to the local vault. */
export function createWorldAccount(
  body: CreateWorldAccountPayload,
): Promise<{ account: WorldAccountRecord }> {
  return apiFetch("/api/world/accounts", { method: "POST", body, server: null });
}

export const saveWorldAccount = createWorldAccount;

/** Deletes a World bot account configuration by name. */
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

/** Grants trusted controller privileges to a sender on the specified bot account. */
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

/** Revokes trusted controller privileges for a sender on the specified bot account. */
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

/** Patches member tool security policy and/or turn progress indicators for a bot account. */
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

/** Updates only the turn progress display mode (`reaction`/`status`/`none`) for a bot account. */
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

/** Confirms a pending first-owner handshake and optionally binds their private chat. */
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

/** Generates a short-lived one-time local credential entry URL for Day 0 onboarding. */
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

/** Submits an approve or reject decision for a pending local World approval request. */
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

/** Sends an interactive approval card for a pending request to a target IM chat scope. */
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

/** Lists projects available in the host Penguin workspace. */
export function listHostProjects(): Promise<{
  projects: Array<{ projectId: string; name?: string | null }>;
}> {
  return apiFetch("/api/projects", { server: null });
}

/** Lists agents configured under a host Penguin project. */
export function listHostAgents(
  projectId: string,
): Promise<{ agents: Array<{ agentId: string; name?: string | null }> }> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/agents`, { server: null });
}

/** Lists recent non-org chat sessions for a host project and agent. */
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

/** Fetches metadata (including active provider/model) for a single host chat session. */
export function getHostSession(
  sessionId: string,
): Promise<{ session: { sessionId: string; provider?: string; modelId?: string } }> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { server: null });
}

/** Creates a new host chat session under the specified project and agent. */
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

/** Updates editable host session properties such as its display title. */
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
