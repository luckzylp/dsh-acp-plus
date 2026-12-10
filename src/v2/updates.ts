/**
 * ACP v1 session updates translated into the experimental ACP v2 vocabulary.
 *
 * The bridge's durable projections are written once, in v1 shapes. ACP v2
 * keeps the chunk updates but renames several aggregate ones and moves plan
 * entries under `plan`. Translating here keeps the live and replay paths on a
 * single, already-tested event projection.
 *
 * @module dsh-acp-plus/v2/updates
 */

import type { SessionConfigOption as V1ConfigOption, SessionUpdate as V1Update } from '@agentclientprotocol/sdk'
import type {
  ContentBlock as V2ContentBlock,
  SessionUpdate as V2Update,
} from '@agentclientprotocol/sdk/experimental/v2'

/** Translate one v1 update; undefined when v2 has no equivalent. */
export function toV2Update(update: V1Update): V2Update | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return update.messageId == null
        ? undefined
        : {
            sessionUpdate: 'agent_message_chunk',
            messageId: update.messageId,
            content: update.content,
          } as V2Update
    case 'agent_thought_chunk':
      return update.messageId == null
        ? undefined
        : {
            sessionUpdate: 'agent_thought_chunk',
            messageId: update.messageId,
            content: update.content,
          } as V2Update
    case 'tool_call':
      // v2 has one upsert shape for starting and advancing a tool call.
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        title: update.title,
        kind: update.kind,
        status: update.status,
        rawInput: update.rawInput,
      } as V2Update
    case 'tool_call_update':
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        status: update.status,
        ...update.content === undefined ? {} : { content: update.content },
      } as V2Update
    case 'plan_update':
      // v1 and v2 plan payloads differ (v1 wraps entries in a plan object) and
      // this bridge does not emit plan updates yet; dropping is safer than
      // sending a shape the client would misinterpret.
      return undefined
    case 'available_commands_update':
      return {
        sessionUpdate: 'available_commands_update',
        availableCommands: update.availableCommands.map(command => ({
          type: 'command' as const,
          name: command.name,
          description: command.description,
          ...command.input == null ? {} : { input: command.input },
        })),
      } as V2Update
    case 'config_option_update':
      return {
        sessionUpdate: 'config_option_update',
        configOptions: configOptionsToV2(update.configOptions),
      } as unknown as V2Update
    case 'usage_update':
      return { sessionUpdate: 'usage_update', used: update.used, size: update.size } as V2Update
    case 'session_info_update':
      return {
        sessionUpdate: 'session_info_update',
        ...update.title === undefined ? {} : { title: update.title },
        ...update.updatedAt === undefined ? {} : { updatedAt: update.updatedAt },
      } as V2Update
    case 'current_mode_update':
      // v2 models modes as config options; the option update carries the change.
      return undefined
    default:
      return undefined
  }
}

/** Build the v2 user-message upsert that acknowledges an inserted prompt. */
export function userMessageUpdate(
  messageId: string,
  content: readonly V2ContentBlock[],
): V2Update {
  return { sessionUpdate: 'user_message', messageId, content: [...content] } as V2Update
}

/** Rename v1 config options to v2's `configId` and `groupId` field names. */
export function configOptionsToV2(options: readonly V1ConfigOption[]): unknown[] {
  return options.map((option) => {
    const { id, ...rest } = option as V1ConfigOption & { options?: unknown[] }
    const translated = option.type === 'select'
      ? {
          ...rest,
          options: (option.options as readonly unknown[]).map((entry) => {
            if (typeof entry !== 'object' || entry === null || !('group' in entry)) return entry
            const { group, ...groupRest } = entry as { group: string } & Record<string, unknown>
            return { ...groupRest, groupId: group }
          }),
        }
      : rest
    return { ...translated, configId: id }
  })
}
