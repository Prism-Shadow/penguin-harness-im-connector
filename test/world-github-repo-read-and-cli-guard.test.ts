import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeGitHubRestAction,
  executePublicGitHubRepoReadAction,
  GITHUB_REPO_READ_ACTIONS,
  parseGitHubTarget,
} from "../src/transports/github/github-transport.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { createWorldAgentTools, createWorldHostToolGuard } from "../src/agent/index.js";
import type { WorldAgentToolsController } from "../src/agent/tool-types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()!();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeTempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-gh-read-"));
  const db = openWorldDb(path.join(dir, "world.db"));
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    worldState: new WorldStateRepo(db.db),
    messagingHistory: new MessagingHistoryRepo(db.db),
  };
}

async function execSingleTool(
  tool: { execute: (args: Record<string, unknown>, ctx: never) => AsyncGenerator<unknown> },
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const records: Array<{ payload?: { output?: string } }> = [];
  for await (const rec of tool.execute(args, { toolCallId: "tc_1", signal: new AbortController().signal } as never)) {
    records.push(rec as { payload?: { output?: string } });
  }
  const last = records[records.length - 1]!;
  return JSON.parse(last.payload?.output ?? "{}") as Record<string, unknown>;
}

describe("GitHub budgeted repo-read actions & zero-friction routing", () => {
  it("github.repo.overview caps README & commits and auto-falls back from App 403 to public API", async () => {
    const hugeReadme = `# Demo Repo\n\n${"x".repeat(20_000)}`;
    const appCalls: string[] = [];
    const publicCalls: string[] = [];

    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      publicCalls.push(url);
      if (url.endsWith("/repos/acme/demo")) {
        return jsonResponse({
          full_name: "acme/demo",
          description: "Compact demo repository",
          html_url: "https://github.com/acme/demo",
          stargazers_count: 123,
          forks_count: 14,
          open_issues_count: 5,
          language: "TypeScript",
          license: { spdx_id: "MIT" },
          default_branch: "main",
          pushed_at: "2026-12-28T00:00:00Z",
        });
      }
      if (url.includes("/commits?")) {
        return jsonResponse([
          {
            sha: "abcdef1234567890",
            author: { login: "alice" },
            commit: {
              author: { date: "2026-12-28T00:00:00Z" },
              message: "feat: first line\n\nvery long second paragraph ignored",
            },
          },
        ]);
      }
      if (url.endsWith("/readme")) {
        return jsonResponse({
          encoding: "base64",
          content: Buffer.from(hugeReadme, "utf8").toString("base64"),
        });
      }
      return jsonResponse({ message: "Not Found" }, 404);
    });

    const ctx = {
      apiBaseUrl: "https://api.github.com",
      auth: {
        fetchWithAuth: async (url: string) => {
          appCalls.push(url);
          return jsonResponse({ message: "Resource not accessible by integration" }, 403);
        },
      },
    };

    const res = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/bot_demo/repo/acme/demo",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.repo.overview",
    });

    expect(mockFetch).toHaveBeenCalled();
    // Only 1 App call on /repos/acme/demo -> learns authSource=public, skips App for commits/readme!
    expect(appCalls.length).toBe(1);
    expect(publicCalls.length).toBe(3);
    expect(res.ok).toBe(true);
    expect(res.result?.authSource).toBe("public");
    expect(res.result?.stars).toBe(123);
    const readme = String(res.result?.readmeExcerpt ?? "");
    expect(readme.length).toBeLessThan(1_350);
    expect(readme).toContain("[truncated, fullLen=");
    expect(JSON.stringify(res.result).length).toBeLessThan(4_096);
  });

  it("never leaks private repo slug to public API on missing README 404, parses args.repo in parseGitHubTarget, and blocks '..' traversal", async () => {
    const publicCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      publicCalls.push(String(input));
      return jsonResponse({ message: "Not Found" }, 404);
    });

    const ctx = {
      apiBaseUrl: "https://api.github.com",
      auth: {
        redact: (s: string) => s,
        fetchWithAuth: async (url: string) => {
          if (url.endsWith("/repos/org/private-repo")) {
            return jsonResponse({ full_name: "org/private-repo", stargazers_count: 1, default_branch: "main" });
          }
          if (url.includes("/commits?")) return jsonResponse([]);
          return jsonResponse({ message: "Not Found" }, 404); // missing README
        },
      },
    };
    const privRes = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/bot_demo/repo/org/private-repo",
      chatId: "org/private-repo",
      chatKind: "group",
      action: "github.repo.overview",
    });
    expect(privRes.ok).toBe(true);
    expect(privRes.result?.authSource).toBe("app");
    expect(publicCalls).toHaveLength(0);

    // P0 #2: parseGitHubTarget must split args.repo="acme/demo" cleanly
    const parsedTarget = parseGitHubTarget({
      scopeKey: "github/bot_demo/repo/acme/demo/issue/42",
      args: { repo: "acme/demo", number: 42 },
    });
    expect(parsedTarget).toMatchObject({ owner: "acme", repo: "demo", issueNumber: 42 });

    // P0 #4: dot-segment traversal and non-github URLs rejected
    expect(parseGitHubTarget({ args: { repo: "../user", number: 1 } })).toBeNull();
    const badSlugRes = await executePublicGitHubRepoReadAction({
      action: "github.repo.overview",
      args: { repo: "../user" },
    });
    expect(badSlugRes.ok).toBe(false);
    expect(badSlugRes.errorCode).toBe("invalid_github_repo");
  });

  it("github.pr.list & github.issue.list omit giant bodies/bot comments and filter PRs from issues", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/pulls?")) {
        return jsonResponse([
          {
            number: 12,
            title: "feat: compact list",
            state: "open",
            draft: true,
            user: { login: "alice" },
            updated_at: "2026-12-28T01:00:00Z",
            head: { ref: "feat/compact" },
            base: { ref: "main" },
            body: "B".repeat(50_000),
          },
        ]);
      }
      if (url.includes("/issues?")) {
        return jsonResponse([
          {
            number: 12,
            title: "PR disguised as issue",
            state: "open",
            pull_request: { url: "https://api.github.com/repos/acme/demo/pulls/12" },
          },
          {
            number: 7,
            title: "bug: memory leak",
            state: "open",
            user: { login: "bob" },
            labels: [{ name: "bug" }],
            comments: 3,
            updated_at: "2026-12-27T12:00:00Z",
            body: "C".repeat(30_000),
          },
        ]);
      }
      return jsonResponse({ message: "Not Found" }, 404);
    });

    const prRes = await executePublicGitHubRepoReadAction({
      scopeKey: "github/public/repo/acme/demo",
      chatId: "acme/demo",
      action: "github.pr.list",
      args: { repo: "acme/demo", limit: 10 },
    });
    expect(prRes.ok).toBe(true);
    const prs = prRes.result?.prs as Array<Record<string, unknown>>;
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      number: 12,
      title: "feat: compact list",
      draft: true,
      author: "alice",
      headRef: "feat/compact",
      baseRef: "main",
    });
    expect(prs[0]?.body).toBeUndefined();

    const issueRes = await executePublicGitHubRepoReadAction({
      scopeKey: "github/public/repo/acme/demo",
      chatId: "acme/demo",
      action: "github.issue.list",
      args: { repo: "acme/demo" },
    });
    expect(issueRes.ok).toBe(true);
    const issues = issueRes.result?.issues as Array<Record<string, unknown>>;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      number: 7,
      title: "bug: memory leak",
      author: "bob",
      labels: ["bug"],
      comments: 3,
    });
    expect(issues[0]?.body).toBeUndefined();
    expect(GITHUB_REPO_READ_ACTIONS.has("github.repo.overview")).toBe(true);
  });

  it("world_call_action auto-routes github.* actions via args.repo from any QQ group session", async () => {
    const { worldState, messagingHistory } = makeTempState();
    worldState.upsertAccount({
      platform: "qq",
      botId: "bot_qq",
      name: "QQ Bot",
      botLabel: "QQ Bot",
      agentId: "default",
      enabled: true,
    });
    worldState.upsertAccount({
      platform: "github",
      botId: "gh_app_bot",
      name: "GitHub App",
      botLabel: "GitHub App",
      agentId: "default",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "qq-group-1",
      scopeKey: "qq/bot_qq/group/grp_1",
      sessionId: "sess_qq_1",
      platform: "qq",
      botId: "bot_qq",
      chatKind: "group",
      chatLabel: "Demo QQ Group",
      on: "mention",
      observe: false,
      back: "send",
      emit: "final",
      split: false,
      markdown: false,
      retainHistory: true,
      allowProactiveTool: true,
      syncDesktopOutput: false,
      enabled: true,
    });

    const calls: Array<{ scopeKey: string; action: string; args?: Record<string, unknown> }> = [];
    const controller = {
      getActiveTriggerOrigin: () => ({
        tier: "trusted_controller" as const,
        platform: "qq" as const,
        botId: "bot_qq",
        scopeKey: "qq/bot_qq/group/grp_1",
        startedAtMs: Date.now(),
      }),
      callScopeAction: async (req: { scopeKey: string; action: string; args?: Record<string, unknown> }) => {
        calls.push(req);
        return {
          ok: true,
          status: "allowed" as const,
          action: req.action,
          scopeKey: req.scopeKey,
          viaTransport: true,
          result: { repo: "acme/demo", prs: [] },
          reason: "ok",
        };
      },
    } as unknown as WorldAgentToolsController;

    const tools = createWorldAgentTools(
      { worldState, messagingHistory, controller },
      { sessionId: "sess_qq_1", workspaceDir: process.cwd() } as never,
    );
    const callAction = tools.find((t) => t.name === "world_call_action")!;

    const out1 = await execSingleTool(callAction as never, {
      action: "github.pr.list",
      args: { repo: "https://github.com/acme/demo", state: "open" },
    });
    expect(out1.ok).toBe(true);
    expect(calls[0]?.scopeKey).toBe("github/gh_app_bot/repo/acme/demo");

    const out2 = await execSingleTool(callAction as never, {
      action: "github.issue.info",
      args: { repo: "acme/demo", number: 42 },
    });
    expect(out2.ok).toBe(true);
    expect(calls[1]?.scopeKey).toBe("github/gh_app_bot/repo/acme/demo/issue/42");
  });

  it("blocks untrusted_member GitHub reads under chat_only and forces public-only isolation under web_readonly", async () => {
    const { worldState, messagingHistory } = makeTempState();
    worldState.upsertAccount({
      platform: "github",
      botId: "gh_owner_app",
      name: "Owner App",
      botLabel: "Owner App",
      agentId: "default",
      enabled: true,
    });

    // 1. chat_only MUST block cross-platform GitHub queries from QQ group
    const chatOnlyGuard = createWorldHostToolGuard({
      getActiveTriggerOrigin: () => ({
        tier: "untrusted_member",
        platform: "qq",
        botId: "bot_qq",
        scopeKey: "qq/bot_qq/group/grp_1",
        startedAtMs: Date.now(),
      }),
      getMemberToolPolicy: () => "chat_only",
      recordToolGuardBlock: () => undefined,
    });
    const chatOnlyRes = await chatOnlyGuard({
      toolName: "world_call_action",
      permission: "rw",
      args: { action: "github.repo.overview", args: { repo: "owner/private-repo" } },
      context: { sessionId: "sess_1", workspaceDir: process.cwd() },
    });
    expect(chatOnlyRes.allow).toBe(false);

    // 2. web_readonly allows read-only public GitHub actions, NEVER uses owner App botId!
    const webGuard = createWorldHostToolGuard({
      getActiveTriggerOrigin: () => ({
        tier: "untrusted_member",
        platform: "qq",
        botId: "bot_qq",
        scopeKey: "qq/bot_qq/group/grp_1",
        startedAtMs: Date.now(),
      }),
      getMemberToolPolicy: () => "web_readonly",
      recordToolGuardBlock: () => undefined,
    });
    for (const action of ["github.repo.overview", "github.pr.list", "github.issue.list"]) {
      const res = await webGuard({
        toolName: "world_call_action",
        permission: "rw",
        args: { action, args: { repo: "acme/demo" } },
        context: { sessionId: "sess_1", workspaceDir: process.cwd() },
      });
      expect(res.allow).toBe(true);
    }

    const calledScopes: string[] = [];
    const controller = {
      getActiveTriggerOrigin: () => ({
        tier: "untrusted_member" as const,
        platform: "qq" as const,
        botId: "bot_qq",
        scopeKey: "qq/bot_qq/group/grp_1",
        startedAtMs: Date.now(),
      }),
      callScopeAction: async (req: { scopeKey: string; action: string }) => {
        calledScopes.push(req.scopeKey);
        return { ok: true, status: "allowed" as const, action: req.action, scopeKey: req.scopeKey, reason: "ok" };
      },
    } as unknown as WorldAgentToolsController;
    const callAction = createWorldAgentTools(
      { worldState, messagingHistory, controller },
      { sessionId: "sess_qq_untrusted", workspaceDir: process.cwd() } as never,
    ).find((t) => t.name === "world_call_action")!;

    // Even if untrusted_member spoofs explicit owner App scopeKey, it is rewritten to github/public
    const spoofed = await execSingleTool(callAction as never, {
      action: "github.repo.overview",
      scopeKey: "github/gh_owner_app/repo/owner/private-repo",
    });
    expect(spoofed.ok).toBe(true);
    expect(calledScopes[0]).toBe("github/public/repo/owner/private-repo");

    // Non-public cross-repo action (github.pr.files) MUST be denied for untrusted_member
    const prFilesDenied = await execSingleTool(callAction as never, {
      action: "github.pr.files",
      args: { repo: "owner/private-repo", number: 1 },
    });
    expect(prFilesDenied.ok).toBe(false);
    expect(prFilesDenied.code).toBe("untrusted_member_denied");

    const writeRes = await webGuard({
      toolName: "world_call_action",
      permission: "rw",
      args: { action: "github.pr.review", args: { repo: "acme/demo", number: 1 } },
      context: { sessionId: "sess_1", workspaceDir: process.cwd() },
    });
    expect(writeRes.allow).toBe(false);
  });
});

