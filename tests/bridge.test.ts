/**
 * Extended ACP bridge acceptance over in-memory streams (PLAN.md M0).
 *
 * Keyless: the shared harness drives the official SDK `ClientSideConnection`
 * against the real Agent loop and a temp-directory JSONL log.
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { makeBridgeHarness, textResponse, waitFor } from './harness.ts'

test('advertises the standard automation controls and exact bridge identity', async () => {
  const harness = await makeBridgeHarness()
  try {
    const response = await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    })

    assert.equal(response.protocolVersion, PROTOCOL_VERSION)
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
    assert.deepEqual(response.agentInfo, { name: 'dsh-acp-plus', title: 'DeepSeek Harness', version })
    assert.deepEqual(response.agentCapabilities, {
      mcpCapabilities: { http: true },
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { close: {}, list: {}, resume: {} },
    })
    assert.deepEqual(response.authMethods, [])
  } finally {
    await harness.dispose()
  }
})

test('advertises image prompts only for a capable route and mounted store', async () => {
  const capable = await makeBridgeHarness({ imageCapable: true })
  try {
    const response = await capable.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    assert.equal(response.agentCapabilities?.promptCapabilities?.image, true)
  } finally {
    await capable.dispose()
  }

  const noStore = await makeBridgeHarness({ imageCapable: true, attachments: false })
  try {
    const response = await noStore.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    assert.equal(response.agentCapabilities?.promptCapabilities?.image, false)
  } finally {
    await noStore.dispose()
  }
})

test('creates a session, emits committed output, and settles the prompt', async () => {
  const harness = await makeBridgeHarness({ script: [textResponse('hello there')] })
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId, configOptions } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })

    assert.ok(Array.isArray(configOptions))
    assert.equal(configOptions?.find(option => option.id === 'model')?.currentValue, '["mock","mock"]')

    const result = await harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'say hello' }],
    })

    assert.equal(result.stopReason, 'end_turn')
    const message = harness.updates.find(update => update.sessionUpdate === 'agent_message_chunk')
    assert.equal(message?.sessionUpdate, 'agent_message_chunk')
    assert.deepEqual((message as { content: unknown }).content, { type: 'text', text: 'hello there' })
    assert.equal(typeof (message as { messageId?: unknown }).messageId, 'string')
    assert.ok(harness.updates.some(update => update.sessionUpdate === 'usage_update'))
    assert.deepEqual(harness.adapter.requests[0]?.messages.at(-1)?.content, [{ type: 'text', text: 'say hello' }])
  } finally {
    await harness.dispose()
  }
})

test('cancels a running prompt and reports the wire stop reason', async () => {
  const harness = await makeBridgeHarness({ script: ['hang'] })
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const prompt = harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'hang' }],
    })
    await waitFor(() => harness.ctx.agents.get(brandString<SessionId>(created.sessionId))?.status === 'running')

    await harness.client.cancel({ sessionId: created.sessionId })

    assert.deepEqual(await prompt, { stopReason: 'cancelled' })
  } finally {
    await harness.dispose()
  }
})

test('rejects rich prompt content this connection did not advertise', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await assert.rejects(Promise.resolve(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'image', data: 'AQ==', mimeType: 'image/png' }],
    })), /not advertised/)
    await assert.rejects(Promise.resolve(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'audio', data: 'AQ==', mimeType: 'audio/wav' }],
    })), /audio prompt/)
    await assert.rejects(Promise.resolve(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '   ' }],
    })), /empty prompt/)
  } finally {
    await harness.dispose()
  }
})

test('closes one session without affecting its neighbor', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const first = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const second = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await harness.client.closeSession({ sessionId: first.sessionId })

    assert.equal(harness.ctx.agents.get(brandString<SessionId>(first.sessionId)), undefined)
    assert.notEqual(harness.ctx.agents.get(brandString<SessionId>(second.sessionId)), undefined)
    await assert.rejects(Promise.resolve(harness.client.prompt({
      sessionId: first.sessionId,
      prompt: [{ type: 'text', text: 'closed' }],
    })), (error: unknown) => {
      const candidate = error as { code?: unknown; data?: { sessionId?: unknown } }
      assert.equal(candidate.code, -32002)
      assert.equal(candidate.data?.sessionId, first.sessionId)
      return true
    })
  } finally {
    await harness.dispose()
  }
})

test('streams reasoning before the answer and does not duplicate it', async () => {
  const reasoningResponse: StreamChunk[] = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Thinking ' },
    { type: 'reasoning-delta', index: 0, text: 'hard' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Thinking hard' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'answer' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const harness = await makeBridgeHarness({ script: [reasoningResponse] })
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'think' }],
    })

    const thoughts = harness.updates.filter(update => update.sessionUpdate === 'agent_thought_chunk')
    assert.equal(thoughts.length, 1, 'the live stream and the committed message must not duplicate a thought')
    assert.deepEqual((thoughts[0] as { content: unknown }).content, { type: 'text', text: 'Thinking hard' })
    const thoughtIndex = harness.updates.findIndex(update => update.sessionUpdate === 'agent_thought_chunk')
    const messageIndex = harness.updates.findIndex(update => update.sessionUpdate === 'agent_message_chunk')
    assert.ok(thoughtIndex >= 0 && messageIndex > thoughtIndex, 'reasoning must arrive before the answer')
  } finally {
    await harness.dispose()
  }
})

test('projects the standing todo list as ACP plan updates when advertised', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { plan: {} },
    })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(brandString<SessionId>(created.sessionId))
    assert.ok(agent)

    harness.ctx.emit('session/event' as never, agent.session, {
      type: 'todo/write',
      seq: 0,
      time: Date.now(),
      data: {
        todos: [
          { content: 'Inspect the failing test', status: 'completed' },
          { content: 'Fix the retry race', status: 'in_progress' },
          { content: 'Run the suite', status: 'pending' },
        ],
      },
    } as never)

    await waitFor(() => harness.updates.some(update => update.sessionUpdate === 'plan_update'))
    const plan = harness.updates.find(update => update.sessionUpdate === 'plan_update')
    assert.deepEqual(plan, {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan',
        entries: [
          { content: 'Inspect the failing test', priority: 'medium', status: 'completed' },
          { content: 'Fix the retry race', priority: 'medium', status: 'in_progress' },
          { content: 'Run the suite', priority: 'medium', status: 'pending' },
        ],
      },
    })
  } finally {
    await harness.dispose()
  }
})

test('falls back to the legacy plan update when the client did not advertise plan support', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(brandString<SessionId>(created.sessionId))
    assert.ok(agent)

    harness.ctx.emit('session/event' as never, agent.session, {
      type: 'todo/write',
      seq: 0,
      time: Date.now(),
      data: { todos: [{ content: 'Legacy plan', status: 'pending' }] },
    } as never)

    await waitFor(() => harness.updates.some(update => update.sessionUpdate === 'plan'))
    assert.deepEqual(harness.updates.find(update => update.sessionUpdate === 'plan'), {
      sessionUpdate: 'plan',
      entries: [{ content: 'Legacy plan', priority: 'medium', status: 'pending' }],
    })
    assert.equal(harness.updates.some(update => update.sessionUpdate === 'plan_update'), false)
  } finally {
    await harness.dispose()
  }
})

test('clears the plan when a new turn starts', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { plan: {} },
    })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(brandString<SessionId>(created.sessionId))
    assert.ok(agent)

    harness.ctx.emit('session/event' as never, agent.session, {
      type: 'todo/write',
      seq: 0,
      time: Date.now(),
      data: { todos: [{ content: 'Old plan', status: 'in_progress' }] },
    } as never)
    await waitFor(() => harness.updates.some(update => update.sessionUpdate === 'plan_update'))

    // The harness todo projection drops its list on the next turn start; the
    // client's checklist must not keep showing an abandoned plan.
    harness.ctx.emit('session/event' as never, agent.session, {
      type: 'turn/start',
      seq: 1,
      time: Date.now(),
      data: { turn: 2 },
    } as never)

    await waitFor(() => harness.updates.some(update => update.sessionUpdate === 'plan_removed'))
    assert.deepEqual(
      harness.updates.find(update => update.sessionUpdate === 'plan_removed'),
      { sessionUpdate: 'plan_removed', planId: 'plan' },
    )
  } finally {
    await harness.dispose()
  }
})

test('publishes a session title as a session-info update', async () => {
  const harness = await makeBridgeHarness()
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(brandString<SessionId>(created.sessionId))
    assert.ok(agent)

    // The harness composition has no title provider; emit the durable event a
    // provider would log and require the bridge to publish its standard update.
    harness.ctx.emit('session/event' as never, agent.session, {
      type: 'session/title',
      seq: 0,
      time: Date.parse('2026-12-10T00:00:00.000Z'),
      data: {
        title: 'Fix flaky retry test',
        messageSeqs: [],
        source: { kind: 'fallback' },
      },
    } as never)

    await waitFor(() => harness.updates.some(update => update.sessionUpdate === 'session_info_update'))
    const info = harness.updates.find(update => update.sessionUpdate === 'session_info_update')
    assert.deepEqual(info, {
      sessionUpdate: 'session_info_update',
      title: 'Fix flaky retry test',
      updatedAt: '2026-12-10T00:00:00.000Z',
    })
  } finally {
    await harness.dispose()
  }
})

test('lists persisted sessions through an opaque keyset cursor', async () => {
  const harness = await makeBridgeHarness({ config: { sessionListPageSize: 1 } })
  try {
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const first = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await harness.client.closeSession({ sessionId: first.sessionId })
    const second = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await harness.client.closeSession({ sessionId: second.sessionId })

    const pageOne = await harness.client.listSessions({})
    assert.equal(pageOne.sessions.length, 1)
    assert.ok(typeof pageOne.nextCursor === 'string' && pageOne.nextCursor.length > 0)
    const pageTwo = await harness.client.listSessions({ cursor: pageOne.nextCursor ?? '' })

    const listed = [...pageOne.sessions, ...pageTwo.sessions].map(session => session.sessionId).sort()
    assert.deepEqual(listed, [first.sessionId, second.sessionId].sort())
    assert.equal(pageTwo.nextCursor, undefined)

    await assert.rejects(Promise.resolve(harness.client.listSessions({ cursor: 'not a cursor!' })), /cursor is invalid/)
  } finally {
    await harness.dispose()
  }
})
