// Build a local verification host using the same two Penguin entry points
// as the desktop bundler. Only the required support preset is carried.
import { createRequire } from 'node:module'
import { join, dirname, resolve, basename } from 'node:path'
import {
  readdirSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import assert from 'node:assert/strict'
import { verify } from './installation.mjs'
import { digest, hostCheck } from './doctor.mjs'
import { notices, outputOf } from './worker.mjs'
const [input, output, ...extra] = process.argv.slice(2)
assert.ok(
  input && output && !extra.length,
  'pack-lab <joint-installation> <new-lab-directory>',
)
const root = resolve(input),
  dest = resolve(output)
const installation = verify(root, { bench: true })
const penguin = join(root, 'penguin')
const table = 'packages/server/src/ifaces.json'
hostCheck(join(penguin, table))
const fresh = () =>
  assert.ok(
    !lstatSync(dest, { throwIfNoEntry: false }),
    'choose a new lab directory',
  )
fresh()
const tmp = mkdtempSync(join(dirname(dest), '.' + basename(dest) + '-'))
const { build } = createRequire(join(penguin, 'package.json'))('esbuild')
const files = {}
function put(relative, data) {
  const path = join(tmp, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { flag: 'wx' })
  files[relative] = digest(data)
}
const inputs = {}
// Fail closed if either binary is accidentally started with a desktop profile.
const banner = [
  'if(process.env.PENGUIN_CONNECTOR_LAB!=="isolated" || !localBase(process.cwd()).startsWith("connector-host-") || process.env.PENGUIN_HOME!==localJoin(process.cwd(),"home"))throw Error("start_with_lab_check");',
  'import {createRequire as useRequire} from "node:module";',
  'import {fileURLToPath as localPath} from "node:url";',
  'import {dirname as localDir,basename as localBase,join as localJoin} from "node:path";',
  'var require=useRequire(import.meta.url),__filename=localPath(import.meta.url),__dirname=localDir(__filename);',
].join(' ')
for (const file of [
  'packages/server/dist/index.js',
  'packages/cli/dist/penguin.js',
]) {
  const out = await build({
    absWorkingDir: penguin,
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    keepNames: true,
    write: false,
    metafile: true,
    minifyWhitespace: true,
    logLevel: 'silent',
    banner: { js: banner },
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    },
  })
  Object.assign(inputs, outputOf(out).inputs)
  put(file, out.outputFiles[0].contents)
}
put(
  'package.json',
  JSON.stringify({ name: 'connector-test-host', type: 'module', private: true }),
)
// Creating the default project requires the support preset. Include just
// its published data under the normal release-library path, never a link
// to the build tree or the surrounding plugin catalogue.
const support = join(penguin, 'plugins/penguin-support')
const data = JSON.parse(readFileSync(join(support, 'package.json')))
const server = JSON.parse(
  readFileSync(join(penguin, 'packages/server/package.json')),
)
assert.equal(server.name, '@prismshadow/penguin-server')
assert.equal(data.name, '@penguinharness/penguin-support')
assert.equal(server.version, data.version)
put(
  'packages/server/package.json',
  JSON.stringify({
    name: server.name,
    version: server.version,
    type: 'module',
    private: true,
    dependencies: { [data.name]: data.version },
  }),
)
function stage(relative) {
  const source = join(support, relative)
  const stat = lstatSync(source)
  if (stat.isDirectory()) {
    for (const file of readdirSync(source).sort()) {
      assert.match(file, /^[A-Za-z0-9_][-A-Za-z0-9._]*$/)
      assert.notEqual(file, 'node_modules')
      stage(relative + '/' + file)
    }
    return
  }
  assert.ok(stat.isFile() && stat.size <= 1024 * 1024, 'unexpected support file')
  put(
    'packages/server/dist/release-library/penguin-support/' + relative,
    readFileSync(source),
  )
}
for (const folder of [
  'package.json',
  'ifaces.json',
  'skills',
  'workbenches',
  'LICENSE',
  'icon.svg',
  'docs',
])
  stage(folder)
put(table, readFileSync(join(penguin, table)))
put('LICENSE', readFileSync(join(penguin, 'LICENSE')))
put('NOTICES.txt', notices(penguin, inputs))
put('check.mjs', readFileSync(new URL('check-lab.mjs', import.meta.url)))
for (const file of [
  'lifecycle.mjs',
  'archive.mjs',
  'world-package.mjs',
  'doctor.mjs',
  'package-media.mjs',
])
  put('scripts/' + file, readFileSync(new URL(file, import.meta.url)))
assert.deepEqual(verify(root, { bench: true }), installation)
const receipt = {
  schema: 1,
  scope: 'isolated',
  sources: installation.versions,
  connector: installation.connector,
  fingerprint: installation.fingerprint,
  files,
}
writeFileSync(join(tmp, 'lab.json'), JSON.stringify(receipt, null, 2) + '\n', {
  flag: 'wx',
})
fresh()
renameSync(tmp, dest)
console.log(
  JSON.stringify({
    mode: 'isolated',
    files: Object.keys(files).length,
    fingerprint: installation.fingerprint,
  }),
)
