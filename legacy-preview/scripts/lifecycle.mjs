// Exercise the shipping Penguin plugin commands against a disposable server.
// Only a generated local home and a synthetic receiver without a gateway may participate.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  mkdir,
  lstat,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  realpath,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { archive } from './archive.mjs'
import { digest, inspect, running } from './doctor.mjs'

const [hostDir, source, option, ...extra] = process.argv.slice(2)
const supplied = option === '--archive'
const alternate = supplied ? undefined : option
assert.ok(
  hostDir &&
    source &&
    (supplied
      ? extra.length === 2 && /^[a-f0-9]{64}$/.test(extra[1])
      : !extra.length),
  'lifecycle <penguin-workspace> <plugin-directory> [other-version | --archive <file> <sha256>]',
)
const host = resolve(hostDir),
  bundle = resolve(source)
const info = inspect(bundle, join(host, 'packages/server/src/ifaces.json'))
const other =
  alternate &&
  inspect(resolve(alternate), join(host, 'packages/server/src/ifaces.json'))
if (other) assert.ok(other.name === info.name && other.version !== info.version)
const server = join(host, 'packages/server/dist/index.js')
const cli = join(host, 'packages/cli/dist/penguin.js')
let provided
if (supplied) {
  const stat = await lstat(extra[0])
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 14 * 1024 * 1024)
  provided = await readFile(extra[0])
  assert.equal(digest(provided), extra[1], 'wrong archive')
}
const ports = new Set()
while (ports.size < 3) {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  ports.add(String(probe.address().port))
  await new Promise((done) => probe.close(done))
}
const [PORT, WORLD_PORT, WORLD_HOOK_PORT] = ports
const base = await realpath(tmpdir())
const work = await mkdtemp(join(base, 'connector-host-'))
const home = join(work, 'home'),
  workspace = join(work, 'workspace')
const projectId = 'default_project',
  project = join(home, 'projects', projectId)
