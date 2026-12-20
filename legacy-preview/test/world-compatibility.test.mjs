import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  PENGUIN_IM_CONSUMER_MANIFEST,
  checkDeliveryCompatibility,
  delivery,
  digest,
  normalizeParts,
  parseInteractionDelivery,
  penguinConsumerManifest,
  scopeIdentity,
} from '../plugins/world-trigger/src/delivery.ts'

const GROUP = {
  platform: 'discord',
  bot: 'demo',
  kind: 'group',
  peer: 'project',
  topic: null,
}
const THREAD = { ...GROUP, segments: ['thread', '42'] }
const BOARD = { ...GROUP, platform: 'boardcli', kind: 'board' }

const BOARD_AUDIT_MANIFEST = {
  consumer: 'board-audit',
  accepts: [
    {
      kind: 'board',
      segments: null,
      eventType: 'message.created',
      versions: [2],
      fields: ['text', 'sender', 'parts'],
    },
    {
      kind: 'board',
      segments: ['*'],
      eventType: 'message.created',
      versions: [2],
      fields: ['text', 'sender', 'parts'],
    },
  ],
  supportsInteractions: false,
  supportsParts: true,
}

const LEGACY_TEXT_ONLY_MANIFEST = {
  consumer: 'legacy-text-only',
  accepts: [
    {
      kind: 'group',
      segments: null,
      eventType: 'message.created',
      versions: [1],
      fields: ['text', 'mentioned', 'sender'],
    },
  ],
  supportsInteractions: false,
  supportsParts: false,
}

function buildPacket(channel, input) {
  const segments = Array.isArray(channel.segments) ? channel.segments : []
  const key = digest([
    channel.platform,
    channel.bot,
    channel.kind,
    channel.peer,
    channel.topic ?? null,
    ...segments,
  ])
  const subscription = 'sample'
  const consumer = 'penguin'
  if (input.type === 'interaction.created') {
    const eventId = digest(['interaction.created', key, input.interactionId])
    return {
      consumer,
      subscription,
      deliveryId: digest([consumer, subscription, eventId]),
      event: {
        version: 2,
        type: 'interaction.created',
        channel,
        key,
        eventId,
        interactionId: input.interactionId,
        sender: input.sender,
        action: input.action,
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.targetMessageId !== undefined
          ? { targetMessageId: input.targetMessageId }
          : {}),
      },
    }
  }
  const version =
    segments.length > 0 || !['private', 'group'].includes(channel.kind) ? 2 : 1
  const eventId = digest(['message.created', key, input.messageId])
  return {
    consumer,
    subscription,
    deliveryId: digest([consumer, subscription, eventId]),
    event: {
      version,
      type: 'message.created',
      channel,
      key,
      eventId,
      messageId: input.messageId,
      sender: input.sender,
      self: input.self,
      mentioned: input.mentioned,
      text: input.text,
      ...(input.parts ? { parts: input.parts } : {}),
    },
  }
}

