/**
 * Experimental ACP v2 (Preview) surface over the same harness sessions as v1.
 *
 * v2 changes the turn contract: `session/prompt` acknowledges insertion with
 * the user `messageId`, and progress/completion travel as `session/update`
 * snapshots (`state_update`). Session history replays through
 * `session/resume` with a `replayFrom` cursor, ending with
 * `replay_complete`, and the prompt capability object is nested under
 * `capabilities.session`.
 *
 * The wire shape is new, but the durable side is shared: sessions are the same
 * `AcpPlusSession` objects as v1, and their v1 projections are translated by
 * `./updates.ts`. Only one protocol version is active per connection (the SDK
 * router chooses it at `initialize`).
 *
 * @module dsh-acp-plus/v2/bridge
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import type {
  McpServer as V1McpServer,
  PromptRequest as V1PromptRequest,
  SessionNotification,
} from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { Agent, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { assistantBlockToAcp, supportsAcpImagePrompts } from '../content.ts'
import { AcpPlusAdditionalDirectoriesError } from '../features/additional-directories.ts'
import { AcpPlusAgentPresetError, resolveAgentPreset } from '../features/agent-presets.ts'
import { availableCommands } from '../features/commands.ts'
import { AcpPlusMcpConfigError } from '../mcp.ts'
import { AcpPlusModelConfigError } from '../model-control.ts'
import { AcpPlusSessionModeError } from '../features/modes.ts'
import { AcpPlusSessionOptionError } from '../features/session-options.ts'
import { AcpPlusSession, type StartedPrompt } from '../sessions.ts'
import { todoPlanClear, todoPlanUpdate, toolCallUpdate, toolResultUpdate } from '../updates.ts'
// Type-only: declaration-merges the standing todo/write session event.
import type {} from '@deepseek-ai/dsh-tool-todo'
import type { AcpPlusSpec } from '../config.ts'
import { configOptionsToV2, toV2Update, userMessageUpdate } from './updates.ts'

/** Package version reported to ACP v2 clients. */
const AGENT_VERSION = (createRequire(import.meta.url)('../package.json') as { version?: string }).version ?? '0.0.0'

/** One prompt held while the session's foreground work is active. */
interface HeldPrompt {
  params: v2.PromptRequest
  signal: AbortSignal | undefined
  resolve: (response: v2.PromptResponse) => void
  reject: (error: unknown) => void
}

/** One recorded `idempotencyKey` and the response it settles with. */
interface KeyedPrompt {
  response: Promise<v2.PromptResponse>
  held?: HeldPrompt
}

/** Per-session v2 protocol state layered over the durable session. */
interface V2Session {
  record: AcpPlusSession
  cwd: string
  active: boolean
  closing: boolean
  state: 'idle' | 'running' | 'requires_action'
  turn?: { completion: Promise<unknown>; done: Promise<void> } | undefined
  held: HeldPrompt[]
  keys: Map<string, KeyedPrompt>
  replay?: Promise<void> | undefined
  client: v2.AgentContext
}

/** Host callbacks shared with the v1 bridge mounted in `src/index.ts`. */
export interface V2Host {
  spec: AcpPlusSpec
  configuredAgentPreset: string | undefined
  awaitProviderRoutes: () => Promise<void>
  initialSelection: () => ModelSelection | undefined
  sessionAgentOptions: () => AgentOptions
  authorizeWorkspace: (params: {
    cwd: string
    additionalDirectories?: string[] | null
  }) => Promise<readonly string[]>
  attachWorkspace: (session: Session, cwd: string) => Promise<void>
  /** Publishes the routed v2 connection so the shared approval handler can ask it. */
  registerClient: (client: v2.AgentContext | undefined) => void
}

/** A stopped turn, as the idle snapshot reports it. */
type V2StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

/** Convert v2's discriminated MCP declarations into the v1 shape the mounter reads. */
function toV1McpServers(servers: readonly v2.McpServer[] | null | undefined): readonly V1McpServer[] {
  return (servers ?? []).map((server) => {
    // v2 deserializes an omitted `env`/`args`/`headers` as null; the v1
    // mounter reads them as arrays.
    const record = server as unknown as {
      type?: unknown
      args?: unknown[] | null
      env?: unknown[] | null
      headers?: unknown[] | null
    }
    if (record.type === 'http') {
      return { ...record, headers: record.headers ?? [] } as unknown as V1McpServer
    }
    if (record.type === 'stdio' || record.type === undefined) {
      const { type: _discarded, ...rest } = record
      return { ...rest, args: record.args ?? [], env: record.env ?? [] } as unknown as V1McpServer
    }
    throw v2.RequestError.invalidParams(undefined, `unsupported MCP transport: ${String(record.type)}`)
  })
}

