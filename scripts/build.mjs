// Use only trusted sources, in a new directory produced by prepare.mjs.
import {
  readFileSync,
  mkdirSync,
  cpSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { filesOf, prepared } from './installation.mjs'

const [out, arg, ...extra] = process.argv.slice(2)
if (!out || (arg && arg !== '--offline') || extra.length)
  throw Error('build <prepared> [--offline]')
const root = resolve(out)
const versions = prepared(root)
const main = join(root, 'penguin')
const world = join(root, 'world')
const plugin = join(root, 'receiver')
if (existsSync(plugin)) throw Error('choose a fresh output directory')
const offline = arg ? ['--offline'] : []
// Only fixed options are passed to the Windows package manager shims.
// Paths chosen by the caller stay in cwd, never in shell expressions.
function run(cwd, manager, ...args) {
  const opts = { cwd, stdio: 'inherit', windowsHide: true }
  if (process.platform === 'win32') {
    if (!args.every((a) => /^[a-zA-Z0-9@./=_~-]+$/.test(a)))
      throw Error('invalid build argument')
    execFileSync('cmd.exe', ['/d', '/c', manager + '.cmd', ...args], opts)
  } else execFileSync(manager, args, opts)
}
run(main, 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts', ...offline)
run(
  main,
  'pnpm',
  '--workspace-concurrency=2',
  '--filter',
  '@prismshadow/penguin-cli...',
  '--filter',
  '@penguinharness/world-receiver...',
  '--if-present',
  'run',
  'build',
)
mkdirSync(plugin)
for (const part of ['package.json', 'ifaces.json', 'dist'])
  cpSync(join(main, 'plugins/world-receiver', part), join(plugin, part), {
    recursive: true,
  })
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
)
const meta = JSON.parse(readFileSync(join(world, 'package.json')))
assert.equal(meta.name, 'world-im')
assert.match(meta.version, /^\d+\.\d+\.\d+$/)
const archive = 'world-im-' + meta.version + '.tgz'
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
  dependencies: { 'world-im': 'file:' + archive },
}
json('package.json', app)
const lock = JSON.parse(readFileSync(join(world, 'package-lock.json')))
const pkg = lock.packages['']
assert.equal(pkg.name, meta.name)
assert.equal(pkg.version, meta.version)
lock.packages['node_modules/world-im'] = {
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
const installed = createRequire(join(runtime, 'package.json'))
const { negotiate } = await import(
  pathToFileURL(installed.resolve('world-im/runtime')).href
)
const contract = negotiate({
  major: 1,
  required: [
    'scopes',
    'qq.receiver',
    'qq.permissions',
    'qq.media',
    'inbox.lease',
    'origin.reply',
    'accounts.autoSession',
  ],
})
const encoder = await import(pathToFileURL(installed.resolve('silk-wasm')).href)
assert.equal(typeof encoder.encode, 'function')
const files = filesOf(root)
writeFileSync(
  join(root, 'installed.json'),
  JSON.stringify(
    { versions, contract, files, packageIntegrity: 'sha512-' + digest },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
)
console.log(
  'Installed packaged World, Penguin Server, CLI and Receiver. No account enabled.',
)
