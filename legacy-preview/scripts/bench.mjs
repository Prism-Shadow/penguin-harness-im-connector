// Local regression selection only. No real account, live adapter or model flags.
import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { prepared, verify } from './installation.mjs'
import { smoke, suites, testEnv } from './suites.mjs'
import { packages, plan, unitEvidence, unitPath, summarize } from './cases.mjs'

function run(cwd, args, env) {
  const child = spawnSync(process.execPath, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return { ok: !child.error && child.status === 0, output: child.stdout }
}

const [out, ...ids] = process.argv.slice(2)
const base = { format: 1, mode: 'loopback', liveVerified: false }
function bench() {
  if (out === '--list' && !ids.length)
    return { ...base, status: 'listed', cases: plan([]).goals }
  if (!out || out.startsWith('-'))
    return { ...base, status: 'invalid_arguments' }
  let selection
  try {
    selection = plan(ids)
  } catch {
    return { ...base, status: 'unknown_case' }
  }
  let root, snapshot
  try {
    root = realpathSync(resolve(out))
    snapshot = verify(root, { bench: true })
    prepared(root)
  } catch {
    return { ...base, status: 'installation_unverified' }
  }
  const checks = []
  for (const key of selection.jobs.filter((x) => suites.includes(x))) {
    const { cwd, args, env } = smoke(root, snapshot.world, key)
    const start = performance.now()
    const { ok } = run(cwd, args, env)
    checks.push({
      id: key,
      status: ok ? 'passed' : 'failed',
      ms: Math.round(performance.now() - start),
    })
  }
  for (const [plugin, path] of Object.entries(packages)) {
    const keys = selection.jobs.filter((id) => id.startsWith(plugin + '/'))
    if (!keys.length) continue
    const cwd = join(root, 'penguin', path)
    const args = [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--silent',
      '--retry=0',
      '--reporter=json',
      ...keys.map(unitPath),
    ]
    const { ok, output } = run(cwd, args, testEnv(root))
    let report
    try {
      report = JSON.parse(output)
    } catch {}
    checks.push(...unitEvidence(cwd, keys, report, ok))
  }
  try {
    prepared(root)
    if (!isDeepStrictEqual(verify(root, { bench: true }), snapshot))
      throw Error('changed')
  } catch {
    return { ...base, status: 'installation_changed' }
  }
  const goals = summarize(selection, checks)
  const ok = goals.every((g) => g.status === 'passed')
  return {
    ...base,
    status: ok ? 'passed' : 'failed',
    connector: snapshot.connector,
    versions: snapshot.versions,
    fingerprint: snapshot.fingerprint,
    cases: goals,
    checks,
  }
}

let report
try {
  report = bench()
} catch {
  report = { ...base, status: 'runner_error' }
}
console.log(JSON.stringify(report))
if (!['passed', 'listed'].includes(report.status)) process.exitCode = 1
