// Both replay paths must load exactly the same verified test sources and
// portable entry points. Selecting the model stays with the caller.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { verify } from './installation.mjs'
import { inspect, manifest } from './doctor.mjs'

export function packageInput(input, source) {
  const root = resolve(input),
    bundle = resolve(source)
  const installation = verify(root, { bench: true })
  const pkg = inspect(
    bundle,
    join(root, 'penguin/packages/server/src/ifaces.json'),
  )
  const stamp = JSON.parse(readFileSync(join(bundle, manifest)))
  assert.equal(
    installation.fingerprint,
    stamp.fingerprint,
    'package from different installation',
  )
  assert.deepEqual(installation.connector, stamp.build)

  return {
    root,
    bundle,
    installation,
    pkg,
    verifyResult(evidence) {
      assert.equal(
        evidence.packageVersion,
        pkg.version,
        'harness did not exercise installed package',
      )
      assert.deepEqual(verify(root, { bench: true }), installation)
      assert.equal(inspect(bundle).digest, pkg.digest)
    },
  }
}
