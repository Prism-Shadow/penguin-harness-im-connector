// Run the bundled checks using only Node and the supplied archive. No Git,
// project credentials, npm resolution or calls to an external QQ service.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const lab = fileURLToPath(new URL('.', import.meta.url))
const [path, ...extra] = process.argv.slice(2)
const root = resolve(path ?? join(lab, '..'))
const pkg = join(root, 'plugin')
const file = join(root, 'connector.tgz')
const read = (name) => JSON.parse(readFileSync(name))
const hash = (name) =>
  createHash('sha256').update(readFileSync(name)).digest('hex')
function run(script, ...args) {
  const output = execFileSync(
    process.execPath,
    [join(lab, 'scripts', script), ...args],
    {
      cwd: lab,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: tmpdir(),
        TMP: tmpdir(),
        PATH: process.env.PATH,
      },
    },
  )
  return JSON.parse(output)
}
let stage = 'integrity'
try {
  assert.ok(!extra.length && Number(process.versions.node.split('.')[0]) >= 24)
  const stamp = read(join(lab, 'lab.json'))
  assert.ok(stamp.schema === 1 && stamp.scope === 'isolated')
  for (const [relative, sha] of Object.entries(stamp.files)) {
    assert.ok(
      relative.split('/').every((p) => /^[a-z0-9_][a-z0-9._-]*$/i.test(p)),
    )
    const part = join(lab, relative)
    assert.ok(lstatSync(part).isFile() && hash(part) === sha)
  }
  const sha = readFileSync(join(root, 'SHA256SUMS.txt'), 'utf8').match(
    /^([a-f0-9]{64})  connector\.tgz\r?$/m,
  )?.[1]
  assert.ok(
    sha &&
      lstatSync(file).isFile() &&
      lstatSync(file).size <= 14 * 1024 * 1024 &&
      hash(file) === sha,
  )
  const meta = read(join(pkg, 'connector.json'))
  assert.equal(stamp.fingerprint, meta.fingerprint)
  assert.deepEqual(stamp.connector, meta.build)
  stage = 'media'
  const media = run('package-media.mjs', pkg)
  assert.equal(media.version, meta.version)
  stage = 'lifecycle'
  const lifecycle = run('lifecycle.mjs', lab, pkg, '--archive', file, sha)
  assert.equal(lifecycle.archive, sha)
  assert.equal(lifecycle.workerVersion, meta.version)
  console.log(
    JSON.stringify({ status: 'passed', liveVerified: false, lifecycle, media }),
  )
} catch (e) {
  let reason
  if (stage === 'lifecycle') {
    try {
      const name = JSON.parse(e.stderr).failed
      if (/^[a-z0-9-]{1,40}$/.test(name)) reason = name
    } catch {}
  }
  console.error(
    JSON.stringify({ status: 'failed', liveVerified: false, stage, reason }),
  )
  process.exitCode = 1
}
