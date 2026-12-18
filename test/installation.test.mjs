import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pins, filesOf, prepared, verify } from '../scripts/installation.mjs'

const connector = { commit: 'a'.repeat(64), tree: 'b'.repeat(64), modules: 1 }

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
    'penguin/packages/core/dist/index.js',
    'penguin/packages/hmr/src/resources.ts',
    'penguin/packages/server/src/ifaces.json',
    'penguin/library/messaging/dist/qq-api.js',
    'penguin/plugins/world-receiver/src/runtime.ts',
    'penguin/plugins/world-receiver/test/qq-host.mjs',
  ])
    put(path)
  put('receiver/runtime/package.json', {
    dependencies: { [slot]: 'file:package.tgz' },
  })
  put('versions.json', pins)
  put('connector.json', connector)
  const stamp = {
    versions: pins,
    connector,
    contract: { major: 1 },
    files: filesOf(root),
  }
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
  assert.equal(verify(root).files, 18)
  const runtime = 'receiver/runtime/node_modules/world/src/runtime.mjs'
  put(runtime, 'changed')
  assert.throws(() => verify(root), /installation changed/)
  put(runtime)
  put('penguin/packages/cli/dist/extra.js')
  assert.throws(() => verify(root), /installation changed/)
})

test('offline verification checks its own fixtures and loaded transport', (t) => {
  const { root, stamp, put } = fixture(t)
  put('installed.json', stamp)
  for (const path of [
    'penguin/packages/core/dist/index.js',
    'penguin/packages/hmr/src/resources.ts',
    'penguin/packages/server/src/ifaces.json',
    'penguin/library/messaging/dist/qq-api.js',
    'penguin/plugins/world-receiver/src/runtime.ts',
    'penguin/plugins/world-receiver/test/qq-host.mjs',
  ]) {
    put(path, 'edited')
    assert.throws(() => verify(root), /installation changed/)
    put(path)
    verify(root)
  }
  put('penguin/plugins/world-receiver/test/unrecorded.mjs')
  assert.throws(() => verify(root), /installation changed/)
})

test('preflight binds the declared commit, current plugins tree and prepared bytes', (t) => {
  const { root, put } = fixture(t)
  const file = 'world-trigger/src/new.ts'
  const path = 'penguin/plugins/' + file
  const data = 'export const greeting = "你好"'
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), data)
  const hash = createHash('sha256')
    .update('blob ' + Buffer.byteLength(data) + '\0')
    .update(data)
    .digest('hex')
  // HEAD may have advanced past the recorded commit for documentation edits.
  const trees = new Map([
    ['HEAD', connector.tree],
    [connector.commit, connector.tree],
  ])
  function readGit(command, option, ref) {
    if (command === 'rev-parse') {
      assert.equal(option, '--verify')
      const [revision, path] = ref.split('^')
      assert.equal(path, '{commit}:plugins')
      return trees.get(revision) + '\n'
    }
    assert.deepEqual([command, option, ref], ['ls-tree', '-rz', connector.tree])
    return '100644 blob ' + hash + '\t' + file + '\0'
  }
  assert.deepEqual(prepared(root, readGit), { versions: pins, connector })
  for (const revision of trees.keys()) {
    trees.set(revision, 'c'.repeat(64))
    assert.throws(() => prepared(root, readGit), /tree mismatch/)
    trees.set(revision, connector.tree)
  }
  put('connector.json', { ...connector, modules: 2 })
  assert.throws(() => prepared(root, readGit), /module count mismatch/)
  put('connector.json', connector)
  put(path, 'old code')
  assert.throws(() => prepared(root, readGit), /changed prepared module/)
})

test('offline verification checks both the recorded identity and manifest bytes', (t) => {
  const { root, stamp, put } = fixture(t)
  put('installed.json', stamp)
  assert.deepEqual(verify(root).connector, connector)
  put('connector.json', { ...connector, tree: 'c'.repeat(64) })
  assert.throws(() => verify(root), /stale connector/)
  writeFileSync(join(root, 'connector.json'), JSON.stringify(connector) + '\n')
  assert.throws(() => verify(root), /installation changed/)
  put('connector.json', connector)
  put('installed.json', { ...stamp, connector: undefined })
  assert.throws(() => verify(root), /stale connector/)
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
