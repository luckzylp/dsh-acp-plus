/**
 * Deterministic ACP agent used by the conformance run.
 *
 * The ACP Test Compatibility Kit launches an agent as a stdio subprocess; a
 * real deployment needs a model route and credentials, which CI does not have.
 * This fixture mounts the same bridge, the same Agent loop, and the real
 * session persistence, but answers model turns with a scripted adapter. It is
 * therefore a protocol conformance fixture, not a model-quality test.
 *
 * @module dsh-acp-plus/tck-fixture
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistenceModule from '@deepseek-ai/dsh-session-persistence-jsonl'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as AcpPlugin from '../../src/index.ts'

/** Prompts carrying this marker keep streaming until the turn is cancelled. */
const CANCEL_MARKER = 'TCK_CANCEL_MARKER'

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Scripted model: a short answer, or an endless stream for cancel tests. */
class DeterministicAdapter extends LlmAdapter {
  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'Deterministic TCK model' }
  }

  override listModels(provider: string): Promise<LlmResolvedModelInfo[]> {
    return Promise.resolve([{
      provider,
      id: 'tck',
      name: 'TCK model',
      description: 'Deterministic model used by the ACP conformance fixture.',
      inputModalities: ['text'] as const,
      context: { contextWindow: 8_192 },
    } as unknown as LlmResolvedModelInfo])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: ['text'],
      context: { contextWindow: 8_192 },
    } as LlmResolvedModelInfo)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = JSON.stringify(options.messages)
    if (prompt.includes(CANCEL_MARKER)) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      for (let index = 0; index < 400; index += 1) {
        options.signal?.throwIfAborted()
        yield { type: 'text-delta', index: 0, text: 'still working ' }
        await sleep(25)
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const text = 'The conformance fixture acknowledges the request.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const char of text) {
      options.signal?.throwIfAborted()
      yield { type: 'text-delta', index: 0, text: char }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 9 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const persistenceRoot = await mkdtemp(join(tmpdir(), 'dsh-acp-plus-tck-'))
const ctx = new Context()
const adapter = new DeterministicAdapter()
await mountAgentLoopTestDependencies(ctx, { systemPrompt: { personaPrefix: '' } })
await ctx.plugin(AgentLoop, { agents: [] })
ctx.llm.registerAdapter(['mock'], adapter)
await ctx.plugin(JsonlSessionPersistenceModule as Parameters<Context['plugin']>[0], {
  root: persistenceRoot,
  compression: 'none',
})
await ctx.plugin(TokenMeter)
await ctx.plugin({
  name: 'acp-plus-tck',
  inject: [...AcpPlugin.inject],
  apply: (inner: Context) => {
    AcpPlugin.apply(inner, {
      provider: 'mock',
      model: 'tck',
      enableSessionLoad: true,
      enableAdditionalDirectories: true,
      workspaceAttach: false,
    })
  },
})

let shuttingDown = false
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return
  shuttingDown = true
  try {
    await ctx.fiber.dispose()
  } finally {
    await rm(persistenceRoot, { recursive: true, force: true })
  }
}

process.stdin.once('end', () => { void shutdown().then(() => process.exit(0)) })
// The TCK terminates the fixture after each test. Exit promptly instead of
// draining live work: a turn blocked on a client that already went away would
// otherwise keep the process alive past the harness's close grace period.
process.once('SIGTERM', () => { process.exit(0) })
process.once('SIGINT', () => { process.exit(0) })

// Keep the process alive while the connection owns stdin/stdout.
process.stdin.resume()
