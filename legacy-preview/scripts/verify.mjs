import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { smoke, suites } from './suites.mjs'
import { verify } from './installation.mjs'

const [out, ...more] = process.argv.slice(2)
if (!out || more.length) throw Error('verify <installation>')
const root = resolve(out)
const { versions, connector, files, world } = verify(root)
const passed = []
for (const suite of suites) {
  console.log('Checking ' + suite)
  const { args, cwd, env } = smoke(root, world, suite)
  execFileSync(process.execPath, args, {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  passed.push(suite)
}
verify(root)
console.log(
  JSON.stringify({ versions, connector, files, mode: 'loopback', passed }),
)
