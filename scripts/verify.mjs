import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { verify } from './installation.mjs'

const [out, ...more] = process.argv.slice(2)
if (!out || more.length) throw Error('verify <installation>')
const root = resolve(out)
const { versions, connector, files, world } = verify(root)
const cwd = join(root, 'penguin')
const plugin = join(root, 'receiver')
// Pass only machine essentials, never a default account, model profile or
// user-controlled Node flags. The tests start their own isolated children.
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: tmpdir(),
  TMP: tmpdir(),
  WORLD_TEST_RECEIVER: plugin,
}
const passed = []
for (const suite of [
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
]) {
  console.log('Checking ' + suite)
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'plugins/world-receiver/test/' + suite + '-smoke.mjs',
      join(root, world),
      cwd,
      '--offline',
    ],
    { cwd, env, stdio: 'inherit', windowsHide: true },
  )
  passed.push(suite)
}
verify(root)
console.log(
  JSON.stringify({ versions, connector, files, mode: 'loopback', passed }),
)