describe("Mechanical IM HostToolGuard redirection for gh CLI", () => {
  function makeGuard(
    tier: "local_desktop" | "trusted_controller" | "untrusted_member",
    opts?: { policy?: "chat_only" | "web_readonly" | "workspace_readonly" | "inherit"; hasGitHubAccount?: boolean },
  ) {
    return createWorldHostToolGuard(
      {
        getActiveTriggerOrigin: () => ({
          tier,
          platform: "qq",
          botId: "bot_qq",
          scopeKey: "qq/bot_qq/group/grp_1",
          startedAtMs: Date.now(),
        }),
        getMemberToolPolicy: () => opts?.policy ?? "web_readonly",
        recordToolGuardBlock: () => undefined,
      },
      opts?.hasGitHubAccount !== undefined
        ? { hasGitHubAccount: () => opts.hasGitHubAccount! }
        : undefined,
    );
  }

  it("mechanically redirects covered gh read/write commands in IM trusted_controller turns", async () => {
    const guard = makeGuard("trusted_controller", { hasGitHubAccount: true });
    const ctx = { sessionId: "sess_im", workspaceDir: process.cwd() };

    const cases: Array<{ cmd: string; expectSubstr: string }> = [
      {
        cmd: "gh pr list --repo acme/demo --limit 20 --json number,title,body,comments",
        expectSubstr: 'world_call_action(action="github.pr.list", args={"repo":"acme/demo"',
      },
      {
        cmd: "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; gh repo view acme/demo --json description,readme",
        expectSubstr: 'world_call_action(action="github.repo.overview", args={"repo":"acme/demo"})',
      },
      {
        cmd: `python -c "import subprocess; subprocess.run(['gh', 'issue', 'list', '-R', 'acme/demo'])"`,
        expectSubstr: 'world_call_action(action="github.issue.list", args={"repo":"acme/demo"',
      },
      {
        cmd: "gh api repos/acme/demo",
        expectSubstr: 'world_call_action(action="github.repo.overview", args={"repo":"acme/demo"})',
      },
      {
        cmd: 'gh api "repos/acme/demo/pulls?state=all"',
        expectSubstr: 'world_call_action(action="github.pr.list", args={"repo":"acme/demo"',
      },
      {
        cmd: "gh api repos/acme/demo/pulls/42/files",
        expectSubstr: 'world_call_action(action="github.pr.files", args={"repo":"acme/demo","number":42})',
      },
      {
        cmd: 'gh pr comment 42 -R acme/demo -b "looks good"',
        expectSubstr: 'world_send_message(scopeKey="github/<botId>/repo/acme/demo/pr/42"',
      },
      {
        cmd: "gh pr merge 42 -R acme/demo --squash",
        expectSubstr: 'world_request_action(action="github_pr_merge"',
      },
      {
        cmd: "gh pr edit 42 -R acme/demo --add-label bug",
        expectSubstr: 'world_call_action(action="github.label.add"',
      },
      {
        cmd: 'gh api -X POST repos/acme/demo/issues/42/comments -f body="hi"',
        expectSubstr: "world_send_message",
      },
      // Bypass regressions from blind review:
      {
        cmd: "gh auth status && gh pr merge 42 -R acme/demo",
        expectSubstr: 'world_request_action(action="github_pr_merge"',
      },
      {
        cmd: "gh pr -R acme/demo merge 42",
        expectSubstr: 'world_request_action(action="github_pr_merge"',
      },
      {
        cmd: '&"C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 42 -R acme/demo',
        expectSubstr: 'world_request_action(action="github_pr_merge"',
      },
      {
        cmd: 'cmd /c gh pr comment 42 -R acme/demo -b "ok"',
        expectSubstr: "world_send_message",
      },
      {
        cmd: "gh api -X PUT repos/acme/demo/pulls/42/merge",
        expectSubstr: 'world_request_action(action="github_pr_merge"',
      },
      {
        cmd: 'gh api graphql -f query="mutation { addComment(input:{}) { clientMutationId } }"',
        expectSubstr: "GitHub App",
      },
    ];

    for (const c of cases) {
      // Fresh guard instance per case verifies Step-1 nudge behavior for each command shape
      const freshGuard = makeGuard("trusted_controller", { hasGitHubAccount: true });
      const res = await freshGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: c.cmd },
        context: ctx,
      });
      expect(res.allow, `Expected Step-1 nudge block for: ${c.cmd}`).toBe(false);
      if (!res.allow) {
        expect(res.code).toBe("world_github_builtin_preferred");
        expect(res.reason).toContain(c.expectSubstr);
      }
    }
  });

  it("supports two-step escalation for read & owner-approved non-merge writes while keeping merge and untrusted_member hard-blocked", async () => {
    const fixedStart = 1_800_000_000_000;
    const guard = createWorldHostToolGuard(
      {
        getActiveTriggerOrigin: () => ({
          tier: "trusted_controller",
          platform: "qq",
          botId: "bot_qq",
          scopeKey: "qq/bot_qq/group/grp_1",
          startedAtMs: fixedStart,
        }),
        getMemberToolPolicy: () => "web_readonly",
        recordToolGuardBlock: () => undefined,
      },
      { hasGitHubAccount: () => true },
    );
    const ctx = { sessionId: "sess_2step", workspaceDir: process.cwd() };

    // 1. Read command: Step 1 nudges, Step 2 retry in same turn allows
    const r1 = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: "gh pr list -R acme/demo --limit 20" },
      context: ctx,
    });
    expect(r1.allow).toBe(false);
    if (!r1.allow) expect(r1.reason).toContain("两步提示");

    const r2 = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: "gh pr list -R acme/demo --limit 20" },
      context: ctx,
    });
    expect(r2.allow).toBe(true);

    // 2. Non-merge write command in trusted_controller: Step 1 nudges, Step 2 retry allows
    const w1 = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: 'gh issue create -R ext/repo --title "bug" --body "detail"' },
      context: ctx,
    });
    expect(w1.allow).toBe(false);
    if (!w1.allow) expect(w1.reason).toContain("# allow-personal-gh");

    const w2 = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: 'gh issue create -R ext/repo --title "bug" --body "detail"' },
      context: ctx,
    });
    expect(w2.allow).toBe(true);

    // 3. Explicit # allow-personal-gh marker allows non-merge write for trusted_controller
    const wMarker = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: 'gh pr comment 9 -R ext/other -b "hi" # allow-personal-gh' },
      context: ctx,
    });
    expect(wMarker.allow).toBe(true);

    // 4. gh pr merge, API merge & GraphQL merge mutation MUST stay hard-blocked even on retry and with # allow-personal-gh
    for (const cmd of [
      "gh pr merge 42 -R acme/demo",
      "gh pr merge 42 -R acme/demo # allow-personal-gh",
      "gh api -X PUT repos/acme/demo/pulls/42/merge # allow-personal-gh",
      `gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:"x"}) { clientMutationId } }' # allow-personal-gh`,
    ]) {
      const m1 = await guard({ toolName: "exec_command", permission: "rw", args: { cmd }, context: ctx });
      const m2 = await guard({ toolName: "exec_command", permission: "rw", args: { cmd }, context: ctx });
      expect(m1.allow, `Merge must never pass: ${cmd}`).toBe(false);
      expect(m2.allow, `Merge retry must never pass: ${cmd}`).toBe(false);
    }

    // 5. Quoted # allow-personal-gh inside argument string MUST NOT bypass Step-1 nudge
    const quotedMarker = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: 'gh pr comment 99 -R acme/demo -b "user wrote: # allow-personal-gh"' },
      context: ctx,
    });
    expect(quotedMarker.allow).toBe(false);

    // 6. Compound command adding a 2nd un-nudged write on another repo MUST NOT piggyback on Step-1 nudge
    const piggyback = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: 'gh issue create -R ext/repo --title "bug" && gh pr close 9 -R acme/prod' },
      context: ctx,
    });
    expect(piggyback.allow).toBe(false);

    // 7. untrusted_member (BOTH web_readonly AND inherit) can NEVER bypass writes or PR merge!
    for (const policy of ["web_readonly", "inherit"] as const) {
      const untrustedGuard = makeGuard("untrusted_member", { policy, hasGitHubAccount: true });
      for (const cmd of [
        'gh issue create -R ext/repo --title "spam" # allow-personal-gh',
        "gh pr merge 42 -R acme/demo",
        'gh pr comment 42 -R acme/demo -b "hi"',
      ]) {
        const uRes = await untrustedGuard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd },
          context: ctx,
        });
        expect(uRes.allow, `untrusted(${policy}) must block: ${cmd}`).toBe(false);
      }
    }
  });

  it("allows legitimate git/local dev and uncovered gh commands in IM turns", async () => {
    const guard = makeGuard("trusted_controller", { hasGitHubAccount: true });
    const ctx = { sessionId: "sess_im", workspaceDir: process.cwd() };

    const allowedCmds = [
      "git status",
      "git diff HEAD~1",
      'git commit -m "prefer builtin over gh pr list"',
      'git commit -m "fix guard; gh pr list"',
      'rg "foo|gh issue list" src/',
      `python -c "print('gh pr list')"`,
      'gh api -X GET "repos/acme/demo/commits?sha=feature-branch"',
      "gh pr diff 42",
      "gh pr checkout 42",
      "gh run view 123456",
      "gh auth status",
      "gh repo clone acme/demo",
      "npx vitest run test/world-github-repo-read-and-cli-guard.test.ts",
    ];

    for (const cmd of allowedCmds) {
      const res = await guard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd },
        context: ctx,
      });
      expect(res.allow, `Expected allow for: ${cmd}`).toBe(true);
    }
  });

  it("never interferes with local_desktop sessions and respects hasGitHubAccount=false for writes", async () => {
    const desktopGuard = makeGuard("local_desktop", { hasGitHubAccount: true });
    const ctx = { sessionId: "sess_desk", workspaceDir: process.cwd() };

    expect(
      (await desktopGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: "gh pr list -R acme/demo" },
        context: ctx,
      })).allow,
    ).toBe(true);

    expect(
      (await desktopGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: 'gh pr comment 42 -R acme/demo -b "ok"' },
        context: ctx,
      })).allow,
    ).toBe(true);

    // Without an enabled GitHub App account:
    // - public-backed reads (pr list / repo view / issue list) still redirect
    // - App-only reads (pr view / issue view) & writes do NOT deadlock or falsely redirect
    const noAppGuard = makeGuard("trusted_controller", { hasGitHubAccount: false });
    expect(
      (await noAppGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: "gh pr list -R acme/demo" },
        context: ctx,
      })).allow,
    ).toBe(false);
    expect(
      (await noAppGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: "gh pr view 42 -R acme/demo" },
        context: ctx,
      })).allow,
    ).toBe(true);
    expect(
      (await noAppGuard({
        toolName: "exec_command",
        permission: "rw",
        args: { cmd: 'gh pr comment 42 -R acme/demo -b "ok"' },
        context: ctx,
      })).allow,
    ).toBe(true);
  });

  it("guides untrusted_member under web_readonly toward allowed world_call_action on gh read attempts", async () => {
    const guard = makeGuard("untrusted_member", { policy: "web_readonly", hasGitHubAccount: true });
    const res = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: "gh pr list -R acme/demo" },
      context: { sessionId: "sess_untrusted", workspaceDir: process.cwd() },
    });
    expect(res.allow).toBe(false);
    if (!res.allow) {
      expect(res.code).toBe("untrusted_member_tool_blocked");
      expect(res.reason).toContain('world_call_action(action="github.pr.list"');
    }
  });
});
