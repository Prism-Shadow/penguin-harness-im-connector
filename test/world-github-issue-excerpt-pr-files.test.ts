/**
 * Unit tests for budgeted `github.issue.info` (`bodyExcerpt` <= 600 chars, HTML comment
 * stripping, UTF-16 surrogate-safe truncation) and compact default `github.pr.files`
 * (`includePatch: false` default cutting ~90% payload bloat, opt-in `includePatch: true`).
 */
import { describe, expect, it } from "vitest";
import { executeGitHubRestAction } from "../src/transports/github/github-transport.js";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Budgeted github.issue.info excerpt & compact github.pr.files", () => {
  it("returns stripped, surrogate-safe bodyExcerpt on github.issue.info without extra requests", async () => {
    const hugeBody = `<!-- internal template comment -->\n## Summary\n\n\n\nAdded streaming support ${"🚀".repeat(350)} and fixed bugs.`;
    let calls = 0;
    const ctx = {
      botId: "gh_demo",
      apiBaseUrl: "https://api.github.com",
      issueMetaCache: new Map(),
      auth: {
        redact: (s: string) => s,
        fetchWithAuth: async () => {
          calls += 1;
          return jsonResp({
            number: 365,
            title: "feat: streaming support",
            state: "open",
            pull_request: { url: "https://api.github.com/repos/acme/demo/pulls/365" },
            user: { login: "alice" },
            labels: [],
            assignees: [],
            comments: 2,
            html_url: "https://github.com/acme/demo/pull/365",
            body: hugeBody,
          });
        },
      },
    };

    const res = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/gh_demo/repo/acme/demo/issue/365",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.issue.info",
      args: { repo: "acme/demo", number: 365 },
    });

    expect(calls).toBe(1);
    expect(res.ok).toBe(true);
    const excerpt = String(res.result?.bodyExcerpt ?? "");
    expect(excerpt).toContain("## Summary");
    expect(excerpt).not.toContain("internal template comment");
    expect(excerpt).toContain("[truncated, fullLen=");
    expect(excerpt.length).toBeLessThan(680);
    expect(res.result?.bodyTruncated).toBe(true);
    // No split UTF-16 high surrogate
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(excerpt)).toBe(false);
  });

  it("omits per-file diff patches by default on github.pr.files (>85% smaller) and restores them with includePatch=true", async () => {
    const bigFiles = Array.from({ length: 10 }, (_, i) => ({
      filename: `src/module_${i}.ts`,
      status: "modified",
      additions: 40,
      deletions: 10,
      changes: 50,
      patch: `@@ -1,10 +1,40 @@\n${"+const line = 'x'.repeat(80);\n".repeat(40)}`,
    }));

    const ctx = {
      botId: "gh_demo",
      apiBaseUrl: "https://api.github.com",
      issueMetaCache: new Map(),
      auth: {
        redact: (s: string) => s,
        fetchWithAuth: async () => jsonResp(bigFiles),
      },
    };

    const compact = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/gh_demo/repo/acme/demo/pr/365",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.pr.files",
      args: { repo: "acme/demo", number: 365 },
    });
    expect(compact.ok).toBe(true);
    expect(compact.result?.patchesOmitted).toBe(true);
    expect(String(compact.result?.hint)).toContain("includePatch: true");
    const compactFiles = compact.result?.files as Array<Record<string, unknown>>;
    expect(compactFiles).toHaveLength(10);
    expect(compactFiles[0]?.patch).toBeUndefined();

    const detailed = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/gh_demo/repo/acme/demo/pr/365",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.pr.files",
      args: { repo: "acme/demo", number: 365, includePatch: true },
    });
    expect(detailed.ok).toBe(true);
    expect(detailed.result?.patchesOmitted).toBeUndefined();
    const detailedFiles = detailed.result?.files as Array<Record<string, unknown>>;
    expect(String(detailedFiles[0]?.patch)).toContain("const line");

    expect(JSON.stringify(compact.result).length).toBeLessThan(
      JSON.stringify(detailed.result).length * 0.15,
    );

    // Explicit includePatch: false MUST win even if maxPatchCharsPerFile is also supplied
    const explicitOff = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/gh_demo/repo/acme/demo/pr/365",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.pr.files",
      args: { repo: "acme/demo", number: 365, includePatch: false, maxPatchCharsPerFile: 500 },
    });
    expect(explicitOff.result?.patchesOmitted).toBe(true);
  });

  it("handles repeated unclosed HTML comments in linear time and redacts secrets before truncation", async () => {
    const redactions: string[] = [];
    const ctx = {
      botId: "gh_demo",
      apiBaseUrl: "https://api.github.com",
      issueMetaCache: new Map(),
      auth: {
        redact: (s: string) => {
          redactions.push(s);
          return s.replace(/ghp_[A-Za-z0-9]+/g, "[REDACTED]");
        },
        fetchWithAuth: async () =>
          jsonResp({
            number: 99,
            title: "adversarial body",
            state: "open",
            user: { login: "alice" },
            labels: [],
            assignees: [],
            comments: 0,
            html_url: "https://github.com/acme/demo/issues/99",
            body: `Token ghp_secret1234567890 ${"<!--".repeat(4_000)}`,
          }),
      },
    };

    const t0 = Date.now();
    const res = await executeGitHubRestAction(ctx as never, {
      scopeKey: "github/gh_demo/repo/acme/demo/issue/99",
      chatId: "acme/demo",
      chatKind: "group",
      action: "github.issue.info",
      args: { repo: "acme/demo", number: 99, bodyChars: "200" },
    });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(200);
    expect(res.ok).toBe(true);
    expect(String(res.result?.bodyExcerpt)).not.toContain("ghp_secret");
    expect(String(res.result?.bodyExcerpt)).toContain("[REDACTED]");
    expect(redactions.length).toBeGreaterThan(0);
  });
});
