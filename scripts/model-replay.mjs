// Operator-only entry point. Offline bench and package-replay never import it.
// Resolve one explicitly selected Penguin project after verifying both installations.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, lstatSync } from 'node:fs'
import { join, basename, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { packageInput } from './package-input.mjs'
import { testEnv } from './suites.mjs'

export function modelConfig(project) {
  const choice = project?.default_model
  const source = project?.providers?.[choice?.provider]
  if (
    source?.client_type !== 'mmsp' ||
    typeof source.base_url !== 'string' ||
    typeof source.api_key !== 'string' ||
    !/^[!-~]{1,4096}$/.test(source.api_key) ||
    typeof choice?.model_id !== 'string' ||
    !/^[-a-z0-9_./:]{1,128}$/i.test(choice.model_id)
  )
    throw Error('unsupported_profile')
  const base = source.base_url.replace(/\/+$/, '')
  const url = URL.parse(base)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    base !== (url.origin + url.pathname).replace(/\/+$/, '')
  )
    throw Error('invalid_provider')
  const stream = base.endsWith('/v1/stream')
    ? base
    : base.endsWith('/v1')
      ? base + '/stream'
      : base + '/v1/stream'
  return { model: choice.model_id, key: source.api_key, stream }
}

function main() {
  const [joint, dir, flag, file, ...rest] = process.argv.slice(2)
  const base = {
    suite: 'model-replay',
    mode: 'mock',
    model: 'provider',
    liveVerified: false,
  }
  let stage = 'explicit_opt_in_required'
  try {
    assert.ok(
      joint &&
        dir &&
        flag === '--allow-model' &&
        file &&
        basename(file) === '.project_config.toml' &&
        !rest.length,
    )
    stage = 'installation_unverified'
    const { root, bundle, installation, pkg, verifyResult } = packageInput(
      joint,
      dir,
    )
    const cwd = join(root, 'penguin')
    const env = testEnv(root)
    delete env.WORLD_TEST_RECEIVER
    env.WORLD_TEST_PORTABLE = bundle
    stage = 'invalid_profile'
    const stat = lstatSync(file)
    assert.ok(stat.isFile() && stat.size <= 1048576)
    const { parse } = createRequire(join(cwd, 'packages/core/package.json'))(
      'smol-toml',
    )
    const config = modelConfig(parse(readFileSync(file, 'utf8')))
    stage = 'runner_failed'
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./provider-runner.mjs', import.meta.url)),
        '--allow-model',
        join(root, installation.world),
      ],
      {
        cwd,
        env,
        windowsHide: true,
        timeout: 240000,
        encoding: 'utf8',
        stdio: 'pipe',
        input: JSON.stringify(config),
      },
    )
    const run = JSON.parse(output.trim().split('\n').at(-1))
    const stamp = {
      version: pkg.version,
      digest: pkg.digest,
      fingerprint: installation.fingerprint,
    }
    if (!run.ok) {
      process.exitCode = 1
      return {
        ...base,
        ...stamp,
        status: 'failed',
        step: run.step,
        requests: run.requests,
      }
    }
    stage = 'unexpected_result'
    const r = run.result
    assert.ok(
      r.mode === 'mock' &&
        r.model === 'provider' &&
        r.steps === 16 &&
        r.tasks === 9 &&
        r.sessions === 5 &&
        r.replies === 8 &&
        r.uploads === 1 &&
        r.files === 1 &&
        r.toolCalls === 4 &&
        r.usage.requests === 13 &&
        run.requests === 13,
    )
    assert.deepEqual(r.controls, { A00: 'filtered', B00: 'observed' })
    stage = 'installation_changed'
    verifyResult(r)
    return { ...base, ...stamp, status: 'passed', result: r }
  } catch {
    process.exitCode = 1
    return { ...base, status: 'failed', stage }
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  console.log(JSON.stringify(main()))
