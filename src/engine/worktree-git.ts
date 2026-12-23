/**
 * World Isolated Git Worktree Helpers & PR URL Extraction.
 *
 * Extracted from `worktree-workers.ts` to keep Git CLI invocation, worktree
 * creation/removal, and branch name sanitization isolated and cleanly testable.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug, WorldControllerError } from "./runtime-bridge.js";

export const GITHUB_PR_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;

export interface ExtractedPrUrl {
  url: string;
  owner: string;
  repo: string;
  prNumber: number;
}

export function extractPrUrlFromText(text: string): ExtractedPrUrl | null {
  const match = GITHUB_PR_URL_RE.exec(text);
  if (!match) return null;
  const prNumber = Number(match[3]);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  return {
    url: match[0],
    owner: match[1]!,
    repo: match[2]!,
    prNumber,
  };
}

export function sanitizeGitBranchName(raw?: string): string {
  const fallback = `world-worker-${Date.now().toString(36)}`;
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[-./]+|[-./]+$/g, "")
    .slice(0, 120);
  return cleaned || fallback;
}

export function runGitCommand(
  cwd: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail =
            (typeof stderr === "string" ? stderr : String(stderr ?? "")).trim() || err.message;
          reject(new Error(detail || `git ${args[0] ?? ""} failed`));
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

/** Creates an isolated git worktree sibling directory under `.world-worktrees/` on `rawBranch`. */
export async function createIsolatedGitWorktree(
  repoPath: string,
  rawBranch?: string,
): Promise<{ resolvedRepo: string; branch: string; worktreePath: string }> {
  const resolvedRepo = path.resolve(repoPath.trim());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    throw new WorldControllerError(400, "invalid_repo_path", `指定的仓库目录不存在：${resolvedRepo}`);
  }
  try {
    const check = await runGitCommand(resolvedRepo, ["rev-parse", "--is-inside-work-tree"]);
    if (check.stdout.trim() !== "true") {
      throw new Error("not inside git work tree");
    }
  } catch (err) {
    throw new WorldControllerError(
      400,
      "invalid_git_repo",
      `指定目录不是有效的 Git 仓库：${resolvedRepo}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }

  const branch = sanitizeGitBranchName(rawBranch);
  const worktreeBase = path.join(path.dirname(resolvedRepo), ".world-worktrees");
  fs.mkdirSync(worktreeBase, { recursive: true });
  const safeDirName = `${sanitizeSlug(path.basename(resolvedRepo))}-${sanitizeSlug(branch)}-${Date.now().toString(36).slice(-4)}-${randomUUID().slice(0, 4)}`;
  const worktreePath = path.join(worktreeBase, safeDirName);

  let branchExists = false;
  try {
    await runGitCommand(resolvedRepo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    if (branchExists) {
      await runGitCommand(resolvedRepo, ["worktree", "add", worktreePath, branch]);
    } else {
      await runGitCommand(resolvedRepo, ["worktree", "add", "-b", branch, worktreePath]);
    }
  } catch (err) {
    throw new WorldControllerError(
      500,
      "git_worktree_failed",
      `创建隔离 Git Worktree 失败（分支 ${branch}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { resolvedRepo, branch, worktreePath };
}

/** Best-effort removes an isolated git worktree directory without throwing on cleanup errors. */
export async function removeIsolatedGitWorktree(
  repoPath: string | undefined,
  worktreePath: string | undefined,
): Promise<boolean> {
  if (!repoPath || !worktreePath || !fs.existsSync(worktreePath)) return false;
  try {
    await runGitCommand(repoPath, ["worktree", "remove", "--force", worktreePath]);
    return true;
  } catch {
    return false;
  }
}
