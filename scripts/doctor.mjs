// Copy this file into the installable directory. It needs only Node builtins.
// These local hashes detect corruption. They never authenticate a third party.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

export const entries = [
  'package.json',
  'ifaces.json',
  'doctor.mjs',
  'LICENSE',
  'NOTICES.txt',
  'dist/index.js',
  'dist/worker.mjs',
  'local-world/runtime.mjs',
  'local-world/cli.mjs',
  'local-world/agent.mjs',
  'local-world/silk.wasm',
]
export const manifest = 'connector.json'
export const digest = (data) => createHash('sha256').update(data).digest('hex')

function check(ok, message) {
  if (!ok) throw Error(message)
}

export function inventory(root) {
  let total = 0
  const paths = []
  const walk = (path) => {
    const file = join(root, path)
    const stat = lstatSync(file)
    if (stat.isDirectory()) {
      check(['', 'dist', 'local-world'].includes(path), 'unexpected_directory')
      for (const name of readdirSync(file)) walk(path ? path + '/' + name : name)
    } else {
      check(
        stat.isFile() && (entries.includes(path) || path === manifest),
        'unexpected_entry',
      )
      total += stat.size
      check(
        stat.size <= 5 * 1024 * 1024 && total <= 50 * 1024 * 1024,
        'package_limit',
      )
      paths.push(path)
    }
  }
  walk('')
  check(
    entries.every((path) => paths.includes(path)),
    'missing_entry',
  )
  return Object.fromEntries(
    entries.map((path) => [path, digest(readFileSync(join(root, path)))]),
  )
}

export function hostCheck(file) {
  const { ifaces, modules } = JSON.parse(readFileSync(file))
  for (const name of ['QQTransport', 'FeishuSdk']) {
    const type = '@prismshadow/penguin-library-messaging#' + name + 'Handle'
    check(
      Object.values(modules?.[name + 'Provider']?.provides ?? {}).includes(
        type,
      ) && ifaces?.[type]?.slots?.receivers,
      'incompatible_platform_slots',
    )
  }
}

export function inspect(root, serverTable) {
  check(Number(process.versions.node.split('.')[0]) >= 24, 'requires_node_24')
  const files = inventory(root)
  const stamp = JSON.parse(readFileSync(join(root, manifest)))
  check(
    stamp.schema === 1 &&
      stamp.protocol === 1 &&
      isDeepStrictEqual(stamp.files, files),
    'bundle_changed',
  )
  const info = JSON.parse(readFileSync(join(root, 'package.json')))
  check(
    info.name === '@penguinharness/world-receiver' &&
      info.version === stamp.version &&
      info.main === './dist/index.js',
    'incompatible_package',
  )
  if (serverTable !== undefined) hostCheck(serverTable)
  return {
    name: info.name,
    version: info.version,
    files: entries.length + 1,
    digest: digest(readFileSync(join(root, manifest))),
    serverSlots: serverTable === undefined ? 'unchecked' : 'matched',
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    check(
      args.length === 0 || (args.length === 2 && args[0] === '--server-ifaces'),
      'invalid_arguments',
    )
    console.log(
      JSON.stringify(
        inspect(fileURLToPath(new URL('.', import.meta.url)), args[1]),
      ),
    )
  } catch (e) {
    const error = /^[a-z0-9_]{1,50}$/.test(e?.message ?? '')
      ? e.message
      : 'unreadable_bundle_or_server'
    console.error(JSON.stringify({ error }))
    process.exitCode = 1
  }
}
