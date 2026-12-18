import {
  mkdtempSync,
  rmSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import test from 'node:test'
import { compose, sourceBlob } from '../scripts/modules.mjs'
const file = 'plugins/world-trigger/src/delivery.ts'
const next = 'plugins/world-trigger/src/new.ts'
test('replacement pins the old blob, tolerating only CRLF, and guards the entire batch', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'module-test-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  mkdirSync(dirname(join(d, file)), { recursive: true })
  writeFileSync(join(d, file), 'old\r\n')
  const pins = { [file]: sourceBlob('old\n') }
  const changes = [
    [next, 'additional'],
    [file, 'active'],
  ]
  assert.throws(() => compose(d, changes, {}), /changed predecessor/)
  assert.throws(() => readFileSync(join(d, next)), /ENOENT/)
  assert.throws(() => compose(d, [[next, 'extra']], pins), /removed module/)
  assert.throws(
    () => compose(d, [['../invalid.ts', 'extra']], {}),
    /module path/,
  )
  compose(d, changes, pins)
  assert.equal(readFileSync(join(d, file), 'utf8'), 'active')
  assert.equal(readFileSync(join(d, next), 'utf8'), 'additional')
  assert.throws(() => compose(d, changes, pins), /changed predecessor/)
})
