import assert from 'node:assert/strict'
import test from 'node:test'
import { reconcile } from '../scripts/locks.mjs'
const cli =
  "      '@penguinharness/world-trigger':\n        specifier: workspace:*\n        version: link:../../plugins/world-trigger\n"
const base = 'importers:\n  packages/cli:\n    dependencies:\n\npackages:\n'
const block = (n) => '\n  plugins/world-' + n + ':\n    devDependencies: {}\n'
const make = (n) => base.replace('\npackages:', block(n) + '\npackages:')
const t = make('trigger').replace('dependencies:\n', 'dependencies:\n' + cli)
const r = make('receiver')
test('only the three isolated entries are composed', () => {
  assert.equal(
    reconcile(base, t, r),
    t.replace(block('trigger'), block('receiver') + block('trigger')),
  )
  for (const invalid of [t + t, t.replace(cli, ''), t + 'drift'])
    assert.throws(() => reconcile(base, invalid, r))
  assert.throws(() => reconcile(base, t, r + 'drift'))
  assert.throws(() => reconcile(base + 'new', t, r))
})
