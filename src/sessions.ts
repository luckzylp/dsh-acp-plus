/**
 * One standard ACP session's Agent, configuration, prompt, update, and teardown
 * lifecycle.
 *
 * Shape and semantics ported from `packages/acp/acp/src/session.ts`: admission
 * validates and cancels before queueing, settlement waits for whole-Agent
 * quiescence, and teardown drains the ordered output tail. The only intentional
 * omission is `session/resume` (PLAN.md M2).
 *
 * @module dsh-acp-plus/sessions
 */

import {
  RequestError,
  type McpServer,
  type PromptRequest,
  type PromptResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type StopReason,
} from '@agentclientprotocol/sdk'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, errorChain, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
// Type-only: declaration-merges the standing `todo/write` session event.
import type {} from '@deepseek-ai/dsh-tool-todo'
// Type-only: declaration-merges the permission knob session events below.
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { type Session, type SessionEvent, type SessionId, type TurnEndReason } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import { randomUUID } from 'node:crypto'
import { AcpPlusContentError, admitAcpPrompt } from './content.ts'
import { turnEndToStopReason } from './codec.ts'
import { preApprovedEscalation } from './features/additional-directories.ts'
import { mountAgentPreset } from './features/agent-presets.ts'
import {
  availableCommands,
  commandDoneUpdate,
  commandRunUpdate,
  parseSlashCommand,
  promptCommandLine,
} from './features/commands.ts'
import { DEFAULT_MODE_ID, PLAN_MODE_ID, sessionModeState, setSessionMode } from './features/modes.ts'
import {
  AcpPlusSessionOptionError,
  orderConfigOptions,
  sessionConfigOptions,
  setSessionConfigOption,
} from './features/session-options.ts'
import {
  expandWorkspacePath,
  registerWorkspaceRoots,
  type WorkspacePromptMode,
  type WorkspaceRoot,
} from './features/workspace-roots.ts'
import { mountAcpMcpServers } from './mcp.ts'
import { AcpPlusModelControl } from './model-control.ts'
import { assistantUpdates, todoPlanClear, todoPlanUpdate, toolCallUpdate, toolResultUpdate, usageUpdate } from './updates.ts'

/** The subagent teardown used without depending on the subagent package. */
interface SubagentDrain {
  /** Dispose descendants below exact host-owned parents child-first. */
  drainDescendants(parents: readonly Agent[]): Promise<void>
}

/** Inputs shared by fresh and resumed ACP session construction. */
interface AcpPlusSessionBuildOptions {
  /** Absolute workspace the client asked for. */
  cwd: string
  /** Standard MCP server declarations to mount before publication. */
  mcpServers: readonly McpServer[]
  /** Authorized additional workspace roots from the lifecycle request. */
  additionalDirectories: readonly string[]
  /** Resolved agent preset for a fresh session, or undefined for the host composition. */
  agentPreset?: string | undefined
  /** How the declared roots are described and routed to the model. */
  workspacePrompt: WorkspacePromptMode
  /** Per-agent route options from deployment config. */
  agentOptions: AgentOptions
  /** JSON-RPC request cancellation. */
  signal: AbortSignal
  /** Ordered update delivery owned by the bridge. */
  notify: (notification: SessionNotification) => Promise<void>
  /** Whether the client advertised ACP plan updates (v1 \`clientCapabilities.plan\`, always true on v2). */
  planUpdates?: boolean
}

/** Fresh ACP session construction inputs. */
export interface CreateAcpPlusSessionOptions extends AcpPlusSessionBuildOptions {
  /** Fresh session identity minted for `session/new`. */
  sessionId: SessionId
}

/** Persisted ACP session construction inputs. */
export interface ResumeAcpPlusSessionOptions extends AcpPlusSessionBuildOptions {
  /** Persisted session identity restored from storage. */
  sessionId: SessionId
}

/** A prompt whose user message was admitted (or whose admission lost to cancel). */
export interface StartedPrompt {
  /** Inserted durable user message id, absent when cancellation won first. */
  messageId?: string
  /** Settles with the turn's stop reason after ordered updates drain. */
  completion: Promise<StopReason>
}

