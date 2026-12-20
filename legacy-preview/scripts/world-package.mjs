import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

// Only fixed options are passed to the Windows package manager shims.
// Paths chosen by the caller stay in cwd, never in shell expressions.
export function run(cwd, manager, ...args) {
  // npm prints the resulting filename even with --silent. A caller such as
  // archive or lifecycle owns stdout and emits exactly one JSON document.
  const quietPack =
    manager === 'npm' && args[0] === 'pack' && args.includes('--silent')
  const opts = {
    cwd,
    stdio: quietPack ? ['ignore', 'ignore', 'inherit'] : 'inherit',
    windowsHide: true,
  }
  if (process.platform === 'win32') {
    if (!args.every((a) => /^[a-zA-Z0-9@./=_~-]+$/.test(a)))
      throw Error('invalid build argument')
    execFileSync('cmd.exe', ['/d', '/c', manager + '.cmd', ...args], opts)
  } else execFileSync(manager, args, opts)
}

// npm preserves the tarball's real package name under the private world key.
// Keep the source lock's exact dependencies and integrity values.
export function installWorld(root, offline) {
  const world = join(root, 'world')
  const plugin = join(root, 'receiver')
  const meta = JSON.parse(readFileSync(join(world, 'package.json')))
  assert.ok(typeof meta.name === 'string' && meta.name)
  assert.match(meta.version, /^\d+\.\d+\.\d+$/)
  assert.match(meta.bin?.world, /^(?:\.\/)?src\/cli\.mjs$/)
  const lock = JSON.parse(readFileSync(join(world, 'package-lock.json')))
  const pkg = lock.packages['']
  assert.equal(pkg.name, meta.name)
  assert.equal(pkg.version, meta.version)
  assert.ok(
    !Object.hasOwn(lock.packages, 'node_modules/world'),
    'reserved World slot',
  )
  const runtime = join(plugin, 'runtime')
  mkdirSync(runtime)
  run(
    world,
    'npm',
    'pack',
    '--ignore-scripts',
    '--silent',
    '--pack-destination',
    '../receiver/runtime',
    ...offline,
  )
  const [packed, ...extra] = readdirSync(runtime)
  assert.match(packed, /\.tgz$/)
  assert.equal(extra.length, 0)
  const archive = 'world.tgz'
  renameSync(join(runtime, packed), join(runtime, archive))
  const digest = createHash('sha512')
    .update(readFileSync(join(runtime, archive)))
    .digest('base64')
  const json = (name, value) =>
    writeFileSync(join(runtime, name), JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx',
    })
  const app = {
    name: 'connector-runtime',
    version: '0.0.0',
    private: true,
    dependencies: { world: 'file:' + archive },
  }
  json('package.json', app)
  lock.packages['node_modules/world'] = {
    ...pkg,
    resolved: 'file:' + archive,
    integrity: 'sha512-' + digest,
  }
  lock.packages[''] = app
  json('package-lock.json', { ...lock, name: app.name, version: app.version })
  run(
    runtime,
    'npm',
    'ci',
    '--include=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    ...offline,
  )
  const installed = JSON.parse(
    readFileSync(join(runtime, 'node_modules/world/package.json')),
  )
  assert.equal(installed.name, meta.name)
  assert.equal(installed.version, meta.version)
  return 'sha512-' + digest
}

export function runtimeImport(root, specifier) {
  const runtime = join(root, 'receiver/runtime')
  const local = createRequire(join(runtime, 'package.json'))
  const file = local.resolve(specifier)
  const pkg = join(runtime, 'node_modules', specifier.split('/')[0])
  const part = relative(pkg, file)
  if (isAbsolute(part) || part === '..' || part.startsWith('..' + sep))
    throw Error('unexpected dependency outside runtime')
  return import(pathToFileURL(file).href)
}
