import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { installModules } from './modules.mjs'
import { reconcile } from './locks.mjs'

const [out, world, trigger, receiver, ...extra] = process.argv.slice(2)
if (!out || !world || !trigger || !receiver || extra.length)
  throw Error('prepare <new-directory> <world> <trigger> <receiver>')
const versions = JSON.parse(
  readFileSync(new URL('../sources.lock.json', import.meta.url)),
)
const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
const checked = (cwd, sha) => {
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    git(cwd, 'rev-parse', '--verify', sha + '^{commit}')
      .toString()
      .trim() !== sha
  )
    throw Error('invalid source revision')
  return sha
}
const lock = (repo, sha) => git(repo, 'show', sha + ':pnpm-lock.yaml').toString()
const files = new Set()
function patch(repo, spec) {
  const base = checked(repo, spec.base),
    head = checked(repo, spec.head)
  const args = [base, head, '--', '.', ':(exclude)pnpm-lock.yaml']
  for (const f of git(repo, 'diff', '--name-only', '-z', ...args)
    .toString()
    .split('\0')
    .filter(Boolean)) {
    if (files.has(f)) throw Error('overlap: ' + f)
    files.add(f)
  }
  return git(repo, 'diff', '--no-ext-diff', '--no-textconv', '--binary', ...args)
}
const base = checked(receiver, versions.penguin)
const build = checked(world, versions.world)
const changes = [
  patch(trigger, versions.trigger),
  patch(receiver, versions.receiver),
]
const joint = reconcile(
  lock(receiver, base),
  lock(trigger, versions.trigger.head),
  lock(receiver, versions.receiver.head),
)
const root = resolve(out)
mkdirSync(root)
function exportSource(repo, sha, name) {
  const target = join(root, name)
  mkdirSync(target)
  const archive = join(root, name + '.tar')
  git(repo, 'archive', '--format=tar', '--output=' + archive, sha)
  execFileSync('tar', ['-xf', archive], { cwd: target, windowsHide: true })
  unlinkSync(archive)
  return target
}
const dest = exportSource(receiver, base, 'penguin')
for (const input of changes)
  execFileSync('git', ['apply', '--no-index', '--whitespace=error', '-'], {
    cwd: dest,
    input,
    windowsHide: true,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: root },
  })
writeFileSync(join(dest, 'pnpm-lock.yaml'), joint)
const connector = installModules(dest)
writeFileSync(
  join(root, 'connector.json'),
  JSON.stringify(connector, null, 2) + '\n',
  { flag: 'wx' },
)
exportSource(world, build, 'world')
writeFileSync(
  join(root, 'versions.json'),
  JSON.stringify(versions, null, 2) + '\n',
  { flag: 'wx' },
)
console.log(
  JSON.stringify({ versions, connector, changedOutsideLock: files.size }),
)
