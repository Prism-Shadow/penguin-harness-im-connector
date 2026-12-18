// Injected into the packaged Receiver only. Nothing is written to the
// server's process.env. An operator can still choose an explicit trusted path.
import { fileURLToPath } from 'node:url'
const env = { ...process.env }
if (env.PENGUIN_WORLD_HOOK !== undefined) {
  env.PENGUIN_WORLD_CLI ??= fileURLToPath(
    new URL('./worker.mjs', import.meta.url),
  )
  if (env.WORLD_AGENT_TOKEN !== undefined)
    env.WORLD_AGENT_ENTRY ??= fileURLToPath(
      new URL('../local-world/agent.mjs', import.meta.url),
    )
}
export { env as 'process.env' }
