import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { smoke, suites } from '../scripts/suites.mjs'

test('each smoke runs only a fixed offline entry in the selected installation', () => {
  assert.equal(new Set(suites).size, 11)
  for (const name of suites) {
    const root = 'installed'
    const { env, args, cwd } = smoke(root, 'world', name)
    assert.deepEqual(Object.keys(env).sort(), [
      'PATH',
      'SystemRoot',
      'TEMP',
      'TMP',
      'WORLD_TEST_RECEIVER',
    ])
    assert.equal(env.WORLD_TEST_RECEIVER, join(root, 'receiver'))
    assert.equal(cwd, join(root, 'penguin'))
    assert.deepEqual(args, [
      '--import',
      'tsx',
      'plugins/world-receiver/test/' + name + '-smoke.mjs',
      join(root, 'world'),
      cwd,
      '--offline',
    ])
  }
  for (const bad of [
    '../managed',
    'qq-group-probe',
    'live',
    'field-session',
    '--help',
    null,
  ])
    assert.throws(() => smoke('example', 'world', bad), /unknown offline suite/)
})
