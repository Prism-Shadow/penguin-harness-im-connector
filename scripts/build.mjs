// Use only trusted sources, in a new directory produced by prepare.mjs.
import { mkdirSync, cpSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { installWorld, run, runtimeImport } from './world-package.mjs'
import assert from 'node:assert/strict'
import { buildWorker } from './worker.mjs'
import { benchFilesOf, filesOf, prepared } from './installation.mjs'

const [out, arg, ...extra] = process.argv.slice(2)
if (!out || (arg && arg !== '--offline') || extra.length)
  throw Error('build <prepared> [--offline]')
const root = resolve(out)
const { versions, connector } = prepared(root)
const main = join(root, 'penguin')
const plugin = join(root, 'receiver')
if (existsSync(plugin)) throw Error('choose a fresh output directory')
const offline = arg ? ['--offline'] : []
run(
  main,
  'pnpm',
  'install',
  '--frozen-lockfile',
  '--ignore-scripts',
  ...offline,
)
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
const packageIntegrity = installWorld(root, offline)
const { negotiate } = await runtimeImport(root, 'world/runtime')
const contract = negotiate({
  major: 1,
  required: [
    'scopes',
    'qq.receiver',
    'qq.permissions',
    'qq.media',
    'inbox.lease',
    'inbox.controls',
    'origin.reply',
    'accounts.autoSession',
  ],
})
const encoder = await runtimeImport(root, 'silk-wasm')
assert.equal(typeof encoder.encode, 'function')
await buildWorker(main, join(root, 'worker'))
const files = filesOf(root)
const bench = benchFilesOf(root)
writeFileSync(
  join(root, 'installed.json'),
  JSON.stringify(
    { versions, connector, contract, files, bench, packageIntegrity },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
)
console.log(
  'Installed packaged World, Penguin Server, CLI, Receiver and standalone worker. No account enabled.',
)