const random = () => randomBytes(32).toString('hex')
const bare = {
  PENGUIN_CONNECTOR_LAB: 'isolated',
  HOME: home,
  USERPROFILE: home,
  PENGUIN_HOME: home,
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: work,
  TMP: work,
  npm_config_offline: 'true',
  npm_config_cache: join(work, 'cache'),
  npm_config_audit: 'false',
  npm_config_fund: 'false',
}
const auth = { WORLD_HOOK_PORT, WORLD_HOOK_TOKEN: random() }
const runtime = { WORLD_PORT, WORLD_TOKEN: random() }
const config = {
  projectId,
  agentId: 'world_test',
  workspace,
  db: join(home, 'hooks.db'),
}
const env = {
  ...bare,
  ...runtime,
  ...auth,
  HOST: '127.0.0.1',
  PORT,
  PENGUIN_WEB_DB: join(home, 'web.db'),
  PENGUIN_SEED_ADMIN_PASSWORD: random(),
  PENGUIN_WORLD_QQ: JSON.stringify({
    appId: '411111',
    alias: 'qq1',
    channels: [
      {
        name: 'sample',
        kind: 'group',
        peer: '8'.repeat(64),
        receive: 'mention',
        reply: { subscription: 'manual', consumer: 'penguin' },
      },
    ],
  }),
  PENGUIN_WORLD_HOOK: JSON.stringify(config),
}
const url = (p) => (p === PORT ? 'http://localhost:' : 'http://127.0.0.1:') + p
let child, closed, saved
const api = async (path, body) => {
  const key = (await readFile(join(home, 'api-token'), 'utf8')).trim()
  const response = await fetch(url(PORT) + '/api/' + path, {
    headers: {
      authorization: 'Bearer ' + key,
      'content-type': 'application/json',
    },
    redirect: 'error',
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw Error('server_' + response.status)
  return response.json()
}

let stage = 'start'
const exec = promisify(execFile)
async function run(args, credentials) {
  const { stdout } = await exec(process.execPath, args, {
    env: { ...bare, ...credentials },
    cwd: work,
    windowsHide: true,
    timeout: 75000,
  })
  return JSON.parse(stdout)
}
const plugin = (...args) =>
  run([
    cli,
    'plugin',
    ...args,
    '--project-id',
    projectId,
    '--server',
    url(PORT),
    '--json',
  ])
const ask = (args, credentials) => run([world, ...args, '--json'], credentials)
async function status(p) {
  try {
    return (
      await fetch(url(p) + '/v1/hook', {
        signal: AbortSignal.timeout(750),
        redirect: 'error',
        headers: { connection: 'close' },
      })
    ).status
  } catch {
    return 0
  }
}
async function wait(test, ms = 50000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (child && child.exitCode !== null) throw Error('host_exit')
    if (await test()) return
    await delay(200)
  }
  throw Error('lifecycle_timeout')
}
async function start(environment = env) {
  child = spawn(process.execPath, [server], {
    env: environment,
    cwd: work,
    stdio: 'ignore',
    windowsHide: true,
  })
  closed = once(child, 'close')
  await wait(
    async () =>
      !!(await api('projects/' + projectId + '/agents').catch(() => null)),
  )
}
async function free(port) {
  const probe = createServer()
  try {
    probe.listen({ port: +port, host: '127.0.0.1', exclusive: true })
    await once(probe, 'listening')
    return true
  } catch (e) {
    if (e.code === 'EADDRINUSE') return false
    throw e
  } finally {
    if (probe.listening) await new Promise((done) => probe.close(done))
  }
}
async function quiet() {
  await wait(
    async () => (await free(WORLD_PORT)) && (await free(WORLD_HOOK_PORT)),
    16000,
  )
}
async function stop() {
  if (child) {
    child.kill()
    await closed
    child = undefined
  }
  await quiet()
}
async function ready() {
  await wait(
    async () =>
      (await status(WORLD_HOOK_PORT)) === 403 && (await status(WORLD_PORT)) > 0,
  )
  const rows = await ask(['binding', 'ls'], auth)
  assert.equal(rows.length, saved ? 1 : 0)
  if (saved)
    assert.ok(
      rows[0].session === saved &&
        rows[0].name === 'probe' &&
        rows[0].version === 1 &&
        rows[0].observe,
    )
  assert.equal((await ask(['protocol'], runtime)).major, 1)
  assert.ok((await ask(['ls'], runtime)).length)
}
const installed = join(home, 'plugins', 'node_modules', info.name)
const world = join(installed, 'local-world/cli.mjs')
const probe = (expected) =>
  running(installed, expected.version, { ...bare, ...auth, ...runtime })
const switches = []
async function matchVersion(expected, previous) {
  await active(true, expected)
  await ready()
  const health = await ask(['binding', 'health'], auth)
  if (health.workerVersion !== expected.version) {
    // A hot reload can preserve an existing process. Only this harness may
    // restart its own disposable server. Never stop an operator's installation.
    assert.ok(previous && health.workerVersion === previous.version)
    assert.throws(() => probe(expected), /worker_restart_required/)
    await stop()
    await start()
    await active(true, expected)
    await ready()
    switches.push('restart')
  } else if (previous) switches.push('hot')
  const check = probe(expected)
  assert.equal(check.workerVersion, expected.version)
  // The previous package may predate --running. Test the installed command
  // as well whenever this release of the doctor is present.
  const localDoctor = await readFile(new URL('./doctor.mjs', import.meta.url))
  if (localDoctor.equals(await readFile(join(installed, 'doctor.mjs')))) {
    const found = await run([join(installed, 'doctor.mjs'), '--running'], {
      ...auth,
      ...runtime,
    })
    assert.deepEqual(found.running, check)
    assert.equal(found.digest, expected.digest)
  }
}
// One artificial process exit, confined to a disposable server and the Worker
// it started. No PID lookup, shell or process-wide kill command is involved.
async function crashAndRecover() {
  const probe = join(work, 'one-fault.mjs')
  const worker = join(installed, 'dist/worker.mjs')
  const script = `
    import { existsSync, writeFileSync, unlinkSync } from 'node:fs'
    import { join } from 'node:path'
    import { pathToFileURL } from 'node:url'
    const dir = process.env.PENGUIN_HOME
    if (!process.connected || dir !== ${JSON.stringify(home)}) throw Error('wrong_fixture')
    const started = join(dir,'test-first')
    const follow = join(dir,'test-second')
    writeFileSync(existsSync(started) ? follow : started,'',{flag:'wx'})
    const fault = join(dir,'test-exit')
    setInterval(()=>{
      if(existsSync(fault)){
        unlinkSync(fault)
        process.exit(70)
      }
    },50).unref()
    await import(pathToFileURL(${JSON.stringify(worker)}))
  `
  await writeFile(probe, script, { flag: 'wx' })
  await start({ ...env, PENGUIN_WORLD_CLI: probe })
  await ready()
  await writeFile(join(home, 'test-exit'), '', { flag: 'wx' })
  await wait(
    async () =>
      readFile(join(home, 'test-second')).then(
        () => true,
        () => false,
      ),
    20000,
  )
  await ready()
  await active(true)
  await stop()
}

async function active(wanted, expected = info) {
  const result = await plugin('list')
  const rows = result.modules.filter((x) => x.specifier === info.name)
  assert.equal(rows.length, wanted ? 1 : 0)
  if (wanted) {
    assert.ok(
      rows[0].active &&
        rows[0].here &&
        !rows[0].error &&
        !rows[0].linked &&
        rows[0].modules.includes('WorldReceiver'),
    )
    assert.equal(inspect(installed).digest, expected.digest)
  }
}
// Only the actual installation path is trusted. Load the installed MCP tool
// using the same minimal registration Penguin checks before a delegated Task.
function probeAgentTool(record) {
  const rpc = (method, id, params) =>
    JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n'
  const input =
    rpc('initialize', 1, {}) +
    rpc('tools/list', 2, {}) +
    rpc('tools/call', 3, {
      name: 'inspect_current',
      arguments: { event: '0'.repeat(64) },
    })
  const output = execFileSync(record.config.command, record.config.args, {
    input,
    env: { ...bare, ...record.config.env },
    cwd: work,
    windowsHide: true,
    timeout: 18000,
    encoding: 'utf8',
    stdio: 'pipe',
  })
  const packets = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    packets.map((p) => p.id),
    [1, 2, 3],
  )
  assert.equal(packets[0].result.serverInfo.name, 'world-current')
  const names = packets[1].result.tools.map((t) => t.name).sort()
  assert.deepEqual(
    names,
    [
      'rotate_current',
      'inspect_current',
      'reply_current',
      'list_bindings',
      'propose_bindings',
      'create_report',
      'send_artifact',
    ].sort(),
  )
  assert.equal(packets[2].result.isError, true)
  return { tools: names.length, unboundEvent: 'denied' }
}

