import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, lstatSync } from 'node:fs'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('..', import.meta.url))
const git = (...args) =>
  execFileSync('git', args, { cwd: root, windowsHide: true })
const valid =
  /^plugins\/world-(?:trigger|receiver)\/(?:src|test)\/[a-z0-9-]+(?:\.test)?\.(?:ts|mjs)$/
export function sourceBlob(bytes) {
  // Git identities in the two pinned Penguin trees are SHA-1. Normalize
  // checkout line endings, not any other content.
  const source = Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'))
  return createHash('sha1')
    .update('blob ' + source.length + '\x00')
    .update(source)
    .digest('hex')
}

export function compose(dest, entries, predecessors) {
  const paths = new Set()
  for (const [path] of entries) {
    assert.ok(valid.test(path) && !paths.has(path), 'unexpected module path')
    paths.add(path)
    let file = dest
    for (const part of path.split('/')) {
      file = join(file, part)
      if (existsSync(file))
        assert.ok(!lstatSync(file).isSymbolicLink(), 'unexpected module link')
    }
    const before = existsSync(file) ? sourceBlob(readFileSync(file)) : undefined
    assert.equal(before, predecessors[path], 'changed predecessor: ' + path)
  }
  for (const path of Object.keys(predecessors))
    assert.ok(paths.has(path), 'removed module: ' + path)
  for (const [path, bytes] of entries) writeFileSync(join(dest, path), bytes)
}

export function installModules(dest) {
  // Always read from one committed tree. Ignore local files, build outputs and
  // partially edited modules, including when a developer switches branches.
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim()
  const records = git('ls-tree', '-rz', commit, '--', 'plugins')
    .toString()
    .split('\0')
    .filter(Boolean)
  const entries = records.map((record) => {
    const [meta, path] = record.split('\t')
    assert.match(meta, /^100644 blob [0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    return [path, git('cat-file', 'blob', meta.split(' ')[2])]
  })
  compose(dest, entries, JSON.parse(git('show', commit + ':modules.lock.json')))
  return {
    commit,
    tree: git('rev-parse', commit + ':plugins')
      .toString()
      .trim(),
    modules: entries.length,
  }
}