/** One in-flight prompt and the state its settlement depends on. */
interface InflightPrompt {
  resolve: (reason: StopReason) => void
  reject: (error: Error) => void
  messageId: string | undefined
  messageQueued: boolean
  turn: number | undefined
  endReason: TurnEndReason | undefined
  admissionDone: Promise<void>
  finishAdmission: () => void
  admissionController: AbortController
  cancelRequested: boolean
  settlementStarted: boolean
  outputError: Error | undefined
  agentError: Error | undefined
}

/** Standard invalid-parameter failure with protocol-safe detail. */
function invalidParams(detail: string): RequestError {
  return RequestError.invalidParams(undefined, detail)
}

/** Standard internal failure with protocol-safe detail. */
function internalError(detail: string): RequestError {
  return RequestError.internalError(undefined, detail)
}

/** Parse one committed tool call's model-supplied arguments without failing the bridge. */
function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch (_invalidModelJson) {
    return undefined
  }
}

/**
 * Per-session ACP module. It owns the unpublished Agent composition, selected
 * route, one-prompt admission slot, ordered standard updates, and memoized
 * quiescent teardown.
 */
export class AcpPlusSession {
  /** The exact top-level Agent owned by this ACP session. */
  readonly agent: Agent
  private readonly modelControl: AcpPlusModelControl
  private outputTail = Promise.resolve()
  /** Last published usage reading, so periodic refreshes do not spam the client. */
  private lastUsageSnapshot: string | undefined
  /** Last published session title, so repeated title events emit once. */
  private lastTitleSnapshot: string | undefined
  /** Whether the client currently shows a plan this session published. */
  private planShown = false
  /** Whether the current model attempt streamed reasoning to the client already. */
  private streamedReasoning = false
  private inflight: InflightPrompt | undefined
  private closing: Promise<void> | undefined
  /** One config-option snapshot is in flight; later changes coalesce into another. */
  private configPublishPending = false
  private configPublishDirty = false
  /** Last delivered option state, so multi-event knob changes emit once. */
  private configOptionsSnapshot = ''
  /** Current slash-command execution, aborted by session cancellation or close. */
  private commandAbort: AbortController | undefined
  /** Model-supplied arguments of in-flight tool calls, for escalation checks. */
  private readonly toolCalls = new Map<string, { name: string; arguments: unknown }>()
  /** Client-declared additional workspace roots, canonical and deduplicated. */
  private readonly additionalDirectories: readonly string[]
  /** Alias-to-root mapping used for prompt routing and approval containment. */
  private readonly workspaceRoots: readonly WorkspaceRoot[]

  private constructor(
    private readonly ctx: Context,
    handle: AgentHandle,
    modelControl: AcpPlusModelControl,
    additionalDirectories: readonly string[],
    workspaceRoots: readonly WorkspaceRoot[],
    private readonly notify: (notification: SessionNotification) => Promise<void>,
    private readonly planUpdates: boolean,
  ) {
    this.agent = handle.agent
    this.modelControl = modelControl
    this.additionalDirectories = additionalDirectories
    this.workspaceRoots = workspaceRoots
    this.disposeAgent = () => handle.dispose()
  }

  private readonly disposeAgent: () => Promise<void>

