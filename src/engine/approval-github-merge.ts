/**
 * GitHub PR Merge Approval Executor & 405/409 Merge-Conflict Worker Rebase Recovery.
 *
 * Extracted from `approvals.ts` to isolate PR merge validation, conflict worker
 * lookup/wake-up, and best-effort PR notification cleanly under the engine DAG.
 */
import type { WorldState } from "../storage/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import {
  buildGitHubScopeKey,
  parseGitHubScopePath,
  type WorldActivityEntry,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldOutboxReceipt,
  type WorldWorkerRunRecord,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
} from "./runtime-bridge.js";

export interface GitHubPrMergePort {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  log: (line: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  dispatchWorkerRebase?: (args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    owner: string;
    repo: string;
    prNumber: number;
    branch?: string;
  }) => Promise<boolean> | boolean;
}

interface ParsedPrMergeTarget {
  botId: string;
  owner: string;
  repo: string;
  prNumber: number;
  effectiveScopeKey: string;
  mergeMethod: "merge" | "squash" | "rebase";
  commitTitle?: string;
  commitMessage?: string;
  sha?: string;
}

interface MergeCallFailureMeta {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  result?: Record<string, unknown>;
  conflict?: boolean;
  httpStatus?: number;
  detail?: string;
}

/** Builds a structured rebase instruction prompt for an isolated worker on 405/409 conflict. */
export function buildGitHubMergeConflictRebasePrompt(input: {
  owner: string;
  repo: string;
  prNumber: number;
  httpStatus?: number;
  detail?: string;
  branch?: string;
}): string {
  const statusLabel = input.httpStatus ? `HTTP ${input.httpStatus}` : "HTTP 409";
  const branchHint = input.branch ? `（分支 \`${input.branch}\`）` : "";
  const detailHint = input.detail ? `原因：${input.detail}。` : "";
  return [
    `PR ${input.owner}/${input.repo}#${input.prNumber} 合并失败（${statusLabel}，存在分支冲突或不可合并状态）。${detailHint}`,
    `请立即在当前隔离工作树${branchHint}执行以下步骤恢复可合并状态：`,
    `1. 执行 \`git fetch origin\` 并对目标基线分支执行 rebase（例如 \`git rebase origin/main\`）；`,
    `2. 解决所有合并冲突并运行对应单元测试确认全部通过；`,
    `3. 使用 \`git push --force-with-lease\` 更新 PR 分支，完成后告知主人重新审批合并。`,
  ].join("\n");
}

function parsePrMergeTarget(approval: WorldApprovalRecord): ParsedPrMergeTarget | null {
  const scopeKey = approval.sourceScopeKey ?? approval.targetScopeKey ?? "";
  const ghParsed = parseGitHubScopePath(scopeKey);
  const botId = asNonEmptyString(approval.payload.botId) ?? ghParsed?.botId ?? "default";
  const owner = asNonEmptyString(approval.payload.owner) ?? ghParsed?.owner ?? "";
  const repo = asNonEmptyString(approval.payload.repo) ?? ghParsed?.repo ?? "";
  const prNumberRaw = approval.payload.prNumber ?? approval.payload.number ?? ghParsed?.number;
  const prNumber =
    typeof prNumberRaw === "number" && Number.isInteger(prNumberRaw) && prNumberRaw > 0
      ? prNumberRaw
      : typeof prNumberRaw === "string" && /^\d+$/.test(prNumberRaw.trim())
        ? Number(prNumberRaw.trim())
        : null;
  if (!owner || !repo || !prNumber) return null;

  const mergeMethodRaw = asNonEmptyString(approval.payload.mergeMethod ?? approval.payload.merge_method);
  const mergeMethod: "merge" | "squash" | "rebase" =
    mergeMethodRaw === "squash" || mergeMethodRaw === "rebase" ? mergeMethodRaw : "merge";
  const commitTitle = asNonEmptyString(approval.payload.commitTitle ?? approval.payload.commit_title);
  const commitMessage = asNonEmptyString(approval.payload.commitMessage ?? approval.payload.commit_message);
  const sha = asNonEmptyString(approval.payload.sha);
  const effectiveScopeKey =
    scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber });

  return {
    botId,
    owner,
    repo,
    prNumber,
    effectiveScopeKey,
    mergeMethod,
    ...(commitTitle ? { commitTitle } : {}),
    ...(commitMessage ? { commitMessage } : {}),
    ...(sha ? { sha } : {}),
  };
}

function isMergeConflictResponse(res: MergeCallFailureMeta): boolean {
  return (
    res.conflict === true ||
    res.result?.conflict === true ||
    res.errorCode === "merge_conflict" ||
    res.httpStatus === 405 ||
    res.httpStatus === 409 ||
    res.result?.httpStatus === 405 ||
    res.result?.httpStatus === 409
  );
}

