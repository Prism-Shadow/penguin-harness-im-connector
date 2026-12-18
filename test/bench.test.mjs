import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { plan, unitEvidence, unitPath, summarize } from '../scripts/cases.mjs'
import { existsSync } from 'node:fs'

const cwd = fileURLToPath(new URL('../plugins/world-trigger/', import.meta.url))
const run = (...args) => {
  const p = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/bench.mjs', import.meta.url)), ...args],
    { encoding: 'utf8', windowsHide: true },
  )
  assert.equal(p.stderr, '')
  assert.equal(p.stdout.trim().split(/\r?\n/).length, 1)
  const result = JSON.parse(p.stdout)
  assert.equal(result.mode, 'loopback')
  assert.equal(result.liveVerified, false)
  return { result, code: p.status }
}
test('selection uses a closed list, shares work and pins each selected Trigger test to the connector tree', () => {
  const selection = plan(['Q05', 'Q04', 'Q05', 'Q06'])
  assert.deepEqual(
    selection.goals.map((g) => g.id),
    ['Q05', 'Q04', 'Q06'],
  )
  assert.equal(
    selection.jobs.filter((x) => x === 'trigger/task-grant').length,
    1,
  )
  // Other Receiver tests come from the locked Penguin revision, and are
  // covered by the installation manifest before running the benchmark.
  for (const key of plan([]).jobs.filter((x) => x.startsWith('trigger/'))) {
    assert.ok(existsSync(resolve(cwd, unitPath(key))), key)
  }
  for (const id of [
    '__proto__',
    'constructor',
    'Q13',
    'Q1',
    '../../test',
    '--live',
    '',
  ])
    assert.throws(() => plan(['Q03', id]), /unknown_case/)
})
test('list requires no installation, rejected arguments cannot run a live operation', () => {
  const list = run('--list')
  assert.equal(list.code, 0)
  assert.equal(list.result.cases.length, 12)
  for (const [args, status] of [
    [[], 'invalid_arguments'],
    [['not-an-install', 'Q01'], 'installation_unverified'],
    [['not-an-install', '--live'], 'unknown_case'],
  ]) {
    const r = run(...args)
    assert.equal(r.code, 1)
    assert.equal(r.result.status, status)
    assert.ok(!JSON.stringify(r.result).includes('not-an-install'))
  }
})
test('a failed or missing check fails only the cases that require it', () => {
  const selection = plan(['Q02', 'Q03', 'Q11'])
  const ok = selection.jobs.map((id) => ({ id, status: 'passed' }))
  const check = (rows) => summarize(selection, rows).map((g) => g.failed)
  assert.deepEqual(check(ok), [[], [], []])
  assert.deepEqual(check(ok.filter((r) => r.id !== 'field-replay')), [
    ['field-replay'],
    ['field-replay'],
    [],
  ])
  assert.deepEqual(
    check(
      ok.map((r) =>
        r.id === 'trigger/recovery' ? { ...r, status: 'incomplete' } : r,
      ),
    ),
    [[], [], ['trigger/recovery']],
  )
})
const id = 'trigger/identity'
const good = {
  name: resolve(cwd, unitPath(id)),
  status: 'passed',
  assertionResults: [{ status: 'passed', message: 'sensitive' }],
}
test('test evidence requires a unique selected file with executed passing assertions', () => {
  const verify = (rows, ok = true) =>
    unitEvidence(cwd, [id], { success: true, testResults: rows }, ok)[0]
  assert.deepEqual(verify([good]), { id, status: 'passed', tests: 1 })
  for (const rows of [
    [],
    [good, good],
    {},
    [null],
    [{ ...good, assertionResults: [null] }],
    [{ ...good, name: 'test/other.test.ts' }],
    [{ ...good, assertionResults: [] }],
    [{ ...good, assertionResults: [{ status: 'skipped' }] }],
  ]) {
    assert.notEqual(verify(rows).status, 'passed')
  }
  assert.equal(verify([good], false).status, 'incomplete')
  assert.equal(unitEvidence(cwd, [id], null, false)[0].status, 'incomplete')
})
test('failed assertions stay local, and passing sibling files remain identifiable', () => {
  const b = 'trigger/history'
  const rows = unitEvidence(
    cwd,
    [id, b],
    {
      success: false,
      testResults: [
        good,
        {
          name: resolve(cwd, unitPath(b)),
          status: 'failed',
          assertionResults: [
            { status: 'failed', failureMessages: ['sensitive'] },
          ],
        },
      ],
    },
    false,
  )
  assert.deepEqual(
    rows.map((r) => r.status),
    ['passed', 'failed'],
  )
  assert.doesNotMatch(JSON.stringify(rows), /sensitive|test.ts/)
})
