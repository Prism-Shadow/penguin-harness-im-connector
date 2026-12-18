// Build a local verification host using the same two Penguin entry points
// as the desktop bundler. Only the required support preset is carried.
import { bundleHost } from './bundle-host.mjs'
import { join, dirname, resolve, basename } from 'node:path'
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import assert from 'node:assert/strict'
import { verify } from './installation.mjs'
import { digest } from './doctor.mjs'
const [input, output, ...extra] = process.argv.slice(2)
assert.ok(
  input && output && !extra.length,
  'pack-lab <joint-installation> <new-lab-directory>',
)
const root = resolve(input),
  dest = resolve(output)
const installation = verify(root, { bench: true })
const penguin = join(root, 'penguin')
const fresh = () =>
  assert.ok(
    !lstatSync(dest, { throwIfNoEntry: false }),
    'choose a new lab directory',
  )
fresh()
const tmp = mkdtempSync(join(dirname(dest), '.' + basename(dest) + '-'))
const files = {}
function put(relative, data) {
  const path = join(tmp, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { flag: 'wx' })
  files[relative] = digest(data)
}
await bundleHost(penguin, put, 'isolated')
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
