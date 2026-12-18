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
