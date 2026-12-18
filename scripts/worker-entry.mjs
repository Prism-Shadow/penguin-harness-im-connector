// Bundled with resolveDir set to Penguin's packages/cli/src by worker.mjs.
// Use the real CLI Task/session and approval implementations, without dispatching
// any other Penguin command or searching the user's globally installed CLI.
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
  const t = getMessages(resolveLanguage())
  const app = new Command()
    .name('connector-worker')
    .configureOutput({ writeErr() {} })
    .exitOverride()
  registerIM(app.command('im'), {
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
