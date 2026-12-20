import { join } from 'node:path'
import { tmpdir } from 'node:os'

export const suites = [
  'managed',
  'qq',
  'qq-output',
  'qq-voice',
  'feishu',
  'history',
  'session-hook',
  'account-isolation',
  'account-agent',
  'delegated',
  'field-replay',
]

// Each test starts its own isolated children. Never copy the calling
// operator's profile, default account, provider keys or Node flags.
export function testEnv(root) {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: tmpdir(),
    TMP: tmpdir(),
    WORLD_TEST_RECEIVER: join(root, 'receiver'),
  }
}

export function smoke(root, world, suite) {
  if (!suites.includes(suite)) throw Error('unknown offline suite')
  const cwd = join(root, 'penguin')
  const args = [
    '--import',
    'tsx',
    'plugins/world-receiver/test/' + suite + '-smoke.mjs',
    join(root, world),
    cwd,
    '--offline',
  ]
  return { cwd, args, env: testEnv(root) }
}
