// Local desktop runtime. Ship Node and Electron separately. Never traverse
// a user profile, the repository root or an installation's node_modules.
import { join, resolve, dirname, basename } from 'node:path'
import {
  readFileSync, lstatSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, renameSync,
} from 'node:fs'
import assert from 'node:assert/strict'
import { verify } from './installation.mjs'
import { bundleHost } from './bundle-host.mjs'
import { desktopSdk } from './desktop-sdk.mjs'
import { inventory, verifyDesktop } from './desktop-integrity.mjs'
import { entries, inspect, manifest } from './doctor.mjs'

const [input, bundle, output, ...rest] = process.argv.slice(2)
assert.ok(input && bundle && output && !rest.length, 'pack-preview <joint> <plugin> <new-runtime>')
const root = resolve(input), plugin = resolve(bundle), dest = resolve(output)
const fresh = () => assert.ok(!lstatSync(dest, { throwIfNoEntry: false }), 'output_exists')
fresh()
const installation = verify(root, { bench: true })
const penguin = join(root, 'penguin')
const info = inspect(plugin, join(penguin, 'packages/server/src/ifaces.json'))
const release = JSON.parse(readFileSync(join(plugin, manifest)))
assert.deepEqual(release.build, installation.connector, 'plugin_build_mismatch')
assert.equal(release.fingerprint, installation.fingerprint, 'plugin_fingerprint_mismatch')
const web = 'packages/web/dist'
assert.ok(lstatSync(join(penguin, web, 'index.html')).isFile(), 'missing_web_build')

const tmp = mkdtempSync(join(dirname(dest), '.' + basename(dest) + '-'))
function put(relative, body) {
  const file = join(tmp, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, { flag: 'wx' })
}

function resources(relative) {
  const src = join(penguin, relative)
  const stat = lstatSync(src)
  if (stat.isDirectory()) {
    for (const child of readdirSync(src).sort()) {
      assert.match(child, /^[@A-Za-z0-9_-][A-Za-z0-9._-]*$/)
      // The web editor ships declaration trees in two static asset folders.
      if (child === 'node_modules') assert.ok([web + '/types', web + '/workbench-runtime/types'].includes(relative))
      resources(relative + '/' + child)
    }
  } else {
    assert.ok(stat.isFile() && stat.size < 16 * 1024 * 1024, 'invalid_web_entry')
    if (relative.includes('/node_modules/')) assert.match(basename(relative), /^(?:package\.json|licen[cs]e|.+\.d\.m?ts)$/i)
    put('penguin/' + relative, readFileSync(src))
  }
}

await bundleHost(penguin, (file, data) => put('penguin/' + file, data), 'preview')
await desktopSdk(root, put)
resources(web)
resources('assets/logo/penguinharness-icon-256.png')
for (const file of [
  'account.mjs', 'admission.mjs', 'agent.mjs', 'catalog.mjs', 'check.mjs', 'continuity.mjs', 'controls.cjs',
  'desktop.cjs', 'host.mjs', 'instance.mjs', 'offline.mjs', 'open.ps1', 'panel.css',
  'panel.html', 'penguin.mjs', 'process.mjs', 'profile.mjs', 'review.mjs', 'roles.mjs',
  'start.mjs', 'switchboard.mjs',
]) put('preview/' + file, readFileSync(new URL('../preview/' + file, import.meta.url)))
for (const file of ['doctor.mjs', 'model-config.mjs', 'desktop-integrity.mjs'])
  put('scripts/' + file, readFileSync(new URL(file, import.meta.url)))
put('LICENSE', readFileSync(new URL('../LICENSE', import.meta.url)))
put('connector.json', readFileSync(join(root, 'connector.json')))
for (const file of [manifest, ...entries]) put('plugin/' + file, readFileSync(join(plugin, file)))
assert.deepEqual(inspect(join(tmp, 'plugin'), join(tmp, 'penguin/packages/server/src/ifaces.json')), info)
assert.deepEqual(verify(root, { bench: true }), installation)
const receipt = {
  schema: 1, mode: 'preview', plugin: info.version, sources: installation.versions,
  fingerprint: installation.fingerprint, files: inventory(tmp),
}
put('desktop.json', JSON.stringify(receipt, null, 2) + '\n')
verifyDesktop(tmp)
fresh()
renameSync(tmp, dest)
console.log(JSON.stringify({ plugin: info.version, mode: receipt.mode, files: Object.keys(receipt.files).length }))