function workerMatchesPr(
  worker: Pick<WorldWorkerRunRecord, "scopeKey" | "prUrl">,
  target: ParsedPrMergeTarget,
): boolean {
  if (worker.scopeKey === target.effectiveScopeKey) return true;
  const prUrlSuffix = `/${target.owner}/${target.repo}/pull/${target.prNumber}`.toLowerCase();
  if (typeof worker.prUrl === "string" && worker.prUrl.toLowerCase().endsWith(prUrlSuffix)) {
    return true;
  }
  if (!worker.scopeKey) return false;
  const wp = parseGitHubScopePath(worker.scopeKey);
  return Boolean(
    wp &&
      wp.owner.toLowerCase() === target.owner.toLowerCase() &&
      wp.repo.toLowerCase() === target.repo.toLowerCase() &&
      wp.number === target.prNumber,
  );
}

async function handlePrMergeConflict(args: {
  port: GitHubPrMergePort;
  approval: WorldApprovalRecord;
  target: ParsedPrMergeTarget;
  prBinding: WorldBindingRecord | undefined;
  mergeRes: MergeCallFailureMeta;
  rawErr: string;
}): Promise<WorldApprovalEffect> {
  const { port, approval, target, prBinding, mergeRes, rawErr } = args;
  const httpStatus =
    typeof mergeRes.httpStatus === "number"
      ? mergeRes.httpStatus
      : typeof mergeRes.result?.httpStatus === "number"
        ? mergeRes.result.httpStatus
        : 409;
  const detail =
    asNonEmptyString(mergeRes.detail) ?? asNonEmptyString(mergeRes.result?.detail) ?? rawErr;

  const workerRuns = port.worldState.listWorkerRuns();
  const matchedWorker =
    workerRuns.find((w) => workerMatchesPr(w, target) && Boolean(w.worktreePath)) ??
    workerRuns.find((w) => workerMatchesPr(w, target)) ??
    (approval.sessionId ? workerRuns.find((w) => w.sessionId === approval.sessionId) : undefined) ??
    (prBinding?.sessionId ? workerRuns.find((w) => w.sessionId === prBinding.sessionId) : undefined);

  const targetWorkerSessionId = matchedWorker?.sessionId ?? approval.sessionId ?? prBinding?.sessionId;
  if (targetWorkerSessionId) {
    const rebasePrompt = buildGitHubMergeConflictRebasePrompt({
      owner: target.owner,
      repo: target.repo,
      prNumber: target.prNumber,
      httpStatus,
      detail,
      ...(matchedWorker?.branch ? { branch: matchedWorker.branch } : {}),
    });
    await tryDispatchWorkerRebase(port, targetWorkerSessionId, target, rebasePrompt, matchedWorker?.branch);
    port.recordActivity({
      kind: "action",
      status: "warning",
      platform: "github",
      scopeKey: target.effectiveScopeKey,
      chatLabel: prBinding?.chatLabel ?? `${target.owner}/${target.repo}`,
      sessionId: targetWorkerSessionId,
      summary: `GitHub PR ${target.owner}/${target.repo} #${target.prNumber} 合并冲突（HTTP ${httpStatus}），已关联 Worker 会话 ${targetWorkerSessionId} 执行 Rebase 修复`,
      detail,
    });
  }

  const nextStep = targetWorkerSessionId
    ? `已自动定位并唤醒关联 Worker 会话（${targetWorkerSessionId}${matchedWorker?.branch ? `，分支 ${matchedWorker.branch}` : ""}）执行 rebase 解决冲突并更新分支，完成后请重新发起合并审批。`
    : "下一步：请在 PR 分支执行 git fetch && git rebase 解决合并冲突并推送更新后，重新发起合并审批。";

  return {
    applied: false,
    kind: "github_pr_merge",
    conflict: true,
    suggestedAction: "reopen_worker_rebase",
    ...(targetWorkerSessionId ? { reopenedWorkerSessionId: targetWorkerSessionId } : {}),
    summary: `合并 GitHub PR ${target.owner}/${target.repo} #${target.prNumber} 失败（合并冲突 / HTTP ${httpStatus}）：${detail}。${nextStep}`,
  };
}

