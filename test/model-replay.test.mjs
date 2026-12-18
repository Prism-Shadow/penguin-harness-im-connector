import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { modelConfig } from '../scripts/model-replay.mjs'

function project(base_url, override = {}) {
  return {
    default_model: { model_id: 'demo', provider: 'chosen' },
    providers: {
      unused: { api_key: 'never-use' },
      chosen: {
        base_url,
        client_type: 'mmsp',
        api_key: 'demo-key',
        other: 'private',
        ...override,
      },
    },
    private_prompt: 'local only',
  }
}

test('only the selected MMSP configuration reaches the synthetic replay', () => {
  for (const tail of ['', '/', '/v1', '/v1/', '/v1/stream']) {
    assert.deepEqual(
      modelConfig(project('https://example.invalid/api' + tail)),
      {
        stream: 'https://example.invalid/api/v1/stream',
        key: 'demo-key',
        model: 'demo',
      },
    )
  }
})
test('reject ambiguous endpoints, wrong protocols and absent defaults', () => {
  for (const value of [
    'http://example.invalid',
    'https://user:pw@example.invalid',
    'https://example.invalid/?auth=secret',
    'https://example.invalid/#frag',
    'file:///tmp/demo',
    'https://example.invalid/a/../b',
  ]) {
    assert.throws(() => modelConfig(project(value)), /invalid_provider/)
  }
  const base = 'https://example.invalid'
  assert.throws(
    () => modelConfig(project(base, { client_type: 'other' })),
    /unsupported_profile/,
  )
  assert.throws(
    () => modelConfig(project(base, { api_key: 'bad\nvalue' })),
    /unsupported_profile/,
  )
  assert.throws(() => modelConfig({}), /unsupported_profile/)
})
test('CLI does not select a project implicitly or inherit credentials from the operator', () => {
  const entry = fileURLToPath(
    new URL('../scripts/model-replay.mjs', import.meta.url),
  )
  for (const args of [
    [],
    ['joint', 'bundle'],
    ['joint', 'bundle', '--offline', '.project_config.toml'],
    ['joint', 'bundle', '--allow-model', 'wrong'],
    ['joint', 'bundle', '--allow-model', '.project_config.toml', 'extra'],
  ]) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot,
        WORLD_TOKEN: 'secret-marker',
        PENGUIN_API_TOKEN: 'secret-marker',
      },
    })
    assert.equal(result.status, 1)
    const body = JSON.parse(result.stdout)
    assert.equal(body.stage, 'explicit_opt_in_required')
    assert.equal(body.liveVerified, false)
    assert.ok(!result.stdout.includes('secret-marker'))
    assert.equal(result.stderr, '')
  }
})
