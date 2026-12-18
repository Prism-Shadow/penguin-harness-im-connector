import assert from 'node:assert/strict'

// Only the two workspace importers and the CLI link are allowed to differ.
// Reject an upstream dependency change rather than silently discarding it.
function block(raw, name) {
  const prefix = '\n  plugins/world-' + name + ':\n'
  const start = raw.indexOf(prefix)
  assert.ok(
    start >= 0 && raw.lastIndexOf(prefix) === start,
    'expected one ' + name,
  )
  const end = raw.indexOf('\n\n', start + prefix.length)
  assert.ok(end > start, 'missing boundary')
  return raw.slice(start, end + 1)
}

export function reconcile(main, trigger, receiver) {
  const cli =
    "      '@penguinharness/world-trigger':\n        specifier: workspace:*\n        version: link:../../plugins/world-trigger\n"
  const t = block(trigger, 'trigger')
  const r = block(receiver, 'receiver')
  assert.ok(
    trigger.includes(cli) && trigger.replace(t, '').replace(cli, '') === main,
    'unexpected Trigger dependency change',
  )
  assert.ok(
    receiver.replace(r, '') === main,
    'unexpected Receiver dependency change',
  )
  return trigger.replace(t, r + t)
}