/** In-terminal stop reasons v2 understands; anything else ends as `end_turn`. */
function stopReason(value: string): V2StopReason {
  switch (value) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
    case 'cancelled':
      return value
    default:
      return 'end_turn'
  }
}

/** Build the v2 agent app over the shared harness sessions. */
export function createV2Agent(ctx: Context, host: V2Host): v2.AgentApp {
  const sessions = new Map<SessionId, V2Session>()
  let client: v2.AgentContext | undefined
  let imagePromptEnabled = false
  let closed = false

  const requireSession = (sessionId: string): V2Session => {
    const session = sessions.get(brandString<SessionId>(sessionId))
    if (session === undefined) throw v2.RequestError.sessionNotFound(sessionId)
    return session
  }

  /** The v2 session owning this Agent, if any. */
  const recordForAgent = (agent: Agent): V2Session | undefined => {
    for (const session of sessions.values()) {
      if (session.record.agent === agent) return session
    }
    return undefined
  }

  // ACP v2 creates the same AcpPlusSession records as v1, but its own session
  // map. Without these listeners the durable projections (assistant output,
  // tool calls, plans, usage) never reach the v2 wire and turn settlement
  // cannot correlate its end reason.
  ctx.on('session/event', (session, event) => {
    const record = sessions.get(session.header.id)
    if (record?.record.ownsSession(session) !== true) return
    if (event.type === 'session/title') record.record.publishSessionInfo(event.data.title, event.time)
    else record.record.onSessionEvent(session, event)
  })

  ctx.on('llm/stream', (options, next) => {
    const record = options.sessionId === undefined ? undefined : sessions.get(options.sessionId)?.record
    if (record === undefined || !isAgentLoopRequest(options)) return next()
    return record.observeReasoning(next())
  }, { global: true })

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    recordForAgent(agent)?.record.onInboxClaimed(message, turn)
  })

  ctx.on('agent/error', ({ agent, turn, error }) => {
    recordForAgent(agent)?.record.onAgentError(turn, error)
  })

  ctx.on('commands/change', () => {
    for (const session of sessions.values()) void session.record.publishCommands()
  })

  ctx.on('skills/change' as never, () => {
    for (const session of sessions.values()) void session.record.publishCommands()
  })

  ctx.on('llm/adapters-updated', () => {
    for (const session of sessions.values()) session.record.topologyChanged()
  })

  /** Deliver one live update, waiting out a resume replay and dropping post-close traffic. */
  const send = async (session: V2Session, update: v2.SessionUpdate): Promise<void> => {
    if (session.closing) return
    if (session.replay !== undefined) await session.replay
    if (session.closing) return
    await session.client.notify(v2.methods.client.session.update, {
      sessionId: session.record.agent.session.id,
      update,
    })
  }

  /** Deliver replay history without the replay gate that live updates wait on. */
  const sendReplay = async (
    sessionId: string,
    target: v2.AgentContext,
    update: v2.SessionUpdate,
  ): Promise<void> => {
    await target.notify(v2.methods.client.session.update, { sessionId, update })
  }

  /** Translate one v1 projection and deliver it as a v2 update. */
  const onV1Notification = (session: V2Session) => (notification: SessionNotification): Promise<void> => {
    const update = toV2Update(notification.update)
    return update === undefined ? Promise.resolve() : send(session, update)
  }

  /** Replay the persisted transcript as v2 messages and tool-call upserts. */
  const replayHistory = async (
    sessionId: SessionId,
    target: v2.AgentContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    const options = signal === undefined ? undefined : { signal }
    const handle = await ctx.sessionPersistence.open(sessionId, 'read', options)
    let events: readonly SessionEvent[]
    try {
      events = (await handle.read(0, undefined, options)).events
    } finally {
      await handle.close()
    }
    // Track the standing plan exactly as the live projection does: the
    // harness clears its todo list on `turn/start`, so a replay must not end
    // with a checklist from an abandoned earlier turn.
    let planShown = false
    for (const event of events) {
      signal?.throwIfAborted()
      if (event.type === 'turn/start') {
        if (planShown) {
          planShown = false
          await sendReplay(sessionId, target, toV2Update(todoPlanClear()) as v2.SessionUpdate)
        }
        continue
      }
      if (event.type === 'todo/write') planShown = event.data.todos.length > 0
      const update = await replayEvent(ctx, event)
      if (update !== undefined) await sendReplay(sessionId, target, update)
    }
  }

  /** Complete the current turn, report idle, and start the next held prompt. */
  const finishTurn = async (
    session: V2Session,
    reason: V2StopReason | undefined,
    failure?: unknown,
  ): Promise<void> => {
    session.turn = undefined
    session.state = 'idle'
    const idle: v2.SessionUpdate = failure !== undefined
      ? {
          sessionUpdate: 'state_update',
          state: 'idle',
          stopReason: 'error',
          error: {
            code: v2.RequestError.internalError().code,
            message: failure instanceof Error ? failure.message : String(failure),
          },
        } as v2.SessionUpdate
      : {
          sessionUpdate: 'state_update',
          state: 'idle',
          ...reason === undefined ? {} : { stopReason: reason },
        } as v2.SessionUpdate
    try {
      await send(session, idle)
    } catch (error: unknown) {
      ctx.logger.warn(`acp-plus v2: idle update failed: ${String(error)}`)
    }
    if (!session.closing && session.active) {
      const next = session.held.shift()
      if (next !== undefined) void insertHeld(session, next)
    }
  }

  /** Insert a held prompt once the previous turn ended. */
  const insertHeld = (session: V2Session, held: HeldPrompt): void => {
    void insertPrompt(session, held.params, held.signal)
      .then(response => held.resolve(response))
      .catch(error => held.reject(error))
  }

  /** Insert one prompt, acknowledge it, and start its asynchronous turn. */
  const insertPrompt = async (
    session: V2Session,
    params: v2.PromptRequest,
    signal?: AbortSignal,
  ): Promise<v2.PromptResponse> => {
    const started: StartedPrompt = await session.record.startPrompt(
      { sessionId: params.sessionId, prompt: params.prompt as unknown as V1PromptRequest['prompt'] },
      imagePromptEnabled,
      undefined,
      { commands: false },
    )
    signal?.throwIfAborted()
    if (started.messageId === undefined) throw v2.RequestError.requestCancelled()
    const messageId = started.messageId
    session.state = 'running'
    await send(session, userMessageUpdate(messageId, params.prompt))
    await send(session, { sessionUpdate: 'state_update', state: 'running' } as v2.SessionUpdate)
    const turn: { completion: Promise<unknown>; done: Promise<void> } = {
      completion: started.completion,
      done: Promise.resolve(),
    }
    session.turn = turn
    turn.done = started.completion.then(
      completion => {
        if (session.turn === turn) return finishTurn(session, stopReason(String(completion)))
      },
      error => {
        if (session.turn === turn) return finishTurn(session, undefined, error)
      },
    )
    return { messageId }
  }

  /** Reject every held prompt and forget the keys that pointed at them. */
  const rejectHeld = (session: V2Session): void => {
    for (const held of session.held.splice(0)) {
      for (const [key, recorded] of session.keys) {
        if (recorded.held === held) session.keys.delete(key)
      }
      held.reject(v2.RequestError.requestCancelled())
    }
  }

  /** Withdraw a held prompt when its request is cancelled. */
  const withdrawOnCancel = (session: V2Session, held: HeldPrompt, signal?: AbortSignal): void => {
    if (signal === undefined) return
    const withdraw = (): void => {
      const index = session.held.indexOf(held)
      if (index === -1) return
      session.held.splice(index, 1)
      for (const [key, recorded] of session.keys) {
        if (recorded.held === held) session.keys.delete(key)
      }
      held.reject(v2.RequestError.requestCancelled())
    }
    if (signal.aborted) withdraw()
    else signal.addEventListener('abort', withdraw, { once: true })
  }

  /** Drop a keyed record when its insertion failed, so the key can be retried. */
  const forgetKey = (session: V2Session, key: string | null | undefined): void => {
    if (key != null) session.keys.delete(key)
  }

  /** The stored title/activity patch for a resumed session, when one exists. */
  const storedSessionInfo = (session: V2Session): Record<string, unknown> => {
    interface SessionTitleView {
      get(live: Session): { title: string; updatedAt: number } | undefined
    }
    const titles = ctx.get('sessionTitle' as never) as SessionTitleView | undefined
    const snapshot = titles?.get(session.record.agent.session)
    return snapshot === undefined
      ? {}
      : { title: snapshot.title, updatedAt: new Date(snapshot.updatedAt).toISOString() }
  }

  /** Build a v2 session response payload from the live record. */
  const sessionState = async (
    session: V2Session,
    signal?: AbortSignal,
  ): Promise<{ configOptions: v2.SessionConfigOption[]; availableCommands: v2.AvailableCommand[] }> => {
    const configOptions = await session.record.configOptions(signal)
    const commands = await availableCommands(ctx, session.record.agent)
    return {
      configOptions: configOptionsToV2(configOptions) as v2.SessionConfigOption[],
      availableCommands: commands.map(command => ({
        type: 'command',
        name: command.name,
        description: command.description,
        ...command.input == null ? {} : { input: command.input },
      })) as unknown as v2.AvailableCommand[],
    }
  }

  const app = v2.agent({ name: 'dsh-acp-plus' })
    .onConnect(connection => {
      client = connection.client
      host.registerClient(client)
    })
    .onRequest(v2.methods.agent.initialize, async () => {
      await host.awaitProviderRoutes()
      const initial = host.initialSelection()
      imagePromptEnabled = await supportsAcpImagePrompts(ctx, initial?.provider, initial?.model)
      return {
        protocolVersion: 2,
        info: { name: 'dsh-acp-plus', title: 'DeepSeek Harness', version: AGENT_VERSION },
        capabilities: {
          session: {
            ...imagePromptEnabled ? { prompt: { image: {} } } : {},
            mcp: { stdio: {}, http: {} },
            ...host.spec.features.additionalDirectories ? { additionalDirectories: {} } : {},
          },
        },
        authMethods: [],
      }
    })
    .onRequest(v2.methods.agent.auth.logout, () => {
      return {}
    })
    .onRequest(v2.methods.agent.session.new, async ({ params, signal }) => {
      if (!isAbsolute(params.cwd)) {
        throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`)
      }
      if (params.systemPrompt != null) throw v2.RequestError.invalidParams(undefined, 'systemPrompt is not supported')
      await host.awaitProviderRoutes()
      const additionalDirectories = await host.authorizeWorkspace(params)
      let agentPreset: string | undefined
      try {
        agentPreset = await resolveAgentPreset(ctx, host.configuredAgentPreset)
      } catch (error: unknown) {
        if (error instanceof AcpPlusAgentPresetError) throw v2.RequestError.invalidParams(undefined, error.message)
        throw error
      }
      const sessionId = brandString<SessionId>(randomUUID())
      let session: V2Session | undefined
      let record: AcpPlusSession
      try {
        record = await AcpPlusSession.create(ctx, {
          sessionId,
          cwd: params.cwd,
          mcpServers: toV1McpServers(params.mcpServers),
          additionalDirectories,
          agentPreset,
          workspacePrompt: host.spec.features.additionalDirectoriesPrompt,
          agentOptions: host.sessionAgentOptions(),
          signal,
          planUpdates: true,
          notify: notification => session === undefined
            ? Promise.resolve()
            : onV1Notification(session)(notification),
        })
      } catch (error: unknown) {
        if (
          error instanceof AcpPlusMcpConfigError
          || error instanceof AcpPlusAdditionalDirectoriesError
          || error instanceof AcpPlusAgentPresetError
        ) throw v2.RequestError.invalidParams(undefined, error.message)
        throw error
      }
      session = {
        record,
        cwd: params.cwd,
        active: true,
        closing: false,
        state: 'idle',
        held: [],
        keys: new Map(),
        client: client as v2.AgentContext,
      }
      if (closed) {
        await record.close('connection closed during session/new')
        throw v2.RequestError.internalError(undefined, 'connection closed during session/new')
      }
      sessions.set(sessionId, session)
      try {
        const state = await sessionState(session, signal)
        await ctx.sessions.flush(record.agent.session)
        await host.attachWorkspace(record.agent.session, params.cwd)
        void record.publishCommands()
        return { sessionId, ...state }
      } catch (error: unknown) {
        sessions.delete(sessionId)
        await record.close('session/new activation failed')
        throw error
      }
    })
    .onRequest(v2.methods.agent.session.list, async ({ params, signal }) => {
      // This bridge does not paginate, so it never issues a cursor; any cursor a
      // client sends was not issued by it (ACP-LIST-003).
      if (params.cursor != null) {
        throw v2.RequestError.invalidParams(undefined, `session/list cursor is invalid: ${params.cursor}`)
      }
      if (params.cwd != null && !isAbsolute(params.cwd)) {
        throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`)
      }
      const listed = await ctx.sessionPersistence.list({ signal })
      const active = new Set([...sessions.keys()].map(String))
      return {
        sessions: listed
          .map(({ header }) => header)
          .filter(header => header.origin !== 'subagent' && header.parentSession === undefined)
          .filter(header => header.cwd !== undefined && isAbsolute(header.cwd))
          .filter(header => !active.has(header.id))
          .filter(header => params.cwd == null || header.cwd === params.cwd)
          .sort((left, right) => right.createdAt - left.createdAt)
          .map(header => ({ sessionId: header.id, cwd: header.cwd as string })),
      }
    })
    .onRequest(v2.methods.agent.session.resume, async ({ params, signal }) => {
      if (!isAbsolute(params.cwd)) {
        throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`)
      }
      if (params.systemPrompt != null) throw v2.RequestError.invalidParams(undefined, 'systemPrompt is not supported')
      const sessionId = brandString<SessionId>(params.sessionId)
      const live = sessions.get(sessionId)
      if (live !== undefined) {
        if (live.cwd !== params.cwd) {
          throw v2.RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`)
        }
        if (params.replayFrom?.type === 'start') {
          const replay = (async (): Promise<void> => {
            await replayHistory(live.record.agent.session.id, live.client, signal)
            await sendReplay(live.record.agent.session.id, live.client, { sessionUpdate: 'replay_complete' } as v2.SessionUpdate)
          })()
          live.replay = replay
          try {
            await replay
          } finally {
            if (live.replay === replay) live.replay = undefined
          }
        } else if (params.replayFrom != null) {
          throw v2.RequestError.invalidParams(undefined, `unsupported replay cursor: ${params.replayFrom.type}`)
        }
        await send(live, { sessionUpdate: 'session_info_update', ...storedSessionInfo(live) } as v2.SessionUpdate)
        await send(live, { sessionUpdate: 'state_update', state: live.state } as v2.SessionUpdate)
        return await sessionState(live, signal)
      }
      const persisted = (await ctx.sessionPersistence.stat(sessionId, { signal }))?.header
      if (persisted === undefined || persisted.origin === 'subagent' || persisted.parentSession !== undefined) {
        throw v2.RequestError.sessionNotFound(params.sessionId)
      }
      if (persisted.cwd !== params.cwd) {
        throw v2.RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`)
      }
      if (params.replayFrom != null && params.replayFrom.type !== 'start') {
        throw v2.RequestError.invalidParams(undefined, `unsupported replay cursor: ${params.replayFrom.type}`)
      }
      // Reserve the id while replaying and composing the live record.
      const placeholder: V2Session = {
        record: undefined as unknown as AcpPlusSession,
        cwd: params.cwd,
        active: false,
        closing: false,
        state: 'idle',
        held: [],
        keys: new Map(),
        client: client as v2.AgentContext,
      }
      sessions.set(sessionId, placeholder)
      try {
        if (params.replayFrom?.type === 'start') {
          await replayHistory(sessionId, placeholder.client, signal)
          await sendReplay(sessionId, placeholder.client, { sessionUpdate: 'replay_complete' } as v2.SessionUpdate)
        }
        const additionalDirectories = await host.authorizeWorkspace(params)
        const record = await AcpPlusSession.resume(ctx, {
          sessionId,
          cwd: params.cwd,
          mcpServers: toV1McpServers(params.mcpServers),
          additionalDirectories,
          workspacePrompt: host.spec.features.additionalDirectoriesPrompt,
          agentOptions: host.sessionAgentOptions(),
          signal,
          planUpdates: true,
          notify: notification => onV1Notification(placeholder)(notification),
        })
        Object.assign(placeholder, { record, active: true })
        await host.attachWorkspace(record.agent.session, params.cwd)
        await send(placeholder, { sessionUpdate: 'session_info_update', ...storedSessionInfo(placeholder) } as v2.SessionUpdate)
        await send(placeholder, { sessionUpdate: 'state_update', state: 'idle' } as v2.SessionUpdate)
        const state = await sessionState(placeholder, signal)
        void record.publishCommands()
        return state
      } catch (error: unknown) {
        sessions.delete(sessionId)
        throw error
      }
    })
    .onRequest(v2.methods.agent.session.close, async ({ params }) => {
      const session = sessions.get(brandString<SessionId>(params.sessionId))
      if (session === undefined || !session.active) return {}
      session.active = false
      rejectHeld(session)
      // Report the cancelled idle the closing turn owes before the close
      // response; only then stop forwarding updates so nothing arrives after it.
      const turn = session.turn
      session.record.cancel()
      await turn?.done.catch(() => undefined)
      session.closing = true
      try {
        await session.record.close('ACP v2 session closed')
      } finally {
        sessions.delete(session.record.agent.session.id)
      }
      return {}
    })
    .onRequest(v2.methods.agent.session.prompt, async ({ params, signal }) => {
      const session = requireSession(params.sessionId)
      if (!session.active) throw v2.RequestError.sessionNotFound(params.sessionId)
      const key = params.idempotencyKey ?? undefined
      if (key !== undefined) {
        const recorded = session.keys.get(key)
        if (recorded !== undefined) {
          if (recorded.held !== undefined) withdrawOnCancel(session, recorded.held, signal)
          return recorded.response
        }
      }
      if (session.turn !== undefined) {
        const { promise, resolve, reject } = Promise.withResolvers<v2.PromptResponse>()
        const held: HeldPrompt = { params, signal, resolve, reject }
        session.held.push(held)
        if (key !== undefined) {
          session.keys.set(key, { response: promise, held })
          // A held insertion that fails leaves the key unused so the client can retry.
          promise.catch(() => forgetKey(session, key))
        }
        withdrawOnCancel(session, held, signal)
        return promise
      }
      const response = insertPrompt(session, params, signal)
      if (key !== undefined) {
        session.keys.set(key, { response })
        response.catch(() => forgetKey(session, key))
      }
      return response
    })
    .onRequest(v2.methods.agent.session.setConfigOption, async ({ params, signal }) => {
      const session = requireSession(params.sessionId)
      try {
        const configOptions = await session.record.setConfig(params.configId, params.value, signal)
        return { configOptions: configOptionsToV2(configOptions) as v2.SessionConfigOption[] }
      } catch (error: unknown) {
        if (
          error instanceof AcpPlusModelConfigError
          || error instanceof AcpPlusSessionOptionError
          || error instanceof AcpPlusSessionModeError
        ) throw v2.RequestError.invalidParams(undefined, error.message)
        throw error
      }
    })
    .onNotification(v2.methods.agent.session.cancel, async ({ params }) => {
      const session = sessions.get(brandString<SessionId>(params.sessionId))
      if (session === undefined || !session.active) return
      rejectHeld(session)
      session.record.cancel()
    })

  return app
}

/** Project one persisted event into a v2 replay update. */
async function replayEvent(ctx: Context, event: SessionEvent): Promise<v2.SessionUpdate | undefined> {
  if (event.type === 'user/message') {
    const message = event.data
    const content: v2.ContentBlock[] = []
    for (const block of message.content) {
      const converted = await assistantBlockToAcp(ctx, block)
      if (converted !== undefined) content.push(converted as unknown as v2.ContentBlock)
    }
    return content.length === 0 ? undefined : userMessageUpdate(message.id, content)
  }
  if (event.type === 'assistant/message') {
    const content: v2.ContentBlock[] = []
    for (const block of event.data.message.content) {
      if (block.type === 'reasoning') continue
      const converted = await assistantBlockToAcp(ctx, block)
      if (converted !== undefined) content.push(converted as unknown as v2.ContentBlock)
    }
    return content.length === 0
      ? undefined
      : { sessionUpdate: 'agent_message', messageId: event.data.message.id, content } as v2.SessionUpdate
  }
  if (event.type === 'todo/write') return toV2Update(todoPlanUpdate(event.data.todos))
  if (event.type === 'tool/call') return toV2Update(toolCallUpdate(event))
  if (event.type === 'tool/result') return toV2Update(await toolResultUpdate(ctx, event))
  return undefined
}
