// Exercise the portable CLI and its adjacent WASM without a checkout, account
// or platform connection. Only the package's in-process mock receives bytes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { inspect } from './doctor.mjs'

const [path, ...rest] = process.argv.slice(2)
assert.ok(path && !rest.length, 'package-media <plugin-directory>')
const root = resolve(path)
const info = inspect(root)
const load = (name) => join(root, 'local-world', name + '.mjs')
const { qqReceiver, qqPeer } = await import(pathToFileURL(load('runtime')))
const token = randomBytes(32).toString('hex')
const appId = '111'
const mock = qqReceiver(token, {
  appId,
  alias: 'lab',
  channels: [
    {
      name: 'sample',
      kind: 'group',
      peer: qqPeer(appId, 'group', 'fixture'),
      targetOpenid: 'fixture',
      send: true,
      sendMedia: true,
    },
  ],
})
const scope = 'lab/sample'
const id = mock.runtime.run('ls', { on: scope }).key
const deliveries = []
mock.state('ready')
mock.access({
  async permissions() {
    return { allow: true }
  },
  async sendProactive() {
    assert.fail('unexpected text')
  },
  async prepareMedia(kind, target, media) {
    assert.equal(kind, 'group')
    assert.equal(target, 'fixture')
    return async (allowed) => {
      assert.ok(allowed())
      deliveries.push(media)
    }
  },
})
// 400 ms of mono 16-bit PCM. No microphone or external codec is needed.
const wav = Buffer.alloc(44 + 6400)
wav.write('RIFF')
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)
for (let i = 0; i < 3200; i++)
  wav.writeInt16LE(Math.round(4000 * Math.sin((i * Math.PI) / 10)), 44 + 2 * i)
const dir = await mkdtemp(join(tmpdir(), 'im-media-'))
const source = join(dir, '样本.wav')
const image = join(dir, 'pixel.png')
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
try {
  await writeFile(source, wav, { flag: 'wx' })
  await writeFile(image, png, { flag: 'wx' })
  mock.server.listen(0, '127.0.0.1')
  await once(mock.server, 'listening')
  const send = async (kind, file) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        load('cli'),
        'call',
        'send',
        scope,
        '--scope-id',
        id,
        '--request-id',
        kind,
        '--live',
        '--json',
        '--' + kind,
        file,
      ],
      {
        cwd: dir,
        windowsHide: true,
        timeout: 20000,
        env: {
          SystemRoot: process.env.SystemRoot,
          WORLD_TOKEN: token,
          WORLD_PORT: String(mock.server.address().port),
        },
      },
    )
    assert.equal(JSON.parse(stdout).scopeId, id)
  }
  await send('image', image)
  await send('file', source)
  await send('voice', source)
  await assert.rejects(send('voice', source), /duplicate_output/)
  assert.equal(deliveries.length, 3)
  assert.deepEqual(deliveries[0], {
    kind: 'image',
    name: 'pixel.png',
    data: png,
  })
  assert.deepEqual(deliveries[1], { kind: 'file', name: '样本.wav', data: wav })
  const voice = deliveries[2]
  assert.equal(voice.kind, 'voice')
  assert.equal(voice.name, '样本.silk')
  const offset = voice.data[0] === 2 ? 1 : 0
  assert.equal(voice.data.toString('ascii', offset, offset + 9), '#!SILK_V3')
  assert.deepEqual(inspect(root), info)
  console.log(
    JSON.stringify({
      mode: 'loopback',
      version: info.version,
      image: 'intact',
      file: 'intact',
      voice: 'silk',
      duplicate: 'blocked',
      liveVerified: false,
    }),
  )
} finally {
  mock.server.close()
  mock.server.closeAllConnections()
  for (const file of [source, image])
    await unlink(file).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
  await rmdir(dir)
}
