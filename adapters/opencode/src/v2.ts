import { sha256 } from '@tokenwise/core'
import { describeToolCall, repeatReadCandidate, repeatReadsInContext, type EconomyEngine } from '@tokenwise/mechanisms'
import type { JournalRecord } from '@tokenwise/protocol'
import { NATIVE_TOOLS } from './native.ts'
import type { Hooks } from './plugin.ts'

// The subset of OpenCode 2.6's execute.after event used by Economy.
// result.output is structured data for programs. Only content is for the model.
interface Part { type: string; text?: string }
interface Result {
  content?: Part[]
  metadata?: { status?: string; exit?: number; truncated?: boolean }
  output?: unknown
}
export interface ToolEvent {
  tool: string
  status: string
  codemode: boolean
  sessionID: string
  id: string
  input: unknown
  result?: Result
}
export interface Context {
  location: { directory: string }
  session?: { hook(name: 'context' | 'compaction', callback: (event: RequestContext) => void): Promise<unknown> }
  tool: { hook(name: 'execute.after', callback: (event: ToolEvent) => Promise<void>): Promise<unknown> }
}

export function afterV2(after: NonNullable<Hooks['tool.execute.after']>) {
  return async (event: ToolEvent): Promise<void> => {
    try {
      const { tool, status, sessionID, id, result } = event
      if (status !== 'completed' || event.codemode !== false || !sessionID || !id) return
      const { content, metadata } = result ?? {}
      if (!result || metadata?.truncated !== false || !Array.isArray(content)) return
      const [body, footer] = content
      if (body?.type !== 'text' || typeof body.text !== 'string') return
      if (tool === 'shell') {
        const raw = result.output as { output?: unknown; exitCode?: number; truncated?: boolean } | undefined
        if (metadata.status !== 'completed' || !Number.isSafeInteger(metadata.exit) || raw?.truncated !== false ||
            raw.exitCode !== metadata.exit || raw.output !== body.text) return
        // Nonzero exits have a separate footer. Never fold it into a filter or drop a repair notice.
        if (content.length !== 1 && !(content.length === 2 && footer?.type === 'text' && footer.text === `Exit code: ${metadata.exit}`)) return
      } else if (!NATIVE_TOOLS.has(tool) || content.length !== 1) return

      const view = { output: body.text, metadata }
      await after({ tool: tool === 'shell' ? 'bash' : tool, sessionID, callID: id, args: event.input }, view)
      if (view.output !== body.text) result.content = [{ ...body, text: view.output }, ...content.slice(1)]
    } catch { /* An unfamiliar result or plugin error must leave the tool usable. */ }
  }
}

interface ReadInput { path: string; offset?: number; limit?: number }
interface MessagePart {
  type: string
  name?: string
  id?: string
  providerExecuted?: boolean
  input?: ReadInput
  result?: { type: string; value: unknown }
}
export interface RequestContext {
  sessionID: string
  messages: { role: string; content: MessagePart[] }[]
}

/** V2 separates calls and results. Pair them by ID only within this outgoing
 * request. The journal prevents double counting on replay, never establishes
 * that an earlier read is still visible. */
export function contextV2(engine: EconomyEngine, minimum: number, read: (sessionId: string) => readonly JournalRecord[]) {
  let session: string | undefined
  const committed = new Map<string, string>()
  const save = (sessionId: string, callId: string, args: ReadInput, text: string, note: string) => {
    if (session !== sessionId) {
      const rows = read(sessionId)
      committed.clear()
      for (const row of rows) {
        if (row.type === 'economy/decision' && row.outcome === 'projected' && row.filter === 'repeat-read' && row.callId && row.raw?.stored) {
          committed.set(row.callId, row.raw.sha256)
        }
      }
      session = sessionId
    }
    if (committed.has(callId)) return committed.get(callId) === sha256(text)
    const saved = engine.process({ sessionId, callId, tool: 'read', command: describeToolCall('read', args),
      native: { rendered: text, projection: repeatReadCandidate(text, args.path) } })
    if (saved.text !== note) return false
    committed.set(callId, sha256(text))
    return true
  }

  return (event: RequestContext) => {
    try {
      const { sessionID, messages } = event
      if (typeof sessionID !== 'string' || !sessionID || !Array.isArray(messages)) return
      const repeat = repeatReadsInContext(minimum)
      const calls = new Map<string, ReadInput>()
      let copy: RequestContext['messages'] | undefined
      for (const [i, message] of messages.entries()) {
        if (!Array.isArray(message.content)) continue
        for (const [j, part] of message.content.entries()) {
          const { id, input, result } = part
          if (typeof id !== 'string' || !id || part.name !== 'read' || part.providerExecuted !== false) continue
          if (message.role === 'assistant' && part.type === 'tool-call') {
            calls.delete(id)
            if (typeof input?.path === 'string' && input.path) calls.set(id, input)
            continue
          }
          if (message.role !== 'tool' || part.type !== 'tool-result') continue
          const args = calls.get(id)
          calls.delete(id)
          if (!args || result?.type !== 'text' || typeof result.value !== 'string') continue
          const text = result.value
          // OpenCode 2.6.6 defaults to 2,000 lines. Keep the actual arguments
          // for the journal and still require identical text in this request.
          const range = args.limit === 2000 ? { offset: args.offset } : args
          const note = repeat(args.path, range, text, sessionID)
          if (!note || !save(sessionID, id, args, text, note)) continue
          copy ??= [...messages]
          if (copy[i] === message) copy[i] = { ...message, content: [...message.content] }
          copy[i]!.content[j] = { ...part, result: { ...result, value: note } }
        }
      }
      if (copy) event.messages = copy
    } catch { /* An unknown message shape leaves the outgoing request whole. */ }
  }
}