  /**
   * Compose a fresh Agent and all requested MCP clients before publication.
   * @param ctx - plugin context carrying the agent factory, LLM, and persistence.
   * @param options - fresh identity, workspace, route, MCP, and notifier.
   * @returns the fully composed per-session module.
   */
  static async create(ctx: Context, options: CreateAcpPlusSessionOptions): Promise<AcpPlusSession> {
    let workspaceRoots: readonly WorkspaceRoot[] = []
    const handle = await ctx.agents.create({
      sessionId: options.sessionId,
      meta: {
        cwd: options.cwd,
        ...options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset },
      },
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent) => {
        // Switch notices are scoped to the Agent; the selection itself is
        // Agent-owned, so it needs no bridge-side reference.
        installModelSelection(agentCtx)
        if (options.agentPreset !== undefined) {
          await mountAgentPreset(ctx, agentCtx, options.agentPreset)
        }
        // The declaration is a session-level grant; the sandbox stays at its
        // standing mode and reach is realized per call through escalation.
        // The prompt layer only describes the grant and routes aliases; it
        // never widens what the sandbox will accept.
        workspaceRoots = registerWorkspaceRoots(
          agentCtx,
          agent,
          options.additionalDirectories,
          options.workspacePrompt,
        )
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd)
      },
    })
    return new AcpPlusSession(
      ctx,
      handle,
      new AcpPlusModelControl(ctx.llm, handle.agent.model),
      options.additionalDirectories,
      workspaceRoots,
      options.notify,
      options.planUpdates === true,
    )
  }

  /**
   * Restore a persisted Agent and compose the request's fresh MCP connections.
   * @param ctx - plugin context carrying the agent factory, LLM, and persistence.
   * @param options - persisted identity, workspace, fallback route, MCP, and notifier.
   * @returns the restored per-session module.
   */
  static async resume(ctx: Context, options: ResumeAcpPlusSessionOptions): Promise<AcpPlusSession> {
    let workspaceRoots: readonly WorkspaceRoot[] = []
    const handle = await ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent) => {
        installModelSelection(agentCtx)
        const persistedPreset = agent.session.header.agentPreset
        if (persistedPreset !== undefined) {
          await mountAgentPreset(ctx, agentCtx, persistedPreset)
        }
        workspaceRoots = registerWorkspaceRoots(
          agentCtx,
          agent,
          options.additionalDirectories,
          options.workspacePrompt,
        )
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd)
      },
    })
    // The Session's recorded selection wins over these options; deployment
    // default options only answer a session that recorded neither a selection
    // nor a request.
    return new AcpPlusSession(
      ctx,
      handle,
      new AcpPlusModelControl(ctx.llm, handle.agent.model),
      options.additionalDirectories,
      workspaceRoots,
      options.notify,
      options.planUpdates === true,
    )
  }

  /**
   * Whether this module owns an exact Agent reference.
   * @param agent - Agent observed on a scoped runtime event.
   * @returns true only for this session's owned Agent.
   */
  owns(agent: Agent): boolean {
    return this.agent === agent
  }

  /**
   * Whether this module owns an exact Session reference.
   * @param session - Session observed on a durable event.
   * @returns true only for this session's owned Session.
   */
  ownsSession(session: Session): boolean {
    return this.agent.session === session
  }

  /**
   * Return the complete standard model configuration state.
   * @param signal - optional request cancellation.
   * @returns every advertised configuration option.
   */
  async configOptions(signal?: AbortSignal): Promise<SessionConfigOption[]> {
    this.assertActive()
    const modelOptions = await this.modelControl.options(signal)
    return orderConfigOptions([...modelOptions, ...sessionConfigOptions(this.ctx, this.agent)])
  }

  /**
   * Apply one standard configuration option to later ACP turns.
   * @param configId - advertised standard option id.
   * @param value - selected standard option value.
   * @param signal - optional request cancellation.
   * @returns the complete resulting option state.
   */
  async setConfig(configId: string, value: unknown, signal?: AbortSignal): Promise<SessionConfigOption[]> {
    this.assertActive()
    if (typeof value !== 'string') throw new AcpPlusSessionOptionError(`${configId} requires a select value`)
    if (setSessionConfigOption(this.ctx, this.agent, configId, value)) return this.configOptions(signal)
    await this.modelControl.set(configId, value, signal)
    return this.configOptions(signal)
  }

  /** Publish the current command and skill list to this session's client. */
  async publishCommands(): Promise<void> {
    if (this.ctx.get('commands') === undefined && this.ctx.get('skills' as never) === undefined) return
    try {
      const availableCommandsForAgent = await availableCommands(this.ctx, this.agent)
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: { sessionUpdate: 'available_commands_update', availableCommands: availableCommandsForAgent },
      }))
    } catch (error: unknown) {
      this.ctx.logger.warn(`acp-plus: command publication failed: ${errorChain(error)}`)
    }
  }

  /**
   * Read the complete ACP mode state for this session.
   * @returns current mode id plus every mode this deployment offers, or undefined.
   */
  modeState(): SessionModeState | undefined {
    return sessionModeState(this.ctx, this.agent.session)
  }

  /**
   * Apply one requested ACP mode to this session's agent.
   * @param modeId - requested ACP mode id.
   */
  setMode(modeId: string): void {
    this.assertActive()
    setSessionMode(this.ctx, this.agent, modeId)
    this.configChanged()
  }

  /** Publish the complete option state after a session-owned control changes. */
  configChanged(): void {
    if (this.closing !== undefined) return
    if (this.configPublishPending) {
      this.configPublishDirty = true
      return
    }
    void this.publishConfigOptions()
  }

  /** Resolve topology state off-chain, then serialize its notification without blocking execution updates. */
  topologyChanged(): void {
    this.configChanged()
  }

  /** Re-read model and session options, then publish one complete update. */
  private async publishConfigOptions(): Promise<void> {
    if (this.closing !== undefined) return
    this.configPublishPending = true
    try {
      const configOptions = await this.configOptions()
      if (this.closing !== undefined) return
      const snapshot = JSON.stringify(configOptions)
      if (snapshot === this.configOptionsSnapshot) return
      this.configOptionsSnapshot = snapshot
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: { sessionUpdate: 'config_option_update', configOptions },
      }))
    } catch (error: unknown) {
      if (this.closing === undefined) {
        this.ctx.logger.warn(`acp-plus: config-option update failed: ${errorChain(error)}`)
      }
    } finally {
      this.configPublishPending = false
      if (this.configPublishDirty) {
        this.configPublishDirty = false
        this.configChanged()
      }
    }
  }

  /**
   * Admit, enqueue, and settle one prompt at whole-Agent quiescence.
   * @param params - standard ACP prompt request for this session.
   * @param imageEnabled - connection capability advertised at initialization.
   * @param requestSignal - JSON-RPC request cancellation signal.
   * @returns the correlated standard stop reason after ordered updates drain.
   */
  async prompt(
    params: PromptRequest,
    imageEnabled: boolean,
    requestSignal?: AbortSignal,
  ): Promise<PromptResponse> {
    const started = await this.startPrompt(params, imageEnabled, requestSignal)
    return { stopReason: await started.completion }
  }

  /**
   * Admit one prompt and return once its user message is inserted.
   *
   * Separate from {@link prompt} for ACP v2, where `session/prompt`
   * acknowledges insertion with the user `messageId` and the turn completes
   * later through `state_update`. `completion` settles with the same stop
   * reason the v1 handler returns; an admission failure throws before a
   * message exists, so the request can still be answered with an error.
   * @param params - standard ACP prompt request for this session.
   * @param imageEnabled - connection capability advertised at initialization.
   * @param requestSignal - JSON-RPC request cancellation signal.
   * @param options - `commands: false` keeps slash lines as ordinary prompts
   *   (v2 answers a command with the user `messageId` it does not have).
   * @returns the inserted message id, when admission won the race, and the
   *   turn's completion promise.
   */
  async startPrompt(
    params: PromptRequest,
    imageEnabled: boolean,
    requestSignal?: AbortSignal,
    options: { commands?: boolean } = {},
  ): Promise<StartedPrompt> {
    this.assertActive()
    // A slash line naming a registered command is a command invocation, not a
    // model turn; it stays available while a model turn is in flight, matching
    // the harness's own UI semantics.
    const commandLine = options.commands === false ? undefined : promptCommandLine(params.prompt)
    if (commandLine !== undefined) {
      const command = await parseSlashCommand(commandLine)
      if (command !== undefined && this.ctx.get('commands')?.find(this.agent, command.name) !== undefined) {
        const executed = await this.executeCommand(command.line, requestSignal)
        return { completion: Promise.resolve(executed.stopReason) }
      }
    }
    if (this.inflight !== undefined) throw invalidParams('a prompt is already in flight for this session')
    const completion = Promise.withResolvers<StopReason>()
    const admission = Promise.withResolvers<void>()
    const admissionController = new AbortController()
    const inflight: InflightPrompt = {
      resolve: completion.resolve,
      reject: completion.reject,
      messageId: undefined,
      messageQueued: false,
      turn: undefined,
      endReason: undefined,
      admissionDone: admission.promise,
      finishAdmission: admission.resolve,
      admissionController,
      cancelRequested: false,
      settlementStarted: false,
      outputError: undefined,
      agentError: undefined,
    }
    this.inflight = inflight
    const onRequestAbort = (): void => { this.cancelPrompt('ACP prompt request cancelled') }
    const cleanup = (): void => { requestSignal?.removeEventListener('abort', onRequestAbort) }
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true })
    if (requestSignal?.aborted === true) onRequestAbort()
    try {
      let admissionFailure: unknown
      const promptSelection = this.modelControl.snapshot()
      try {
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError('prompt was not queued: the agent was disposed outside the bridge')
        }
        const content = await admitAcpPrompt(
          this.ctx,
          promptSelection,
          params.prompt,
          imageEnabled,
          admissionController.signal,
        )
        admissionController.signal.throwIfAborted()
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError('prompt was not queued: the agent was disposed outside the bridge')
        }
        const message = createUserMessage({
          content,
          source: { kind: 'user' },
        })
        inflight.messageId = message.id
        inflight.messageQueued = true
        try {
          this.agent.followup(message)
        } catch (error: unknown) {
          inflight.messageQueued = false
          throw error
        }
      } catch (error: unknown) {
        admissionFailure = error
      } finally {
        inflight.finishAdmission()
      }

      if (inflight.cancelRequested) {
        this.settleAfterQuiescence(inflight)
        completion.promise.then(cleanup, cleanup)
        return {
          ...inflight.messageId === undefined ? {} : { messageId: inflight.messageId },
          completion: completion.promise,
        }
      }
      if (admissionFailure !== undefined) {
        this.inflight = undefined
        cleanup()
        if (admissionFailure instanceof AcpPlusContentError) {
          throw admissionFailure.kind === 'invalid'
            ? invalidParams(admissionFailure.message)
            : internalError(admissionFailure.message)
        }
        if (admissionFailure instanceof RequestError) throw admissionFailure
        throw internalError(`prompt was not queued: ${(admissionFailure as Error).message}`)
      }

      this.settleAfterQuiescence(inflight)
      completion.promise.then(cleanup, cleanup)
      return {
        ...inflight.messageId === undefined ? {} : { messageId: inflight.messageId },
        completion: completion.promise,
      }
    } catch (error) {
      cleanup()
      throw error
    }
  }

  /** Cancel the active prompt, or autonomous work when no ACP prompt exists. */
  cancel(): void {
    const inflight = this.inflight
    this.cancelPrompt('ACP prompt cancelled')
    if (inflight === undefined) this.agent.cancel({ kind: 'user' })
    this.commandAbort?.abort(new Error('ACP session cancelled'))
  }

  /**
   * Inject one client steer into the live turn at its next step boundary.
   * @param text - steering text already validated by the feature module.
   * @returns true when a live ACP prompt consumed it; false when the session
   *   is idle, cancelling, or otherwise not running, so the caller answers
   *   `promptRequired` instead of waking an untracked turn.
   */
  steer(text: string): boolean {
    const inflight = this.inflight
    if (inflight === undefined || inflight.cancelRequested || this.agent.status !== 'running') return false
    this.agent.steer(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
    return true
  }

  /**
   * Process one durable event and enqueue its standard ACP projections.
   * @param session - exact event-owning Session.
   * @param event - committed durable event.
   */
  onSessionEvent(session: Session, event: SessionEvent): void {
    // Record arguments before the async projection queue so a subsequent
    // approval ask for the same call sees them.
    if (event.type === 'tool/call') {
      this.toolCalls.set(String(event.data.callId), {
        name: event.data.name,
        arguments: parseToolArguments(event.data.arguments),
      })
    } else if (event.type === 'tool/result') {
      this.toolCalls.delete(String(event.data.message.toolCallId))
    }
    try {
      if (event.type === 'assistant/message') {
        const inflight = this.inflight?.turn === event.data.turn ? this.inflight : undefined
        // Mark the reading this message is about to publish before turn/end can
        // enqueue the same final sample a second time.
        if (event.data.usage !== undefined) {
          const usage = usageUpdate(this.ctx, session)
          if (usage !== undefined) this.lastUsageSnapshot = JSON.stringify(usage)
        }
        const includeReasoning = !this.streamedReasoning
        this.streamedReasoning = false
        const previous = this.outputTail
        const delivery = previous.then(async () => {
          for (const update of await assistantUpdates(this.ctx, session, event, { includeReasoning })) {
            if (update.sessionUpdate === 'usage_update') this.lastUsageSnapshot = JSON.stringify(update)
            await this.notify({ sessionId: this.agent.session.id, update })
          }
        })
        this.outputTail = delivery.catch((error: unknown) => {
          const failure = error as Error
          if (inflight !== undefined) inflight.outputError ??= failure
          this.ctx.logger.warn(`acp-plus: assistant output conversion failed: ${errorChain(error)}`)
        })
      } else if (event.type === 'tool/call') {
        this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update: toolCallUpdate(event) }))
      } else if (event.type === 'todo/write') {
        // The harness's standing todo list. ACP clients render a checklist from
        // plan updates; without this projection Zed shows no plan at all.
        this.planShown = event.data.todos.length > 0
        this.enqueue(() => this.notify({
          sessionId: this.agent.session.id,
          update: todoPlanUpdate(event.data.todos, this.planUpdates),
        }))
      } else if (event.type === 'turn/start') {
        // The harness's todo projection clears on `turn/start` (turn/end keeps
        // the finished checklist visible). Mirror it so an abandoned or stale
        // checklist from an earlier turn does not stay on the client's screen.
        if (this.planShown) {
          this.planShown = false
          this.enqueue(() => this.notify({
            sessionId: this.agent.session.id,
            update: todoPlanClear(this.planUpdates),
          }))
        }
      } else if (event.type === 'tool/result') {
        this.enqueue(async () => this.notify({
          sessionId: this.agent.session.id,
          update: await toolResultUpdate(this.ctx, event),
        }))
      } else if (event.type === 'command/run') {
        this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update: commandRunUpdate(event) }))
      } else if (event.type === 'command/done') {
        const update = commandDoneUpdate(event)
        if (update !== undefined) {
          this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update }))
        }
        // `/compact` changes context occupancy without an assistant usage
        // sample; refresh the meter after the command settles.
        this.publishUsage()
      } else if (event.type === 'plan/mode') {
        this.enqueue(() => this.notify({
          sessionId: this.agent.session.id,
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: event.data.active ? PLAN_MODE_ID : DEFAULT_MODE_ID,
          },
        }))
        this.configChanged()
      } else if (
        event.type === 'permission/preset'
        || event.type === 'sandbox/mode'
        || event.type === 'approval/policy'
      ) {
        this.configChanged()
      }
    } finally {
      const inflight = this.inflight
      if (inflight !== undefined && event.type === 'turn/end' && inflight.turn === event.data.turn) {
        inflight.endReason = event.data.reason
      }
      if (event.type === 'turn/end') {
        // A failed attempt's streamed reasoning must not suppress a later turn.
        this.streamedReasoning = false
        // Every turn has a final measurable envelope, including turns whose
        // assistant message carried no provider usage sample.
        this.publishUsage()
      }
    }
  }

  /**
   * Publish the current context reading after events that can change it but
   * carry no assistant usage sample (notably manual or automatic compaction).
   * Identical consecutive readings are suppressed; the client keeps its last
   * value instead of receiving a redundant update.
   */
  publishUsage(): void {
    if (this.closing !== undefined) return
    const update = usageUpdate(this.ctx, this.agent.session)
    if (update === undefined) return
    const snapshot = JSON.stringify(update)
    if (snapshot === this.lastUsageSnapshot) return
    this.lastUsageSnapshot = snapshot
    this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update }))
  }

  /**
   * Forward one main model attempt's reasoning to the client as it streams.
   *
   * The durable assistant message is the replay source, but some providers
   * commit reasoning with empty text (encrypted or response-summary reasoning),
   * and even when text is kept it only arrives at step end. Streaming the live
   * deltas gives ACP clients the same thinking the harness UIs show, and the
   * matching committed block is skipped so the thought is not duplicated.
   * @param stream - the model attempt's chunks, yielded unchanged.
   * @returns the same chunks, in order.
   */
  async *observeReasoning(stream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const attemptId = randomUUID()
    let pending = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (pending.length === 0) return
      const text = pending
      pending = ''
      if (this.closing !== undefined) return
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: attemptId,
          content: { type: 'text', text },
        },
      }))
    }
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'reasoning-delta') {
          if (chunk.text.length > 0) {
            this.streamedReasoning = true
            pending += chunk.text
            if (pending.length >= 320) flush()
            else if (timer === undefined) timer = setTimeout(flush, 35)
          }
        } else if (chunk.type === 'finish') {
          // Flush before the consumer commits the assistant message, so the
          // thought update keeps its place ahead of the message projection.
          flush()
        }
        yield chunk
      }
    } finally {
      flush()
    }
  }

  /**
   * Publish the session's current title as a standard `session_info_update`.
   * ACP clients that render thread names (Zed's session list) update in place;
   * identical consecutive titles are suppressed so a repeated title event does
   * not spam the client.
   * @param title - normalized title, or null to clear it.
   * @param updatedAt - epoch-millisecond activity timestamp, when known.
   */
  publishSessionInfo(title: string | null, updatedAt?: number): void {
    if (this.closing !== undefined) return
    const snapshot = JSON.stringify([title, updatedAt])
    if (snapshot === this.lastTitleSnapshot) return
    this.lastTitleSnapshot = snapshot
    this.enqueue(() => this.notify({
      sessionId: this.agent.session.id,
      update: {
        sessionUpdate: 'session_info_update',
        title,
        ...updatedAt === undefined ? {} : { updatedAt: new Date(updatedAt).toISOString() },
      },
    }))
  }

  /**
   * Correlate an accepted user message with its Agent turn.
   * @param message - claimed durable inbox message.
   * @param turn - allocated Agent turn.
   */
  onInboxClaimed(message: UserMessage, turn: number): void {
    if (this.inflight !== undefined && this.inflight.messageId === message.id) this.inflight.turn = turn
  }

  /**
   * Correlate an Agent interval failure with the active ACP prompt.
   * @param turn - failed turn number.
   * @param error - original same-process failure.
   */
  onAgentError(turn: number, error: unknown): void {
    const inflight = this.inflight
    if (inflight === undefined || !inflight.messageQueued) return
    // AgentLoop balances an in-turn failure with durable turn/end; settlement
    // reads that exact error reason. This slot records interval failures outside it.
    if (inflight.turn === turn) return
    inflight.agentError = new Error(errorChain(error))
    this.settleAfterQuiescence(inflight)
  }

  /** Await every update queued before this call. */
  drainUpdates(): Promise<void> {
    return this.outputTail
  }

  /**
   * Whether one tool escalation is already covered by the session's declared
   * roots. Only externally verifiable single-target writes qualify; every other
   * ask must reach the client.
   * @param toolName - tool the approval request names.
   * @param callId - exact call the approval attaches to.
   * @returns true when the recorded call's target lies inside a declared root.
   */
  isPreApprovedEscalation(toolName: string, callId: string): Promise<boolean> {
    const call = this.toolCalls.get(callId)
    if (call === undefined || call.name !== toolName) return Promise.resolve(false)
    const filePath = (call.arguments as { file_path?: unknown } | null | undefined)?.file_path
    // The logged call keeps the model's `@alias/` spelling while the tool body
    // runs against the expanded path; containment must use the same expansion.
    const expanded = typeof filePath === 'string'
      ? expandWorkspacePath(filePath, this.workspaceRoots)
      : undefined
    return preApprovedEscalation(
      this.ctx,
      this.agent.session,
      this.additionalDirectories,
      toolName,
      expanded,
    )
  }

  /**
   * Cancel, drain, flush, and dispose this session once.
   * @param detail - cancellation detail for any prompt still in admission.
   * @returns the shared quiescent teardown promise.
   */
  close(detail: string): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      const failures: unknown[] = []
      const inflight = this.inflight
      this.commandAbort?.abort(new Error(detail))
      this.cancelPrompt(detail)
      if (inflight === undefined || !inflight.messageQueued) this.agent.cancel({ kind: 'user' })
      try {
        await inflight?.admissionDone
        await this.agent.whenIdle()
        await this.outputTail
      } catch (error: unknown) {
        failures.push(new Error('ACP session activity drain failed', { cause: error }))
      }
      const subagents = this.ctx.get('subagents') as SubagentDrain | undefined
      try {
        await subagents?.drainDescendants([this.agent])
      } catch (error: unknown) {
        this.ctx.logger.warn(`acp-plus: subagent teardown failed: ${errorChain(error)}`)
        failures.push(new Error('subagent teardown failed', { cause: error }))
      }
      try {
        await this.ctx.sessions.flush(this.agent.session)
      } catch (error: unknown) {
        failures.push(new Error('ACP session persistence flush failed', { cause: error }))
      }
      try {
        await this.disposeAgent()
      } catch (error: unknown) {
        failures.push(error)
      }
      this.toolCalls.clear()
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) {
        throw new AggregateError(failures, `ACP session teardown failed: ${failures.map(errorChain).join('; ')}`)
      }
    })()
    return this.closing
  }

  /** Run one registered command and settle the ACP prompt after its updates drain. */
  private async executeCommand(line: string, requestSignal?: AbortSignal): Promise<PromptResponse> {
    const commands = this.ctx.get('commands')
    if (commands === undefined) throw internalError('the command registry is not available')
    const controller = new AbortController()
    this.commandAbort = controller
    const signal = requestSignal === undefined
      ? controller.signal
      : AbortSignal.any([requestSignal, controller.signal])
    try {
      const execution = await commands.execute(this.agent, line, [], signal)
      if (execution === undefined) throw invalidParams(`unknown command: ${line}`)
      await this.drainUpdates()
      return { stopReason: 'end_turn' }
    } catch (error: unknown) {
      // A cancelled command is session cancellation, not a handler failure.
      if (signal.aborted) return { stopReason: 'cancelled' }
      throw error
    } finally {
      if (this.commandAbort === controller) this.commandAbort = undefined
    }
  }

  private assertActive(): void {
    if (this.closing !== undefined) throw invalidParams(`session is closing: ${this.agent.session.id}`)
  }

  private cancelPrompt(detail: string): void {
    const inflight = this.inflight
    if (inflight === undefined) return
    inflight.cancelRequested = true
    inflight.admissionController.abort(new Error(detail))
    this.settleAfterQuiescence(inflight)
    if (inflight.messageQueued) this.agent.cancel({ kind: 'user' })
  }

  private settleAfterQuiescence(inflight: InflightPrompt): void {
    if (inflight.settlementStarted) return
    inflight.settlementStarted = true
    void (async () => {
      await inflight.admissionDone
      if (inflight.messageQueued) {
        await this.agent.whenIdle()
        await this.outputTail
      }
      if (this.inflight !== inflight) return
      this.inflight = undefined
      if (inflight.cancelRequested) {
        inflight.resolve('cancelled')
        return
      }
      if (inflight.outputError !== undefined) {
        inflight.reject(internalError(`assistant output delivery failed: ${inflight.outputError.message}`))
        return
      }
      if (inflight.agentError !== undefined) {
        inflight.reject(internalError(`turn failed: ${inflight.agentError.message}`))
        return
      }
      const end = inflight.endReason
      if (end === undefined) {
        inflight.resolve('cancelled')
      } else if (end.kind === 'error') {
        inflight.reject(internalError(`turn failed: ${end.error.message}`))
      } else {
        inflight.resolve(turnEndToStopReason(end))
      }
    })()
      .catch((error: unknown) => {
        if (this.inflight !== inflight) return
        this.inflight = undefined
        inflight.reject(internalError(`prompt settlement failed: ${errorChain(error)}`))
      })
  }

  /** Serialize one notification without letting failure wedge the queue. */
  private enqueue(delivery: () => Promise<void>): void {
    const previous = this.outputTail
    this.outputTail = previous
      .then(delivery)
      .catch((error: unknown) => {
        this.ctx.logger.warn(`acp-plus: session update failed: ${errorChain(error)}`)
      })
  }
}