test('6-scenario compatibility matrix verifies probe.mjs cases, parts preservation, and opt-in interactions', () => {
  const baseMessage = {
    messageId: 'm1',
    sender: 'alice',
    self: false,
    mentioned: true,
    text: 'hello',
  }
  const richMessage = {
    ...baseMessage,
    parts: [
      { type: 'mention', target: 'bob' },
      { type: 'text', text: 'hello' },
    ],
  }
  const click = {
    type: 'interaction.created',
    sender: 'alice',
    action: 'button.confirm',
    interactionId: 'c1',
  }

  // Scenario 1: 普通群消息 (message.created v1)
  const p1 = buildPacket(GROUP, baseMessage)
  const r1 = delivery(p1)
  assert.equal(r1.eventId, p1.event.eventId)
  assert.equal(r1.version, 1)
  assert.equal(r1.parts, undefined)
  assert.equal(
    checkDeliveryCompatibility(GROUP, { type: 'message.created', version: 1 })
      .status,
    'compatible',
  )

  // Scenario 2: 话题消息 (message.created v2)
  const p2 = buildPacket(THREAD, baseMessage)
  const r2 = delivery(p2)
  assert.equal(r2.eventId, p2.event.eventId)
  assert.equal(r2.version, 2)
  assert.equal(r2.key, scopeIdentity(THREAD).key)
  assert.notEqual(r2.key, r1.key)
  assert.equal(
    checkDeliveryCompatibility(THREAD, { type: 'message.created', version: 2 })
      .status,
    'compatible',
  )

  // Scenario 3: 带提及和正文的消息链 (message.created v1 + parts) -> parts preserved (2 -> 2)
  const p3 = buildPacket(GROUP, richMessage)
  const r3 = delivery(p3)
  assert.equal(r3.eventId, p3.event.eventId)
  assert.equal(r3.parts?.length, 2)
  assert.deepEqual(r3.parts, [
    { type: 'mention', target: 'bob' },
    { type: 'text', text: 'hello' },
  ])
  const c3 = checkDeliveryCompatibility(GROUP, {
    type: 'message.created',
    version: 1,
    optionalFields: ['parts'],
    parts: richMessage.parts,
  })
  assert.equal(c3.status, 'compatible')
  assert.equal(c3.code, 'ok')

  // Legacy text-only consumer reports degraded on optional parts and incompatible on required parts
  const degraded = checkDeliveryCompatibility(
    GROUP,
    {
      type: 'message.created',
      version: 1,
      optionalFields: ['parts'],
      parts: richMessage.parts,
    },
    { consumerManifest: LEGACY_TEXT_ONLY_MANIFEST },
  )
  assert.equal(degraded.status, 'degraded')
  assert.equal(degraded.code, 'parts_dropped')
  assert.match(degraded.reason, /parts/)

  const missingReq = checkDeliveryCompatibility(
    GROUP,
    {
      type: 'message.created',
      version: 1,
      requiredFields: ['parts'],
      parts: richMessage.parts,
    },
    { consumerManifest: LEGACY_TEXT_ONLY_MANIFEST },
  )
  assert.equal(missingReq.status, 'incompatible')
  assert.equal(missingReq.code, 'missing_required_field')

  // Scenario 4: 频道按钮 (interaction.created v2) -> rejected by default, accepted with allowInteractions: true
  const p4 = buildPacket(GROUP, click)
  assert.throws(() => delivery(p4), /^Error: unsupported_event$/)
  const c4Default = checkDeliveryCompatibility(GROUP, {
    type: 'interaction.created',
    version: 2,
  })
  assert.equal(c4Default.status, 'incompatible')
  assert.equal(c4Default.code, 'unsupported_event')

  const r4OptIn = delivery(p4, { allowInteractions: true })
  assert.equal(r4OptIn.eventType, 'interaction.created')
  assert.equal(r4OptIn.version, 2)
  assert.equal(r4OptIn.interactionId, 'c1')
  assert.equal(r4OptIn.action, 'button.confirm')
  assert.equal(r4OptIn.key, scopeIdentity(GROUP).key)
  assert.equal(parseInteractionDelivery(p4).eventId, p4.event.eventId)
  assert.equal(
    checkDeliveryCompatibility(
      GROUP,
      { type: 'interaction.created', version: 2 },
      { allowInteractions: true },
    ).status,
    'compatible',
  )

  // Scenario 5: 话题按钮 (interaction.created v2) -> rejected by default, accepted with exact thread key
  const p5 = buildPacket(THREAD, click)
  assert.throws(() => delivery(p5), /^Error: unsupported_event$/)
  const r5OptIn = delivery(p5, { allowInteractions: true })
  assert.equal(r5OptIn.eventType, 'interaction.created')
  assert.equal(r5OptIn.key, scopeIdentity(THREAD).key)
  assert.notEqual(r5OptIn.key, scopeIdentity(GROUP).key)
  assert.equal(r5OptIn.interactionId, 'c1')
  assert.equal(r5OptIn.action, 'button.confirm')
  assert.equal(
    checkDeliveryCompatibility(
      THREAD,
      { type: 'interaction.created', version: 2 },
      { allowInteractions: true },
    ).status,
    'compatible',
  )

  // Scenario 6: 看板消息 (kind: 'board') -> rejected by IM Connector, compatible for board-audit
  const p6 = buildPacket(BOARD, baseMessage)
  assert.throws(() => delivery(p6), /^Error: invalid_kind$/)
  assert.throws(
    () => delivery(p6, { allowInteractions: true }),
    /^Error: invalid_kind$/,
  )
  const c6Im = checkDeliveryCompatibility(BOARD, {
    type: 'message.created',
    version: 2,
  })
  assert.equal(c6Im.status, 'incompatible')
  assert.equal(c6Im.code, 'invalid_kind')
  assert.equal(c6Im.consumer, 'penguin-im')

  const c6Board = checkDeliveryCompatibility(
    BOARD,
    { type: 'message.created', version: 2 },
    { consumerManifest: BOARD_AUDIT_MANIFEST },
  )
  assert.equal(c6Board.status, 'compatible')
  assert.equal(c6Board.code, 'ok')
  assert.equal(c6Board.consumer, 'board-audit')
})

