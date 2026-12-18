import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { entries, manifest, inventory, inspect } from '../scripts/doctor.mjs'

function build(t) {
  const dir = mkdtempSync(join(tmpdir(), 'im-install-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'package')
  const put = (name, data = 'sample') => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  for (const name of entries) put(name)
  const version = '0.1.0-local'
  put(
    'package.json',
    JSON.stringify({
      name: '@penguinharness/world-receiver',
      version,
      main: './dist/index.js',
    }),
  )
  const stamp = { schema: 1, protocol: 1, version, files: inventory(root) }
  put(manifest, JSON.stringify(stamp))
  return { dir, root, stamp, put }
}
test('portable preflight requires the sealed payload and both host slots', (t) => {
  const { dir, root } = build(t)
  const table = join(dir, 'ifaces.json')
  const host = { modules: {}, ifaces: {} }
  assert.equal(inspect(root).serverSlots, 'unchecked')
  for (const name of ['QQTransport', 'FeishuSdk']) {
    const ref = '@prismshadow/penguin-library-messaging#' + name + 'Handle'
    host.modules[name + 'Provider'] = { provides: { service: ref } }
    host.ifaces[ref] = { slots: { receivers: {} } }
    writeFileSync(table, JSON.stringify(host))
    if (name === 'QQTransport')
      assert.throws(() => inspect(root, table), /incompatible_platform_slots/)
  }
  assert.equal(inspect(root, table).serverSlots, 'matched')
})
test('reject oversized files, missing or replaced workers, unknown files and invalid protocol', (t) => {
  const { root, stamp, put } = build(t)
  put(manifest, JSON.stringify({ ...stamp, protocol: 2 }))
  assert.throws(() => inspect(root), /bundle_changed/)
  put(manifest, JSON.stringify(stamp))
  const f = 'dist/worker.mjs'
  rmSync(join(root, f))
  assert.throws(() => inspect(root), /missing_entry/)
  put(f, 'outside')
  assert.throws(() => inspect(root), /bundle_changed/)
  put(f, Buffer.alloc(5242881))
  assert.throws(() => inspect(root), /package_limit/)
  put(f)
  put('.npmrc')
  assert.throws(() => inspect(root), /unexpected_entry/)
})
