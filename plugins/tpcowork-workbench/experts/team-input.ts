import type { ChatNode, UserMessageNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import { teamInputRecord, teamInputSchema } from '../../tpcowork-experts/src/team-input.ts'

type TeamInputState = { message: UserMessageNode; admitted: boolean }

function teamInput(event: SessionEventLike) {
  if (String(event.type) !== teamInputRecord || !('ignorable' in event) || event.ignorable !== true) return
  const result = teamInputSchema.safeParse(event.data)
  if (result.success) return result.data
}

/** Show admitted team input until the native Chat row takes over the same request. */
export const teamInputDefinition: ConversationNodeDefinitionInput<TeamInputState | null> = {
  kind: 'tpcowork-experts-input',
  target: 'chat',
  match: {
    [teamInputRecord](event) {
      const data = teamInput(event)
      return data ? { id: data.requestId, role: 'start' } : null
    },
    'user/message'(event) {
      if (event.type !== 'user/message' || event.surfaceOp !== 'append') return null
      const source = event.data.source
      return source.kind === 'user' && 'rpcId' in source ? { id: source.rpcId, role: 'update' } : null
    },
  },
  start(_context, { event }) {
    const data = teamInput(event)
    if (!data) return null
    return {
      message: { kind: 'user', seq: event.seq, time: event.time, content: data.content, source: { kind: 'user', rpcId: data.requestId } },
      admitted: false,
    }
  },
  update({ state }, { event }) {
    return state && event.type === 'user/message' ? { ...state, admitted: true } : state
  },
  buildViewNode({ state, start, key, id }) {
    if (!state || !start) return null
    // The Chat assembler keeps materialized keys for the life of the history window.
    return {
      key, id, target: 'chat', kind: 'user', data: state.message, visibility: state.admitted ? 'hidden' : 'visible',
      anchorSeq: state.message.seq, location: start.location, ...(state.admitted ? {} : { groupTree: 'exchange' }),
    } satisfies ChatNode<'user'>
  },
}
