// Create a local plugin archive. No dependencies are resolved or published.
import assert from 'node:assert/strict'
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { run } from './world-package.mjs'
import { inspect, entries, manifest, digest } from './doctor.mjs'

export function archive(root, dest) {
  const info = inspect(root)
  assert.ok(
    basename(dest).endsWith('.tgz') &&
      !lstatSync(dest, { throwIfNoEntry: false }),
    'choose a new .tgz file',
  )
  const base = realpathSync(tmpdir())
  const stage = mkdtempSync(join(base, 'local-im-bundle-'))
  try {
    const src = join(stage, 'package')
    for (const file of [...entries, manifest]) {
      mkdirSync(dirname(join(src, file)), { recursive: true })
      copyFileSync(join(root, file), join(src, file), constants.COPYFILE_EXCL)
    }
    assert.deepEqual(inspect(src), info)
    run(
      src,
      'npm',
      'pack',
      '--silent',
      '--ignore-scripts',
      '--offline',
      '--pack-destination',
      '..',
    )
    const items = readdirSync(stage).filter((f) => f.endsWith('.tgz'))
    assert.equal(items.length, 1, 'missing archive')
    const file = join(stage, items[0])
    const size = lstatSync(file).size
    assert.ok(size > 0 && size <= 14 * 1024 * 1024, 'archive_limit')
    assert.deepEqual(inspect(src), info)
    copyFileSync(file, dest, constants.COPYFILE_EXCL)
    const sha256 = digest(readFileSync(file))
    assert.equal(digest(readFileSync(dest)), sha256)
    return { version: info.version, size, sha256 }
  } finally {
    assert.ok(dirname(stage) === base && realpathSync(stage) === stage)
    rmSync(stage, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 200,
    })
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [source, file, ...rest] = process.argv.slice(2)
  assert.ok(
    source && file && !rest.length,
    'archive <plugin-directory> <new.tgz>',
  )
  console.log(JSON.stringify(archive(resolve(source), resolve(file))))
}
