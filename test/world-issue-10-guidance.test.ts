/**
 * Issue #10: Verify lean IM collaboration guidance (direct passive reply for fast turns
 * and isolated subagent / background offload for heavy multi-step work).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IM_COLLAB_GUIDANCE } from "../src/engine/extension-runner.js";

describe("Issue #10: Subagent delegation & lean IM collaboration guidance", () => {
  it("documents direct passive replies and host-neutral subagent/background offload", () => {
    expect(IM_COLLAB_GUIDANCE).toContain("直接输出最终正文");
    expect(IM_COLLAB_GUIDANCE).toContain("subagent");
    expect(IM_COLLAB_GUIDANCE).toContain("world_handover_scope(action='background')");

    const skillPath = path.resolve(process.cwd(), "skills", "world-collaboration", "SKILL.md");
    const skillText = fs.readFileSync(skillPath, "utf8");
    expect(skillText).toContain("Direct Passive Replies for Simple & Fast Turns");
    expect(skillText).toContain("isolated subagent tool if available");
    expect(skillText).toContain('world_handover_scope(action="background", prompt=...)');
  });
});
