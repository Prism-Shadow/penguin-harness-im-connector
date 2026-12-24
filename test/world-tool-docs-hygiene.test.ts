/**
 * Hygiene regression checks for tool descriptions, runtime recipes, and `SKILL.md`:
 * - No stale/non-existent tool names in `SKILL.md` (`world_get_history`, `world_manage_filters`, `world_request_approval`)
 * - No internal codenames (`Magpie`, `DSH Super-Agent`) or anecdotal UI examples in general docs/recipes
 * - Accurate platform capability description for `world_ask_user` (Feishu supports native buttons)
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWorldAgentTools } from "../src/agent/index.js";
import { buildAskUserTool } from "../src/agent/tool-defs-messaging.js";
import { buildGuideTool } from "../src/agent/tool-defs-status.js";
import { EXTENSION_COLD_START_RECOMMENDATION } from "../src/engine/extension-packs.js";
import { getWorldGuideRecipes } from "../src/engine/recipes.js";

describe("Tool descriptions, recipes & SKILL.md hygiene", () => {
  it("SKILL.md references only real registered tool names and omits anecdotal examples", () => {
    const skillText = fs.readFileSync(
      path.resolve(process.cwd(), "skills", "world-collaboration", "SKILL.md"),
      "utf8",
    );
    expect(skillText).not.toContain("world_get_history");
    expect(skillText).not.toContain("world_manage_filters");
    expect(skillText).not.toContain("world_request_approval");
    expect(skillText).not.toContain("Chrome screenshot rendering");
    expect(skillText).not.toContain("_imProgressNudge");
    expect(skillText).not.toContain("粉绯红");
    expect(skillText).not.toContain("1906706705");
    expect(skillText).toContain("world_read_history");
    expect(skillText).toContain("world_filter");
    expect(skillText).toContain("world_request_action");

    // English-primary SKILL.md must remain consistently English except the single
    // intentional non-ASCII slash command example (`/日报`) explaining ASCII aliases.
    const cjkWithoutAllowedExample = skillText.replace(/`\/日报`/g, "");
    expect(cjkWithoutAllowedExample).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("world_ask_user accurately documents Feishu native button support", () => {
    const tool = buildAskUserTool({ controller: {} } as never, { agentId: "a", workspaceDir: "." });
    expect(tool.definition.description).toContain("Telegram/Discord/Feishu");
    expect(tool.definition.description).toContain("QQ/WeChat/GitHub");
    expect(tool.definition.description).not.toContain("QQ/Feishu/WeChat/GitHub");
  });

  it("all registered World Agent tool schemas are pure English with zero bilingual duplication", () => {
    const tools = createWorldAgentTools(
      { worldState: {}, messagingHistory: {}, controller: {} } as never,
      { agentId: "a", workspaceDir: "." },
    );
    expect(tools.length).toBeGreaterThanOrEqual(15);
    for (const t of tools) {
      expect(t.definition.description, `${t.name} description contains CJK`).not.toMatch(/[\u4e00-\u9fff]/);
      expect(
        JSON.stringify(t.definition.parameters ?? {}),
        `${t.name} parameters contain CJK`,
      ).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("world_guide, recipes, CLI security guide, and cold-start recommendation avoid internal codenames and hype copy", () => {
    const guideTool = buildGuideTool();
    expect(guideTool.definition.description).not.toMatch(/Magpie|DSH Super-Agent|World v2/i);
    expect(EXTENSION_COLD_START_RECOMMENDATION).not.toContain("3 秒一键");

    const allRecipes = JSON.stringify(getWorldGuideRecipes());
    expect(allRecipes).not.toMatch(/Magpie|DSH \/|3 秒一键|TG\/DC 原生按钮/i);
    expect(allRecipes).toContain("Telegram/Discord/飞书原生按钮");
    expect(allRecipes).toContain("/approve");
    expect(allRecipes).toContain("/reject");

    const securityCmdsText = fs.readFileSync(
      path.resolve(process.cwd(), "src", "cli", "security-cmds.ts"),
      "utf8",
    );
    expect(securityCmdsText).not.toMatch(/Magpie|DSH Super-Agent/i);
  });
});