async function tryDispatchWorkerRebase(
  port: GitHubPrMergePort,
  sessionId: string,
  target: ParsedPrMergeTarget,
  prompt: string,
  branch?: string,
): Promise<void> {
  if (!port.dispatchWorkerRebase) return;
  try {
    await port.dispatchWorkerRebase({
      sessionId,
      scopeKey: target.effectiveScopeKey,
      prompt,
      owner: target.owner,
      repo: target.repo,
      prNumber: target.prNumber,
      ...(branch ? { branch } : {}),
    });
  } catch (err) {
    port.log(
      `[world] auto-dispatch rebase failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function notifyPrMerged(
  port: GitHubPrMergePort,
  prBinding: WorldBindingRecord,
  target: ParsedPrMergeTarget,
  mergeSha?: string,
): Promise<{ receiptId?: string; deliveryResults?: WorldApprovalDeliveryResult[] }> {
  try {
    const r = await port.deliverOutbound({
      binding: prBinding,
      chatId: `${target.owner}/${target.repo}`,
      threadId: String(target.prNumber),
      text: `主人已批准合并请求，已通过 ${target.mergeMethod} 方式完成 PR #${target.prNumber} 合并${mergeSha ? `（Commit SHA: \`${mergeSha.slice(0, 12)}\`）` : ""}。`,
      markdown: true,
      activitySummary: `已批准并合并 GitHub PR ${target.owner}/${target.repo} #${target.prNumber}`,
    });
    return {
      receiptId: r.id,
      deliveryResults: [
        {
          scopeKey: prBinding.scopeKey,
          chatLabel: prBinding.chatLabel,
          delivered: r.transportDelivered !== false,
          ...(r.transportDelivered === false && r.transportError ? { reason: r.transportError } : {}),
          receiptId: r.id,
        },
      ],
    };
  } catch {
    return {};
  }
}

/** Executes an approved GitHub PR merge action with conflict rebase recovery and PR notification. */
export async function executeGitHubPrMerge(
  port: GitHubPrMergePort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const target = parsePrMergeTarget(approval);
  if (!target) {
    return {
      applied: false,
      kind: "github_pr_merge",
      summary: "已批准，但缺少有效的 GitHub 仓库或 PR 编号，未能执行合并。",
    };
  }
  if (!port.transportSupervisor.getTransport("github", target.botId)) {
    return {
      applied: false,
      kind: "github_pr_merge",
      summary: `未找到在线的 GitHub App 实时通道（botId=${target.botId}），无法执行 ${target.owner}/${target.repo} #${target.prNumber} 合并。请先确保 GitHub 机器人在线后再试。`,
    };
  }

  const mergeRes = (await port.transportSupervisor.callAction("github", target.botId, {
    scopeKey: target.effectiveScopeKey,
    chatId: `${target.owner}/${target.repo}`,
    chatKind: "group",
    threadId: String(target.prNumber),
    action: "github.pr.merge",
    args: {
      owner: target.owner,
      repo: target.repo,
      pullNumber: target.prNumber,
      prNumber: target.prNumber,
      number: target.prNumber,
      merge_method: target.mergeMethod,
      ...(target.commitTitle ? { commit_title: target.commitTitle } : {}),
      ...(target.commitMessage ? { commit_message: target.commitMessage } : {}),
      ...(target.sha ? { sha: target.sha } : {}),
    },
  })) as MergeCallFailureMeta;

  const prBinding =
    allBindings.find((b) => b.scopeKey === target.effectiveScopeKey) ??
    allBindings.find((b) => b.name === approval.payload.bindingName);

  if (!mergeRes.ok) {
    const rawErr = mergeRes.errorMessage || mergeRes.errorCode || "merge_failed";
    if (isMergeConflictResponse(mergeRes)) {
      return handlePrMergeConflict({ port, approval, target, prBinding, mergeRes, rawErr });
    }
    const isPermErr = /403|forbidden|resource not accessible|permission|contents/i.test(
      `${mergeRes.errorCode ?? ""} ${rawErr}`,
    );
    return {
      applied: false,
      kind: "github_pr_merge",
      summary: isPermErr
        ? `合并 GitHub PR ${target.owner}/${target.repo} #${target.prNumber} 失败（权限不足）：${rawErr}。请在 GitHub App 设置中确认已开通「Contents: Read & Write」与「Pull requests: Read & Write」权限。`
        : `合并 GitHub PR ${target.owner}/${target.repo} #${target.prNumber} 失败（${mergeRes.errorCode ?? "merge_failed"}）：${rawErr}。`,
    };
  }

  const mergeSha = asNonEmptyString(mergeRes.result?.sha);
  const notification = prBinding
    ? await notifyPrMerged(port, prBinding, target, mergeSha)
    : {};
  return {
    applied: true,
    kind: "github_pr_merge",
    summary: `已批准并成功合并 GitHub PR ${target.owner}/${target.repo} #${target.prNumber}（方式：${target.mergeMethod}${mergeSha ? `，SHA: ${mergeSha.slice(0, 12)}` : ""}）。`,
    ...notification,
  };
}