test('consumer manifest & parts normalization guardrails stay strict', () => {
  assert.equal(PENGUIN_IM_CONSUMER_MANIFEST.consumer, 'penguin-im')
  assert.equal(PENGUIN_IM_CONSUMER_MANIFEST.supportsParts, true)
  assert.equal(PENGUIN_IM_CONSUMER_MANIFEST.supportsInteractions, false)
  assert.equal(
    penguinConsumerManifest({ allowInteractions: true }).supportsInteractions,
    true,
  )

  const parts = normalizeParts([
    { type: 'mention', target: 'bob' },
    { type: 'text', text: 'hello' },
    { type: 'quote', messageId: 'm0', text: 'prior' },
  ])
  assert.equal(parts.length, 3)
  assert.throws(() => normalizeParts([]), /^Error: invalid_parts$/)
  assert.throws(
    () => normalizeParts([{ type: 'bogus' }]),
    /^Error: invalid_part$/,
  )
})

test('live Inbox round-trip parity with probe.mjs when sibling world-im exists', async (t) => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const inboxPath = resolve(repoRoot, '..', 'world-im', 'src', 'inbox.mjs')
  if (!existsSync(inboxPath)) {
    t.skip('sibling world-im repository not present')
    return
  }
  const { Inbox } = await import(pathToFileURL(inboxPath).href)
  const baseMessage = {
    messageId: 'm1',
    sender: 'alice',
    self: false,
    mentioned: true,
    text: 'hello',
  }
  const richMessage = {
    ...baseMessage,
    parts: [
      { type: 'mention', target: 'bob' },
      { type: 'text', text: 'hello' },
    ],
  }
  const click = {
    type: 'interaction.created',
    sender: 'alice',
    action: 'button.confirm',
    interactionId: 'c1',
  }
  const scenarios = [
    ['普通群消息', GROUP, baseMessage, 'accepted', 0, 'accepted'],
    ['话题消息', THREAD, baseMessage, 'accepted', 0, 'accepted'],
    ['带提及的消息链', GROUP, richMessage, 'accepted', 2, 'accepted'],
    ['频道按钮', GROUP, click, 'unsupported_event', null, 'accepted'],
    ['话题按钮', THREAD, click, 'unsupported_event', null, 'accepted'],
    ['看板上的消息', BOARD, baseMessage, 'invalid_kind', null, 'invalid_kind'],
  ]
  for (const [
    name,
    channel,
    input,
    expectedDefault,
    expectedPartsOut,
    expectedOptIn,
  ] of scenarios) {
    const inbox = new Inbox()
    const match =
      input.type === 'interaction.created' ? 'interaction' : 'message'
    inbox.subscribe({
      subscription: 'sample',
      consumer: 'penguin',
      channel,
      match,
    })
    assert.equal(
      inbox.receive({ ...input, channel }, 'all').status,
      'queued',
      name,
    )
    const packet = inbox.pull('sample', 'penguin')
    assert.ok(packet, name)

    if (expectedDefault === 'accepted') {
      const res = delivery(packet)
      assert.equal(res.eventId, packet.event.eventId, name)
      assert.equal(res.parts?.length ?? 0, expectedPartsOut, name)
    } else {
      assert.throws(
        () => delivery(packet),
        new RegExp(`^Error: ${expectedDefault}$`),
        name,
      )
    }

    if (expectedOptIn === 'accepted') {
      const res = delivery(packet, { allowInteractions: true })
      assert.equal(res.eventId, packet.event.eventId, name)
      if (input.type === 'interaction.created') {
        assert.equal(res.eventType, 'interaction.created', name)
        assert.equal(res.key, scopeIdentity(channel).key, name)
      }
    } else {
      assert.throws(
        () => delivery(packet, { allowInteractions: true }),
        new RegExp(`^Error: ${expectedOptIn}$`),
        name,
      )
    }
  }
})
