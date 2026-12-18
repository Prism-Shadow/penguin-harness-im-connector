// Export a private, locally installable Penguin server plugin. No registry.
import { createRequire } from 'node:module'
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  renameSync,
  mkdtempSync,
} from 'node:fs'
import { resolve, join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verify } from './installation.mjs'
import { outputOf } from './worker.mjs'
import {
  entries,
  manifest,
  inventory,
  inspect,
  digest,
  hostCheck,
} from './doctor.mjs'
import assert from 'node:assert/strict'

const [input, target, ...rest] = process.argv.slice(2)
assert.ok(
  input && target && !rest.length,
  'pack <joint-installation> <new-directory>',
)
const root = resolve(input),
  dest = resolve(target)
const installed = verify(root, { bench: true })
assert.equal(installed.world, 'receiver/runtime/node_modules/world')
const stamp = JSON.parse(readFileSync(join(root, 'installed.json')))
for (const file of ['worker/worker.mjs', 'worker/NOTICES.txt'])
  assert.ok(
    Object.hasOwn(stamp.files, file),
    'rebuild with standalone worker support',
  )
const table = join(root, 'penguin/packages/server/src/ifaces.json')
hostCheck(table)
assert.ok(
  !lstatSync(dest, { throwIfNoEntry: false }),
  'choose a fresh output directory',
)
const stage = mkdtempSync(join(dirname(dest), '.' + basename(dest) + '-'))
const plug = join(root, 'receiver')
const { build, transform } = createRequire(join(root, 'penguin/package.json'))(
  'esbuild',
)
const put = (file, content) =>
  writeFileSync(join(stage, file), content, { flag: 'wx' })
const json = (data) => JSON.stringify(data, null, 2) + '\n'
const asset = (path) => readFileSync(new URL(path, import.meta.url))
const opts = {
  target: 'node24',
  format: 'esm',
  keepNames: true,
  logLevel: 'silent',
}
const bundle = async (file, entry, extra = {}) => {
  const out = await build({
    ...opts,
    absWorkingDir: plug,
    platform: 'node',
    mainFields: ['module', 'main'],
    write: false,
    bundle: true,
    minifyWhitespace: true,
    metafile: true,
    entryPoints: [entry],
    ...extra,
  })
  outputOf(out)
  put(file, out.outputFiles[0].contents)
}
mkdirSync(join(stage, 'dist'))
mkdirSync(join(stage, 'local-world'))
// Keep import.meta.url relative to the *installed* copy. No developer paths,
// package manager state, bundled credentials or node_modules in the payload.
await bundle('dist/index.js', 'dist/index.js', {
  inject: [fileURLToPath(new URL('portable-env.mjs', import.meta.url))],
})
for (const name of ['runtime', 'agent', 'cli']) {
  const file = name + '.mjs'
  await bundle('local-world/' + file, join(root, installed.world, 'src', file))
}
const silk = join(plug, 'runtime/node_modules/silk-wasm')
put('local-world/silk.wasm', readFileSync(join(silk, 'lib/silk.wasm')))
put(
  'NOTICES.txt',
  readFileSync(join(root, 'worker/NOTICES.txt'), 'utf8') +
    '\nsilk-wasm\n' +
    readFileSync(join(silk, 'LICENSE'), 'utf8'),
)
put('LICENSE', asset('../LICENSE'))
put('ifaces.json', readFileSync(join(plug, 'ifaces.json')))
put('doctor.mjs', asset('doctor.mjs'))
const { code } = await transform(readFileSync(join(root, 'worker/worker.mjs')), {
  ...opts,
  minify: true,
})
put('dist/worker.mjs', code)
const {
  name,
  version: base,
  license,
  engines,
  keywords,
} = JSON.parse(readFileSync(join(plug, 'package.json')))
// Changes in the packaging code can change the payload for the same build.
const payload = digest(
  json(
    entries
      .filter((file) => file !== 'package.json')
      .map((file) => [file, digest(readFileSync(join(stage, file)))]),
  ),
)
const version =
  base +
  '-connector.g' +
  installed.connector.commit.slice(0, 12) +
  '.p' +
  payload.slice(0, 12)
put(
  'package.json',
  json({
    name,
    version,
    license,
    engines,
    keywords,
    private: true,
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js', './package.json': './package.json' },
    bin: { world: './local-world/cli.mjs' },
  }),
)
const files = inventory(stage)
put(
  manifest,
  json({
    schema: 1,
    protocol: 1,
    version,
    build: installed.connector,
    sources: installed.versions,
    fingerprint: installed.fingerprint,
    serverTable: digest(readFileSync(table)),
    files,
  }),
)
const checked = inspect(stage, table)
assert.deepEqual(verify(root, { bench: true }), installed)
assert.ok(!lstatSync(dest, { throwIfNoEntry: false }), 'destination changed')
renameSync(stage, dest)
console.log(JSON.stringify(checked))
