import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export const pins = JSON.parse(
  readFileSync(new URL('../sources.lock.json', import.meta.url)),
)
function manifests(root) {
  const versions = JSON.parse(readFileSync(join(root, 'versions.json')))
  assert.deepEqual(
    versions,
    pins,
    'prepared sources differ from sources.lock.json',
  )
  const connector = JSON.parse(readFileSync(join(root, 'connector.json')))
  const { commit, tree, modules } = connector
  assert.deepEqual(connector, { commit, tree, modules }, 'invalid connector')
  assert.match(commit, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
  assert.match(tree, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
  assert.equal(commit.length, tree.length, 'invalid connector identity')
  assert.ok(Number.isSafeInteger(modules) && modules > 0, 'invalid module count')
  return { versions, connector }
}

function git(...args) {
  return execFileSync('git', args, {
    cwd: new URL('..', import.meta.url),
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  })
}

// Check the committed overlay before executing the prepared sources. A
// documentation-only commit can change HEAD without changing this tree.
export function prepared(root, readGit = git) {
  const result = manifests(root)
  const { commit, tree, modules } = result.connector
  for (const ref of ['HEAD', commit])
    assert.equal(
      readGit('rev-parse', '--verify', ref + '^{commit}:plugins').trim(),
      tree,
      'prepared connector tree mismatch',
    )
  const entries = readGit('ls-tree', '-rz', tree).split('\0').filter(Boolean)
  assert.equal(entries.length, modules, 'prepared module count mismatch')
  for (const record of entries) {
    const [meta, path] = record.split('\t')
    assert.match(meta, /^100644 blob [a-f0-9]{40}(?:[a-f0-9]{24})?$/)
    assert.match(
      path,
      /^world-(?:receiver|trigger)\/(?:src|test)\/[a-z0-9-]+(?:\.test)?\.(?:ts|mjs)$/,
    )
    let file = root
    for (const part of ['penguin', 'plugins', ...path.split('/')]) {
      file = join(file, part)
      assert.ok(!lstatSync(file).isSymbolicLink(), 'unexpected module link')
    }
    const data = readFileSync(file)
    const blob = createHash(tree.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + data.length + '\0')
      .update(data)
      .digest('hex')
    assert.equal(blob, meta.split(' ')[2], 'changed prepared module: ' + path)
  }
  return result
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

function collect(root, paths) {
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
  for (const path of paths) record(path)
  return files
}

// Vitest reads from the prepared TypeScript tree, including files supplied
// by Penguin rather than the Connector overlay. Keep the older smoke-test
// manifest readable without treating it as evidence for these extra inputs.
export function benchFilesOf(root) {
  const packages = [
    'plugins/world-trigger',
    'plugins/world-receiver',
    'library/messaging',
  ]
  const paths = [
    'penguin/tsconfig.base.json',
    'penguin/vitest.shared.ts',
    'penguin/plugins/world-trigger/src',
    'penguin/plugins/world-trigger/test',
    'penguin/library/messaging/src',
    'penguin/library/messaging/test',
    'penguin/library/messaging/vitest.config.ts',
  ]
  for (const dir of packages) {
    const path = 'penguin/' + dir
    paths.push(path + '/package.json', path + '/tsconfig.json')
    for (const name of readdirSync(join(root, path)).sort())
      if (/^vite(?:st)?\.config\./.test(name)) paths.push(path + '/' + name)
  }
  return collect(root, new Set(paths))
}

function inventory(root) {
  const world = worldPath(root)
  const files = collect(root, [
    'connector.json',
    // Accept original joint builds for bench. Portable export separately
    // requires the worker and notices to be present in this exact inventory.
    ...(lstatSync(join(root, 'worker'), { throwIfNoEntry: false })
      ? ['worker']
      : []),
    'receiver/dist',
    'receiver/ifaces.json',
    'receiver/package.json',
    'receiver/runtime/package.json',
    'receiver/runtime/package-lock.json',
    world,
    'receiver/runtime/node_modules/silk-wasm',
    'penguin/packages/cli/dist',
    'penguin/packages/server/dist',
    // The joint tests also execute workspace imports through tsx and the
    // built messaging transport. Include the fixtures themselves in the seal.
    'penguin/packages/core/dist',
    'penguin/packages/hmr/src',
    'penguin/packages/server/src/ifaces.json',
    'penguin/library/messaging/dist',
    'penguin/plugins/world-receiver/src',
    'penguin/plugins/world-receiver/test',
  ])
  for (const file of [
    'receiver/dist/index.js',
    'penguin/packages/cli/dist/penguin.js',
    'penguin/packages/server/dist/index.js',
    'penguin/packages/core/dist/index.js',
    'penguin/packages/hmr/src/resources.ts',
    'penguin/packages/server/src/ifaces.json',
    'penguin/library/messaging/dist/qq-api.js',
    'penguin/plugins/world-receiver/src/runtime.ts',
    'penguin/plugins/world-receiver/test/qq-host.mjs',
    world + '/package.json',
    world + '/src/cli.mjs',
  ])
    assert.ok(Object.hasOwn(files, file), 'missing entry: ' + file)
  return { files, world }
}

export function verify(root, { bench = false } = {}) {
  // A distributed installation must remain verifiable without a Git checkout.
  const { versions, connector } = manifests(root)
  const stamp = JSON.parse(readFileSync(join(root, 'installed.json')))
  assert.deepEqual(stamp.versions, versions, 'stale installation')
  assert.deepEqual(stamp.connector, connector, 'stale connector installation')
  assert.equal(stamp.contract?.major, 1, 'incompatible World installation')
  const { files, world } = inventory(root)
  assert.deepEqual(
    stamp.files,
    files,
    'installation changed, rebuild before testing',
  )
  const result = { versions, connector, files: Object.keys(files).length, world }
  if (!bench) return result
  assert.ok(stamp.bench, 'missing bench manifest, rebuild before testing')
  const tests = benchFilesOf(root)
  assert.deepEqual(stamp.bench, tests, 'bench inputs changed')
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([files, tests]))
    .digest('hex')
  return { ...result, testFiles: Object.keys(tests).length, fingerprint }
}
