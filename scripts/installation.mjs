import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export const pins = JSON.parse(
  readFileSync(new URL('../sources.lock.json', import.meta.url)),
)
export function prepared(root) {
  const versions = JSON.parse(readFileSync(join(root, 'versions.json')))
  assert.deepEqual(
    versions,
    pins,
    'prepared sources differ from sources.lock.json',
  )
  return versions
}

// R77 used the old dependency key. Never probe the legacy package as a
// recovery path for an incomplete install in the current slot.
function worldPath(root) {
  const runtime = 'receiver/runtime'
  const { dependencies = {} } = JSON.parse(
    readFileSync(join(root, runtime, 'package.json')),
  )
  const current = runtime + '/node_modules/world'
  if (Object.hasOwn(dependencies, 'world')) return current
  if (
    Object.hasOwn(dependencies, 'world-im') &&
    !lstatSync(join(root, current), { throwIfNoEntry: false })
  )
    return runtime + '/node_modules/world-im'
  throw Error('unrecognized World installation')
}

// A local consistency check, not a signature. Every path is chosen here,
// never read from an untrusted list of files in installed.json.
export function filesOf(root) {
  return inventory(root).files
}

function inventory(root) {
  const world = worldPath(root)
  const files = {}
  function record(path) {
    const file = join(root, path)
    const stat = lstatSync(file)
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort())
        if (!name.endsWith('.map') && !name.endsWith('.d.ts'))
          record(path + '/' + name)
      return
    }
    assert.ok(stat.isFile(), 'unexpected link in output: ' + path)
    files[path] = createHash('sha256').update(readFileSync(file)).digest('hex')
  }
  for (const path of [
    'receiver/dist',
    'receiver/ifaces.json',
    'receiver/package.json',
    'receiver/runtime/package.json',
    'receiver/runtime/package-lock.json',
    world,
    'receiver/runtime/node_modules/silk-wasm',
    'penguin/packages/cli/dist',
    'penguin/packages/server/dist',
  ])
    record(path)
  for (const file of [
    'receiver/dist/index.js',
    'penguin/packages/cli/dist/penguin.js',
    'penguin/packages/server/dist/index.js',
    world + '/package.json',
    world + '/src/cli.mjs',
  ])
    assert.ok(Object.hasOwn(files, file), 'missing entry: ' + file)
  return { files, world }
}

export function verify(root) {
  const expected = prepared(root)
  const stamp = JSON.parse(readFileSync(join(root, 'installed.json')))
  assert.deepEqual(stamp.versions, expected, 'stale installation')
  assert.equal(stamp.contract?.major, 1, 'incompatible World installation')
  const { files, world } = inventory(root)
  assert.deepEqual(
    stamp.files,
    files,
    'installation changed, rebuild before testing',
  )
  return { versions: expected, files: Object.keys(files).length, world }
}
