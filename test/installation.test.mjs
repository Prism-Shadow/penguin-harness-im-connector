import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pins, filesOf, prepared, verify } from '../scripts/installation.mjs'

function fixture(t, slot = 'world') {
  const root = mkdtempSync(join(tmpdir(), 'connector-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (file, data = '') => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), JSON.stringify(data))
  }
  for (const path of [
    'receiver/dist/index.js',
    'receiver/package.json',
    'receiver/ifaces.json',
    'receiver/runtime/package-lock.json',
    'receiver/runtime/node_modules/silk-wasm/index.js',
    'receiver/runtime/node_modules/' + slot + '/package.json',
    'receiver/runtime/node_modules/' + slot + '/src/cli.mjs',
    'receiver/runtime/node_modules/' + slot + '/src/runtime.mjs',
    'penguin/packages/server/dist/index.js',
    'penguin/packages/cli/dist/penguin.js',
  ])
    put(path)
  put('receiver/runtime/package.json', {
    dependencies: { [slot]: 'file:package.tgz' },
  })
  put('versions.json', pins)
  const stamp = { versions: pins, contract: { major: 1 }, files: filesOf(root) }
  return { root, stamp, put }
}

test('an incomplete or incompatible install never passes preflight', (t) => {
  const { root, stamp, put } = fixture(t)
  assert.throws(() => verify(root), /ENOENT/)
  put('installed.json', { ...stamp, contract: { major: 2 } })
  assert.throws(() => verify(root), /incompatible/)
  put('versions.json', { ...pins, world: 'different revision' })
  assert.throws(() => prepared(root), /differ/)
})
test('detect changes outside the bin entry as well as additional files', (t) => {
  const { root, stamp, put } = fixture(t)
  put('installed.json', stamp)
  assert.equal(verify(root).files, 11)
  const runtime = 'receiver/runtime/node_modules/world/src/runtime.mjs'
  put(runtime, 'changed')
  assert.throws(() => verify(root), /installation changed/)
  put(runtime)
  put('penguin/packages/cli/dist/extra.js')
  assert.throws(() => verify(root), /installation changed/)
})
test('only an explicit legacy install can use the R77 package', (t) => {
  const { root, stamp, put } = fixture(t, 'world-im')
  put('installed.json', stamp)
  assert.equal(verify(root).world, 'receiver/runtime/node_modules/world-im')
  put('receiver/runtime/package.json', {
    dependencies: { world: 'file:world.tgz' },
  })
  assert.throws(() => filesOf(root), /ENOENT/)
  put('receiver/runtime/package.json', {
    dependencies: { 'world-im': 'file:package.tgz' },
  })
  put('receiver/runtime/node_modules/world/package.json')
  assert.throws(() => filesOf(root), /unrecognized/)
})
