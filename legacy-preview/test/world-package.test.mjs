import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installWorld, runtimeImport } from '../scripts/world-package.mjs'

for (const name of ['renamed-example', '@example/renamed']) {
  test(
    'offline tarball preserves ' + name + ' under the world key',
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'connector-pack-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const dir = join(root, 'world')
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(root, 'receiver'))
      const pkg = { name, version: '1.2.3', bin: { world: 'src/cli.mjs' } }
      const manifest = {
        ...pkg,
        private: true,
        exports: { './runtime': './src/api.mjs' },
      }
      const lock = {
        name,
        version: pkg.version,
        lockfileVersion: 3,
        requires: true,
        packages: { '': pkg },
      }
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock))
      writeFileSync(join(dir, 'src/api.mjs'), 'export const marker = 42')
      writeFileSync(
        join(dir, 'src/cli.mjs'),
        '#!/usr/bin/env node\nconsole.log("fixture")\n',
      )
      const integrity = installWorld(root, ['--offline'])
      const runtime = join(root, 'receiver/runtime')
      const read = (file) => JSON.parse(readFileSync(join(runtime, file)))
      const entry = read('package-lock.json').packages['node_modules/world']
      assert.equal(entry.name, name)
      assert.equal(entry.integrity, integrity)
      assert.equal(entry.resolved, read('package.json').dependencies.world)
      assert.equal(read('node_modules/world/package.json').name, name)
      assert.equal((await runtimeImport(root, 'world/runtime')).marker, 42)
      const cli =
        process.platform === 'win32'
          ? execFileSync('cmd.exe', ['/d', '/c', '.\\world.cmd'], {
              cwd: join(runtime, 'node_modules/.bin'),
              windowsHide: true,
            })
          : execFileSync(join(runtime, 'node_modules/.bin/world'))
      assert.equal(cli.toString().trim(), 'fixture')
    },
  )
}
