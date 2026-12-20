import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  mkdtempSync,
  readFileSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import {
  entries,
  manifest,
  digest,
  inventory,
  inspect,
  running,
} from '../scripts/doctor.mjs'

function build(t) {
  const dir = mkdtempSync(join(tmpdir(), 'im-install-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'package')
  const put = (name, data = 'sample') => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  for (const name of entries) put(name)
  const version = '0.1.0-local'
  put(
    'package.json',
    JSON.stringify({
      name: '@penguinharness/world-receiver',
      version,
      main: './dist/index.js',
    }),
  )
  const stamp = { schema: 1, protocol: 1, version, files: inventory(root) }
  put(manifest, JSON.stringify(stamp))
  return { dir, root, stamp, put }
}
test('portable preflight requires the sealed payload and both host slots', (t) => {
  const { dir, root } = build(t)
  const table = join(dir, 'ifaces.json')
  const host = { modules: {}, ifaces: {} }
  assert.equal(inspect(root).serverSlots, 'unchecked')
  for (const name of ['QQTransport', 'FeishuSdk']) {
    const ref = '@prismshadow/penguin-library-messaging#' + name + 'Handle'
    host.modules[name + 'Provider'] = { provides: { service: ref } }
    host.ifaces[ref] = { slots: { receivers: {} } }
    writeFileSync(table, JSON.stringify(host))
    if (name === 'QQTransport')
      assert.throws(() => inspect(root, table), /incompatible_platform_slots/)
  }
  assert.equal(inspect(root, table).serverSlots, 'matched')
})
test('reject oversized files, missing or replaced workers, unknown files and invalid protocol', (t) => {
  const { root, stamp, put } = build(t)
  put(manifest, JSON.stringify({ ...stamp, protocol: 2 }))
  assert.throws(() => inspect(root), /bundle_changed/)
  put(manifest, JSON.stringify(stamp))
  const f = 'dist/worker.mjs'
  rmSync(join(root, f))
  assert.throws(() => inspect(root), /missing_entry/)
  put(f, 'outside')
  assert.throws(() => inspect(root), /bundle_changed/)
  put(f, Buffer.alloc(5242881))
  assert.throws(() => inspect(root), /package_limit/)
  put(f)
  put('.npmrc')
  assert.throws(() => inspect(root), /unexpected_entry/)
})

test('running probes isolate credentials and reject stale or unversioned workers', () => {
  const env = {
    WORLD_PORT: '18120',
    WORLD_HOOK_PORT: '18121',
    WORLD_TOKEN: 'r'.repeat(32),
    WORLD_HOOK_TOKEN: 'w'.repeat(32),
    PENGUIN_API_TOKEN: 'sensitive',
    NODE_OPTIONS: 'blocked',
  }
  const stubs = (version) => (binary, args, opts) => {
    assert.equal(binary, process.execPath)
    assert.equal(opts.env.NODE_OPTIONS, undefined)
    assert.equal(opts.env.PENGUIN_API_TOKEN, undefined)
    assert.equal(opts.windowsHide, true)
    assert.equal(JSON.stringify(args).includes(env.WORLD_TOKEN), false)
    assert.equal(JSON.stringify(args).includes(env.WORLD_HOOK_TOKEN), false)
    if (args.includes('protocol')) {
      assert.equal(opts.env.WORLD_TOKEN, env.WORLD_TOKEN)
      assert.equal(opts.env.WORLD_HOOK_TOKEN, undefined)
      return '{"major":1}'
    }
    assert.deepEqual(args.slice(1), ['binding', 'health', '--json'])
    assert.equal(opts.env.WORLD_HOOK_TOKEN, env.WORLD_HOOK_TOKEN)
    assert.equal(opts.env.WORLD_TOKEN, undefined)
    return JSON.stringify({
      exclusiveScope: 'worker',
      workerVersion: version,
      private: 'secret',
    })
  }
  const check = (version, opts = env) =>
    running('.', 'active', opts, stubs(version))
  assert.deepEqual(check('active'), { workerVersion: 'active', protocol: 1 })
  assert.throws(() => check('old'), /worker_restart_required/)
  assert.throws(() => check(''), /worker_version_unknown/)
  assert.throws(() => check(), /worker_version_unknown/)
  assert.throws(
    () => check('active', { ...env, WORLD_AGENT_TOKEN: 'x' }),
    /operator_only/,
  )
  assert.throws(
    () => check('active', { ...env, WORLD_HOOK_PORT: '18120' }),
    /invalid_ports/,
  )
  assert.throws(
    () => check('active', { ...env, WORLD_TOKEN: env.WORLD_HOOK_TOKEN }),
    /operator_tokens_required/,
  )
  assert.throws(
    () =>
      running('.', 'active', env, () => {
        throw Error('secret')
      }),
    /runtime_probe_failed/,
  )
  assert.throws(
    () => running('.', 'active', env, () => '{"major":2}'),
    /incompatible_protocol/,
  )
  assert.throws(
    () =>
      running('.', 'active', env, (_, args) =>
        args.includes('protocol') ? '{"major":1}' : 'malformed',
      ),
    /worker_probe_failed/,
  )
})

test('offline archive prints a single JSON result and never replaces a previous file', (t) => {
  const { dir, root } = build(t)
  const output = join(dir, '本机 1.tgz')
  const archive = () =>
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../scripts/archive.mjs', import.meta.url)),
        root,
        output,
      ],
      { encoding: 'utf8', windowsHide: true, stdio: 'pipe', timeout: 30000 },
    )
  const result = JSON.parse(archive())
  const bytes = readFileSync(output)
  assert.deepEqual(result, {
    version: '0.1.0-local',
    size: bytes.length,
    sha256: digest(bytes),
  })
  assert.throws(archive, /choose a new/)
  assert.deepEqual(readFileSync(output), bytes)
})
