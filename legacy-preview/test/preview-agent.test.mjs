import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "../preview/agent.mjs";

test("the managed QQ profile rotates a separate World token and retires it at shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "preview-agent-"));
  try {
    const initial = await provision(root, root, { tools: { builtin: ["shell"] } }, 3123);
    const file = join(root, "agents", initial.agentId, "agent_state/system_config.yaml");
    const first = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(first.tools.builtin, []);
    assert.equal(first.tools.mcpServers.length, 1);
    const { env } = first.tools.mcpServers[0].config;
    assert.equal(env.WORLD_AGENT_PROFILE, "delegated");
    assert.equal(env.WORLD_HOOK_PORT, "3123");
    assert.equal(env.WORLD_HOOK_TOKEN, undefined);
    await initial.release();
    assert.equal((await readFile(file, "utf8")).includes(env.WORLD_AGENT_TOKEN), false);
    const second = await provision(root, root, {}, 3445);
    assert.notEqual(env.WORLD_AGENT_TOKEN, second.env.WORLD_AGENT_TOKEN);
    await initial.release();
    assert.ok((await readFile(file, "utf8")).includes(second.env.WORLD_AGENT_TOKEN));
    await writeFile(file, "edited");
    await second.release();
    await assert.rejects(provision(root, root, {}, 3445), /edited_qq_agent/);
    assert.equal(await readFile(file, "utf8"), "edited");
  } finally { await rm(root, { recursive: true }) }
});
