// Bundled with resolveDir set to Penguin's packages/cli/src by worker.mjs.
// Use the real CLI Task/session and approval implementations, without dispatching
// any other Penguin command or searching the user's globally installed CLI.
import { existsSync, readFileSync } from 'node:fs'
import { Command } from 'commander'
import { getMessages, resolveLanguage } from './messages/index.ts'
import {
  localTextTask,
  localIMSession,
  localOutput,
  createIMSession,
} from './text-task.ts'
import { registerIM } from '../../../plugins/world-trigger/src/im-commands.ts'

try {
  const args = process.argv.slice(2)
  if (args[0] !== 'im' || args[1] !== 'serve')
    throw Error('invalid_worker_command')
  // Capture once. An overwrite on disk must not make the previous process
  // advertise its successor's version to the administrator.
  const file = new URL('../connector.json', import.meta.url)
  const stamp = existsSync(file) ? JSON.parse(readFileSync(file)) : undefined
  const workerVersion = stamp?.schema === 1 ? stamp.version : undefined
  const t = getMessages(resolveLanguage())
  const app = new Command()
    .name('connector-worker')
    .configureOutput({ writeErr() {} })
    .exitOverride()
  registerIM(app.command('im'), {
    workerVersion,
    stdout: process.stdout,
    stderr: process.stderr,
    runTextTask: localTextTask(t),
    imSession: localIMSession(t),
    createIMSession: createIMSession(t),
    watchIMOutput: localOutput(t),
  })
  await app.parseAsync(args, { from: 'user' })
} catch (error) {
  if (error?.code !== 'commander.helpDisplayed' || error?.exitCode !== 0) {
    console.error(
      error?.message === 'hook_worker_busy'
        ? 'hook_worker_busy'
        : 'worker_start_failed',
    )
    process.exitCode = 1
  }
}
