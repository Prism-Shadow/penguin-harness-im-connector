// Private child of model-replay. Only synthetic QQ fixtures reach the model
// gate. No local project path, platform credentials or user prompts are needed.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [optIn, world, ...extra] = process.argv.slice(2)
let requests = 0,
  step = 'start'
try {
  if (
    optIn !== '--allow-model' ||
    !world ||
    extra.length ||
    !process.env.WORLD_TEST_PORTABLE ||
    process.stdin.isTTY
  )
    throw Error()
  const { key, model, stream } = JSON.parse(readFileSync(0, 'utf8'))
  const { providerReplay } = await import(
    pathToFileURL(resolve('plugins/world-receiver/test/field-session.mjs'))
  )
  const result = await providerReplay({
    world,
    trigger: process.cwd(),
    signal: AbortSignal.timeout(180000),
    progress(p) {
      if (
        p.state === 'waiting' &&
        /^(?:[AB]0[0-3]|D01|steward|operator|reporter|share|confirm|new|report)$/.test(
          p.step,
        )
      )
        step = p.step
    },
    provider: {
      key,
      model,
      stream,
      async fetchImpl(url, opts) {
        if (
          url !== stream ||
          opts.redirect !== 'error' ||
          opts.method !== 'POST' ||
          requests >= 13
        )
          throw Error()
        requests++
        return fetch(url, opts)
      },
    },
  })
  console.log(JSON.stringify({ ok: true, requests, result }))
} catch {
  console.log(JSON.stringify({ ok: false, requests, step }))
}
