/**
 * Implicit GitHub `args.repo` scope synthesis & untrusted-member isolation for `world_call_action`.
 *
 * Security invariants:
 * - Rejects `.` / `..` dot-segments, non-github.com URLs, and arbitrary path-segment injection.
 * - NEVER allows an `untrusted_member` to authenticate through the owner's GitHub App for a
 *   different repository or from a non-GitHub IM chat (forces `github/public/repo/<owner>/<repo>`
 *   for public read-only actions and blocks non-public GitHub actions cross-repo).
 *
 * Strict L5 leaf module (zero circular imports).
 */
import type { WorldSessionTriggerOrigin } from "../shared/vocabulary.js";
import type { WorldAgentToolsDeps } from "./tool-types.js";

const VALID_GH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const PUBLIC_GITHUB_READ_ACTIONS = new Set([
  "github.repo.overview",
  "github.pr.list",
  "github.issue.list",
]);

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

export function isSafeGitHubSegment(seg: string): boolean {
  return seg.length > 0 && seg !== "." && seg !== ".." && VALID_GH_SEGMENT_RE.test(seg);
}

export function extractGitHubSlugFromArgs(
  actionArgs: Record<string, unknown> | undefined,
): { owner: string; repo: string; number?: number } | undefined {
  if (!actionArgs) return undefined;
  const rawRepo = asStr(actionArgs["repo"]) ?? asStr(actionArgs["repository"]);
  const rawOwner = asStr(actionArgs["owner"]);
  let owner = "";
  let repo = "";
  if (rawRepo) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawRepo) && !/^https?:\/\/github\.com\//i.test(rawRepo)) {
      return undefined;
    }
    const cleaned = rawRepo
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length === 2) {
      owner = parts[0]!;
      repo = parts[1]!;
    } else if (rawOwner && parts.length === 1) {
      owner = rawOwner;
      repo = parts[0]!;
    }
  }
  if (!isSafeGitHubSegment(owner) || !isSafeGitHubSegment(repo)) return undefined;
  const rawNum = actionArgs["number"] ?? actionArgs["prNumber"] ?? actionArgs["issueNumber"];
  const num = typeof rawNum === "number" ? rawNum : typeof rawNum === "string" ? Number(rawNum) : NaN;
  return {
    owner,
    repo,
    ...(Number.isInteger(num) && num > 0 ? { number: num } : {}),
  };
}

export function extractGitHubRepoFromScopeKey(
  scopeKey?: string,
): { owner: string; repo: string } | undefined {
  if (!scopeKey) return undefined;
  const m = /^github\/[^/]+\/repo\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(scopeKey.trim());
  if (!m) return undefined;
  const owner = m[1]!;
  const repo = m[2]!;
  return isSafeGitHubSegment(owner) && isSafeGitHubSegment(repo) ? { owner, repo } : undefined;
}

function resolveGitHubResourceSegment(action: string): "pr" | "discussion" | "issue" {
  if (action.startsWith("github.pr.")) return "pr";
  if (action.startsWith("github.discussion.")) return "discussion";
  return "issue";
}

function pickGitHubBotIdForRepo(
  owner: string,
  repo: string,
  trigger: WorldSessionTriggerOrigin,
  worldState: WorldAgentToolsDeps["worldState"],
): string {
  const full = `${owner}/${repo}`.toLowerCase();
  const enabledGh = worldState
    .listAccounts()
    .filter((acc) => acc.platform === "github" && acc.enabled);
  if (trigger.tier === "untrusted_member") {
    const triggerRepo = trigger.platform === "github" ? extractGitHubRepoFromScopeKey(trigger.scopeKey) : undefined;
    const sameRepo =
      triggerRepo !== undefined &&
      `${triggerRepo.owner}/${triggerRepo.repo}`.toLowerCase() === full;
    if (sameRepo && trigger.botId && enabledGh.some((a) => a.botId === trigger.botId)) {
      return trigger.botId;
    }
    return "public";
  }
  if (trigger.platform === "github" && trigger.botId && enabledGh.some((a) => a.botId === trigger.botId)) {
    return trigger.botId;
  }
  const repoMatchPrefix = `/repo/${full}`;
  const bindingMatch = worldState
    .listBindings()
    .find((b) => b.platform === "github" && b.scopeKey.toLowerCase().includes(repoMatchPrefix));
  if (bindingMatch && enabledGh.some((a) => a.botId === bindingMatch.botId)) {
    return bindingMatch.botId;
  }
  const discoveredMatch = worldState
    .listDiscoveredScopes()
    .find((d) => d.platform === "github" && d.scopeKey.toLowerCase().includes(repoMatchPrefix));
  if (discoveredMatch && enabledGh.some((a) => a.botId === discoveredMatch.botId)) {
    return discoveredMatch.botId;
  }
  return enabledGh[0]?.botId ?? "public";
}

export function resolveImplicitGitHubActionScope(
  action: string,
  explicitScopeKey: string | undefined,
  actionArgs: Record<string, unknown> | undefined,
  trigger: WorldSessionTriggerOrigin,
  worldState: WorldAgentToolsDeps["worldState"],
): { scopeKey: string; chatLabel: string } | undefined {
  if (!action.startsWith("github.")) return undefined;
  if (explicitScopeKey?.startsWith("github/")) return undefined;
  const parsed = extractGitHubSlugFromArgs(actionArgs);
  if (!parsed) return undefined;
  const botId = pickGitHubBotIdForRepo(parsed.owner, parsed.repo, trigger, worldState);
  const base = `github/${botId}/repo/${parsed.owner}/${parsed.repo}`;
  const scopeKey = parsed.number
    ? `${base}/${resolveGitHubResourceSegment(action)}/${parsed.number}`
    : base;
  return { scopeKey, chatLabel: `${parsed.owner}/${parsed.repo}` };
}

export function enforceUntrustedGitHubScopeIsolation(
  action: string,
  targetScopeKey: string,
  trigger: WorldSessionTriggerOrigin,
): { ok: true; scopeKey: string } | { ok: false; reason: string } {
  if (trigger.tier !== "untrusted_member" || !action.startsWith("github.")) {
    return { ok: true, scopeKey: targetScopeKey };
  }
  const targetRepo = extractGitHubRepoFromScopeKey(targetScopeKey);
  if (!targetRepo) {
    return { ok: false, reason: "权限拦截：未授权成员只能使用合法的公开仓库路径（owner/repo）。" };
  }
  const triggerRepo = trigger.platform === "github" ? extractGitHubRepoFromScopeKey(trigger.scopeKey) : undefined;
  const sameRepo =
    triggerRepo !== undefined &&
    triggerRepo.owner.toLowerCase() === targetRepo.owner.toLowerCase() &&
    triggerRepo.repo.toLowerCase() === targetRepo.repo.toLowerCase();
  if (sameRepo) return { ok: true, scopeKey: targetScopeKey };
  if (!PUBLIC_GITHUB_READ_ACTIONS.has(action)) {
    return {
      ok: false,
      reason: `权限拦截：未授权成员不可借用主人 GitHub App 读取跨仓库接口（${action}），仅允许公开只读查询（github.repo.overview / github.pr.list / github.issue.list）。`,
    };
  }
  return { ok: true, scopeKey: `github/public/repo/${targetRepo.owner}/${targetRepo.repo}` };
}
