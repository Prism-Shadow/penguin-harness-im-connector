import { createRequire, isBuiltin } from 'node:module'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// The server is supplied by the host. Only its client-side SDK belongs here.
export function outputOf(result) {
  const outputs = Object.values(result.metafile.outputs)
  assert.equal(outputs.length, 1)
  assert.equal(result.outputFiles.length, 1)
  assert.ok(
    outputs[0].imports.every((item) => isBuiltin(item.path)),
    'unbundled worker dependency',
  )
  return outputs[0]
}

export function notices(main, inputs) {
  const roots = new Set()
  for (const path of Object.keys(inputs)) {
    const tail = path.split('node_modules/').at(-1)
    if (path === tail) continue
    const name = tail
      .split('/')
      .slice(0, tail.startsWith('@') ? 2 : 1)
      .join('/')
    roots.add(join(main, path.slice(0, -tail.length), name))
  }
  const entries = new Set()
  for (const root of roots) {
    const { name, version, license } = JSON.parse(
      readFileSync(join(root, 'package.json')),
    )
    const files = readdirSync(root)
      .filter((n) => /^(?:licen[sc]e|notice|copying)(?:[.-].*)?$/i.test(n))
      .sort()
    entries.add(
      [
        name + '@' + version + ' (' + (license || 'see package') + ')',
        ...files.map((file) => readFileSync(join(root, file), 'utf8').trim()),
      ].join('\n'),
    )
  }
  return [...entries].sort().join('\n\n') + '\n'
}

export async function buildWorker(main, dest) {
  const { build } = createRequire(join(main, 'package.json'))('esbuild')
  const result = await build({
    absWorkingDir: main,
    stdin: {
      contents: readFileSync(
        new URL('worker-entry.mjs', import.meta.url),
        'utf8',
      ),
      resolveDir: join(main, 'packages/cli/src'),
    },
    target: 'node24',
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
    // ws ships a JS implementation. Do not probe the target for optional addons.
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    },
    banner: {
      js: "import {createRequire as cr} from 'node:module';const require=cr(import.meta.url);",
    },
  })
  const info = outputOf(result)
  const attribution = notices(main, info.inputs)
  mkdirSync(dest)
  writeFileSync(join(dest, 'worker.mjs'), result.outputFiles[0].contents, {
    flag: 'wx',
  })
  writeFileSync(join(dest, 'NOTICES.txt'), attribution, { flag: 'wx' })
}
