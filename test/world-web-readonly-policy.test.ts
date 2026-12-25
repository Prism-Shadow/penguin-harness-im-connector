/**
 * Security & functional tests for the `web_readonly` untrusted-member tool policy:
 * - Allows read-only public web search/fetch (host web tools & strict `penguin tools search|fetch`)
 * - Blocks local workspace file reads (`read_file`), writes, arbitrary shell commands,
 *   shell injection metacharacters, disallowed flags (`--out`), and SSRF / private IPs.
 */
import { describe, expect, it } from "vitest";
import { normalizeWorldMemberToolPolicy, type WorldMemberToolPolicy } from "../src/shared/vocabulary.js";
import { createWorldHostToolGuard } from "../src/agent/tool-guard.js";
import {
  isPublicHttpUrl,
  isSafeReadOnlyWebCliCommand,
  isSafeReadOnlyWebTool,
} from "../src/agent/web-cli-guard.js";

describe("web_readonly member tool policy", () => {
  it("normalizes web_readonly cleanly in vocabulary", () => {
    expect(normalizeWorldMemberToolPolicy("web_readonly")).toBe("web_readonly");
    expect(normalizeWorldMemberToolPolicy("workspace_readonly")).toBe("workspace_readonly");
    expect(normalizeWorldMemberToolPolicy("chat_only")).toBe("chat_only");
    expect(normalizeWorldMemberToolPolicy("inherit")).toBe("inherit");
    expect(normalizeWorldMemberToolPolicy("unknown")).toBe("chat_only");
  });

  it("allows strictly clean penguin tools search/fetch commands and blocks all injection & SSRF payloads", () => {
    // Allowed clean commands
    expect(isSafeReadOnlyWebCliCommand("penguin tools search 'node 24 release notes' --count 5 --json")).toBe(true);
    expect(isSafeReadOnlyWebCliCommand('penguin tools search "TypeScript 5.8" --json')).toBe(true);
    expect(isSafeReadOnlyWebCliCommand("penguin tools fetch 'https://github.com/org/repo?tab=readme&v=1' --json")).toBe(true);
    expect(isSafeReadOnlyWebCliCommand("penguin tools fetch https://example.org/docs --json")).toBe(true);

    // Blocked: shell chaining, pipes, redirection, subshells, expansion
    const blockedCommands = [
      "penguin tools search 'hello'; whoami",
      "penguin tools search 'hello' && cat /etc/passwd",
      "penguin tools search 'hello' | grep secret",
      "penguin tools search 'hello' > out.txt",
      "penguin tools search \"$(whoami)\" --json",
      "penguin tools search \"`id`\" --json",
      "penguin tools search \"$SECRET\" --json",
      "penguin tools search \"%USERPROFILE%\" --json",
      "penguin tools search 'hello'\nwhoami",
      "penguin tools search 'unterminated",
      // Disallowed flags & subcommands
      "penguin tools fetch 'https://example.org' --out ./dump.json",
      "penguin tools search 'hello' --count 999 --json",
      "penguin tools t2i 'a cat' --json",
      "penguin tools i2t --image ./secret.png --prompt 'read'",
      "gh api repos/org/repo/contents",
      "curl https://example.org",
      // SSRF & private network targets
      "penguin tools fetch 'http://localhost:7378/api/world/status' --json",
      "penguin tools fetch 'http://127.0.0.1:7378/api/world/status' --json",
      "penguin tools fetch 'http://169.254.169.254/latest/meta-data/' --json",
      "penguin tools fetch 'http://192.168.1.1/' --json",
      "penguin tools fetch 'http://10.0.0.1/' --json",
      "penguin tools fetch 'http://172.16.0.5/' --json",
      "penguin tools fetch 'http://[::1]:7378/' --json",
      "penguin tools fetch 'http://0177.0.0.1/' --json",
      "penguin tools fetch 'http://2130706433/' --json",
      "penguin tools fetch 'file:///etc/passwd' --json",
      "penguin tools fetch 'https://user:pass@example.org/' --json",
    ];
    for (const cmd of blockedCommands) {
      expect(isSafeReadOnlyWebCliCommand(cmd), `should block: ${cmd}`).toBe(false);
    }

    expect(isPublicHttpUrl("https://github.com/Prism-Shadow/penguin-harness-im-connector")).toBe(true);
    expect(isPublicHttpUrl("http://127.0.0.1:7378")).toBe(false);
    expect(isPublicHttpUrl("http://metadata.internal/token")).toBe(false);
  });

  it("allows only read-only external web tools and rejects local FS tools", () => {
    expect(isSafeReadOnlyWebTool("web_search", "r")).toBe(true);
    expect(isSafeReadOnlyWebTool("web_fetch", "r")).toBe(true);
    expect(isSafeReadOnlyWebTool("mcp:tavily_search", "r")).toBe(true);
    expect(isSafeReadOnlyWebTool("web_fetch", "rw")).toBe(false);
    expect(isSafeReadOnlyWebTool("read_file", "r")).toBe(false);
    expect(isSafeReadOnlyWebTool("list_dir", "r")).toBe(false);
    expect(isSafeReadOnlyWebTool("grep_search", "r")).toBe(false);
    expect(isSafeReadOnlyWebTool("exec_command", "rw")).toBe(false);
  });

  it("HostToolGuard enforces chat_only vs web_readonly vs workspace_readonly boundaries cleanly", async () => {
    let policy: WorldMemberToolPolicy = "web_readonly";
    const blockedTools: string[] = [];
    const guard = createWorldHostToolGuard({
      getActiveTriggerOrigin: () => ({
        tier: "untrusted_member",
        platform: "qq",
        botId: "bot_demo",
        scopeKey: "qq/bot_demo/group/G1",
        senderId: "u_member",
        startedAtMs: Date.now(),
      }),
      getMemberToolPolicy: () => policy,
      recordToolGuardBlock: (e) => blockedTools.push(`${e.policy}:${e.toolName}`),
    });

    const ctx = { sessionId: "sess_1", agentId: "default", workspaceDir: "." };

    // 1. web_readonly: allows public web search/fetch, blocks read_file & arbitrary exec_command
    expect(
      (
        await guard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd: "penguin tools fetch 'https://github.com/org/repo' --json" },
          context: ctx,
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await guard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd: "penguin tools search 'penguin harness' --count 5 --json" },
          context: ctx,
        })
      ).allow,
    ).toBe(true);
    expect(
      (await guard({ toolName: "web_search", permission: "r", args: { query: "test" }, context: ctx }))
        .allow,
    ).toBe(true);

    const readLocal = await guard({
      toolName: "read_file",
      permission: "r",
      args: { file_path: ".env" },
      context: ctx,
    });
    expect(readLocal.allow).toBe(false);
    if (!readLocal.allow) expect(readLocal.reason).toContain("仅联网只读");

    const ghExec = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: "gh repo view org/repo" },
      context: ctx,
    });
    expect(ghExec.allow).toBe(false);
    if (!ghExec.allow) expect(ghExec.reason).toContain("penguin tools fetch");

    const ssrfExec = await guard({
      toolName: "exec_command",
      permission: "rw",
      args: { cmd: "penguin tools fetch 'http://127.0.0.1:7378/api/world/status' --json" },
      context: ctx,
    });
    expect(ssrfExec.allow).toBe(false);

    // 2. chat_only: blocks even safe penguin tools fetch & web_search
    policy = "chat_only";
    expect(
      (
        await guard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd: "penguin tools fetch 'https://example.org' --json" },
          context: ctx,
        })
      ).allow,
    ).toBe(false);
    expect(
      (await guard({ toolName: "web_search", permission: "r", args: { query: "test" }, context: ctx }))
        .allow,
    ).toBe(false);

    // 3. workspace_readonly: allows read_file AND safe penguin tools fetch, still blocks arbitrary exec_command
    policy = "workspace_readonly";
    expect(
      (await guard({ toolName: "read_file", permission: "r", args: { file_path: "README.md" }, context: ctx }))
        .allow,
    ).toBe(true);
    expect(
      (
        await guard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd: "penguin tools fetch 'https://example.org' --json" },
          context: ctx,
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await guard({
          toolName: "exec_command",
          permission: "rw",
          args: { cmd: "rm -rf ." },
          context: ctx,
        })
      ).allow,
    ).toBe(false);
    expect(blockedTools.length).toBeGreaterThanOrEqual(5);
  });
});