try {
  await mkdir(project, { recursive: true })
  await mkdir(workspace)
  const agent = join(project, 'agents', config.agentId, 'agent_state')
  await mkdir(agent, { recursive: true })
  // The host can re-serialize the on-disk YAML as it provisions project
  // defaults. Build both fixtures from immutable inputs instead of parsing
  // a previous Agent's workspace as JSON.
  const agentConfig = {
    name: 'Local probe',
    description: 'Temporary lifecycle test',
    version: 1,
    kernel_version: '2026-12-10',
    system_prompt: 'Local probe',
    tools: { builtin: [], mcpServers: [] },
  }
  await writeFile(
    join(agent, 'system_config.yaml'),
    JSON.stringify(agentConfig),
    { flag: 'wx' },
  )
  await writeFile(
    join(project, '.project_config.toml'),
    '[default_model]\nprovider="probe"\nmodel_id="offline"\n[providers.probe]\nclient_type="openai-chat"\nbase_url="http://127.0.0.1:1/v1"\napi_key="unavailable"\n[[models]]\nmodel_id="offline"\nprovider="probe"\ncontext_window=8192\n[plugins]\n',
  )
  await start()
  await quiet()
  stage = 'empty'
  await active(false)
  stage = 'install'
  const result = await plugin('install', bundle)
  assert.ok(result.installed)
  stage = 'loaded'
  await matchVersion(info)
  stage = 'session'
  const create = (approvalMode, id = config.agentId) =>
    api('projects/' + projectId + '/agents/' + id + '/sessions', {
      workspace,
      client: 'cli',
      source: 'cli',
      approvalMode,
    })
  const bad = await create('always-ask')
  const set = (id) =>
    ask(
      [
        'binding',
        'set',
        'probe',
        '--scope',
        'qq1/sample',
        '--session',
        id,
        '--on',
        'mention',
        '--observe',
      ],
      auth,
    )
  await assert.rejects(set(bad.session.sessionId), (e) =>
    /unsafe_session/.test(e.stderr),
  )
  await ready()
  const { session } = await create('deny-all')
  assert.ok(session.sessionId)
  stage = 'bind'
  await set(session.sessionId)
  saved = session.sessionId
  await ready()
  stage = 'stop'
  await stop()
  // An installed plugin with no operator configuration owns no ports.
  stage = 'disabled'
  const blank = { ...env }
  delete blank.PENGUIN_WORLD_QQ
  delete blank.PENGUIN_WORLD_HOOK
  await start(blank)
  await active(true)
  await quiet()
  await stop()
  // A worker token conflict must release the platform listener as well.
  stage = 'conflict'
  await start({ ...env, WORLD_HOOK_TOKEN: env.WORLD_TOKEN })
  await active(true)
  await quiet()
  await stop()
  stage = 'worker-recovery'
  await crashAndRecover()
  stage = 'restart'
  await start()
  await ready()
  await active(true)
  const file = join(work, 'connector.tgz')
  if (provided) await writeFile(file, provided, { flag: 'wx' })
  const packed = provided ? { sha256: digest(provided) } : archive(bundle, file)
  let fallback
  if (other) {
    stage = 'upgrade'
    await plugin('install', resolve(alternate), '--overwrite')
    await matchVersion(other, info)
    stage = 'rollback'
    await plugin('install', bundle, '--overwrite')
    await matchVersion(info, other)

    // A planned unload has a delivery gap, but can release shared leases
    // without rebooting the server. Use only this disposable one-project home.
    const second = join(work, 'candidate.tgz')
    fallback = archive(resolve(alternate), second)
    for (const [name, source, expected] of [
      ['cold-upgrade', second, other],
      ['cold-rollback', file, info],
    ]) {
      stage = name
      const original = child
      await plugin('remove', info.name)
      await quiet()
      await active(false)
      await plugin('install', source)
      await matchVersion(expected)
      assert.ok(original === child && child.exitCode === null)
    }
  }
  stage = 'remove'
  await plugin('remove', info.name)
  await quiet()
  await active(false)
  stage = 'reinstall'
  await plugin('install', file)
  await matchVersion(info)
  stage = 'unbind'
  await ask(['binding', 'rm', 'probe', '--if-version', '1'], auth)
  saved = undefined
  await ready()
  stage = 'agent-registration'
  await stop()
  const toolEnv = {
    WORLD_AGENT_PROFILE: 'delegated',
    WORLD_AGENT_TOKEN: random(),
    WORLD_HOOK_PORT,
  }
  const record = {
    name: 'world',
    config: {
      command: process.execPath,
      args: [join(installed, 'local-world/agent.mjs')],
      env: toolEnv,
    },
  }
  const agentId = 'tool_test'
  const registered = join(project, 'agents', agentId, 'agent_state')
  await mkdir(registered, { recursive: true })
  await writeFile(
    join(registered, 'system_config.yaml'),
    JSON.stringify({
      ...agentConfig,
      name: 'Delegated test',
      tools: { builtin: [], mcpServers: [record] },
    }),
    { flag: 'wx', mode: 0o600 },
  )
  stage = 'agent-start'
  await start({
    ...env,
    ...toolEnv,
    PENGUIN_IM_DELEGATED: '1',
    PENGUIN_WORLD_HOOK: JSON.stringify({
      ...config,
      agentId,
      db: join(home, 'delegated.db'),
    }),
  })
  await matchVersion(info)
  stage = 'agent-session'
  const unsafe = await create('deny-all', agentId)
  await assert.rejects(set(unsafe.session.sessionId), (e) =>
    /unsafe_session/.test(e.stderr),
  )
  const delegate = await create('always-ask', agentId)
  await set(delegate.session.sessionId)
  saved = delegate.session.sessionId
  await ready()
  stage = 'agent-tool'
  const registeredMcp = probeAgentTool(record)
  await ready()
  await ask(['binding', 'rm', 'probe', '--if-version', '1'], auth)
  saved = undefined
  await ready()
  stage = 'remove2'
  await plugin('remove', info.name)
  await quiet()
  await active(false)
  await stop()
  console.log(
    JSON.stringify({
      mode: 'isolated',
      version: info.version,
      archive: packed.sha256,
      installs: other ? 4 : 2,
      removals: other ? 4 : 2,
      otherArchive: fallback?.sha256,
      unloadedSwitches: other ? 2 : 0,
      registeredMcp,
      restarts: 5 + switches.filter((x) => x === 'restart').length,
      workerVersion: info.version,
      otherVersion: other?.version,
      switches,
      workerRecovery: 'confirmed',
      disabled: 'quiet',
      conflict: 'quiet',
      unsafeSession: 'rejected',
      binding: 'retained',
      upgrade: !!other,
      rollback: !!other,
      sends: 0,
    }),
  )
} catch {
  console.error(JSON.stringify({ mode: 'isolated', failed: stage }))
  process.exitCode = 1
} finally {
  await stop()
  assert.ok(dirname(work) === base && (await realpath(work)) === work)
  await rm(work, {
    recursive: true,
    force: true,
    maxRetries: 6,
    retryDelay: 200,
  })
}
