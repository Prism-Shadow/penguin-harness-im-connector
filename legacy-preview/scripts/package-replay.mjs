// Reuse the field assertions but load the receiver, task worker and MCP peer
// from the payload. The harness alone still needs the matching test workspace.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { packageInput } from './package-input.mjs'
import { smoke } from './suites.mjs'

const [input, source, ...rest] = process.argv.slice(2)
assert.ok(
  input && source && !rest.length,
  'package-replay <joint-installation> <plugin-directory>',
)
const { root, bundle, installation, pkg, verifyResult } = packageInput(
  input,
  source,
)
const { args, cwd, env } = smoke(root, installation.world, 'field-replay')
delete env.WORLD_TEST_RECEIVER
env.WORLD_TEST_PORTABLE = bundle
const output = execFileSync(process.execPath, args, {
  env,
  cwd,
  windowsHide: true,
  timeout: 240000,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
})
const evidence = JSON.parse(output.trim().split('\n').at(-1))
assert.equal(evidence.suite, 'field-replay')
assert.equal(evidence.mode, 'mock')
assert.equal(evidence.model, 'loopback')
verifyResult(evidence)
console.log(
  JSON.stringify({
    ...evidence,
    digest: pkg.digest,
    liveVerified: false,
  }),
)
