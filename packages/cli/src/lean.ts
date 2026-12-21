import { findSymbols, leanStart } from '@tokenwise/mechanisms'
import type { LeanEvent } from '@tokenwise/mechanisms'
import { writeLeanMode } from '@tokenwise/store'
import { cliContext } from './context.ts'
import { shadowStore } from './shadow.ts'

const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined

/**
 * Lean for hook hosts: the rules and the codebase map for the conversation a
 * hook event starts, journaled as TokenWise's own text. Undefined when Lean is
 * off or the event starts nothing it needs.
 */
export function leanForStart(host: string, input: Record<string, unknown>, event: LeanEvent,
  /** The event to journal instead when the conversation had Lean before (Hermes asks again only after a compaction removed it). */
  again?: LeanEvent): string | undefined {
  try {
    // CodeBuddy's session start names no directory: its project directory, else where the host started the hook.
    const cwd = text(input.cwd) ?? text(process.env.CODEBUDDY_PROJECT_DIR) ?? text(process.env.CLAUDE_PROJECT_DIR) ?? process.cwd()
    const context = cliContext(cwd ? { cwd } : {})
    const store = shadowStore(context, host)
    // A subagent's conversation is its own: Claude Code names it by `agent_id`.
    const sessionId = (event === 'subagent' ? text(input.agent_id) : undefined) ?? text(input.session_id) ?? text(input.sessionId) ?? null
    const before = again !== undefined && sessionId !== null && store?.read(sessionId).some(record => record.type === 'lean/context')
    return leanStart({ host, sessionId, event: before ? again! : event, cwd }, {
      config: context.loaded.config.lean, ...store ? { journal: store.journal, read: store.read } : {},
    })
  } catch { return undefined }
}

/**
 * What a session-start hook event starts, for Lean: Claude Code, Codex and
 * CodeBuddy send `SessionStart` with its `source`, Claude Code `SubagentStart`;
 * Copilot's sessionStart has no event name, only a `source`.
 */
export function leanEvent(host: string, input: Record<string, unknown>): LeanEvent | undefined {
  if (input.hook_event_name === 'SubagentStart') return 'subagent'
  const start = input.hook_event_name === 'SessionStart' || (host === 'copilot' && typeof input.sessionId === 'string' && input.toolName === undefined)
  if (!start) return undefined
  const source = input.source
  if (source === 'startup' || source === 'new') return 'startup'
  if (source === 'resume' || source === 'clear' || source === 'compact') return source
  return undefined
}

/**
 * The hook's reply with the Lean text added to the context it gives the model
 * (after anything already there, such as LightShadow's catalog): Copilot reads
 * a top-level `additionalContext`, the others `hookSpecificOutput`'s.
 */
export function withLean(host: string, input: Record<string, unknown>, reply: string | undefined): string | undefined {
  const event = leanEvent(host, input)
  if (event === undefined) return reply
  const lean = leanForStart(host, input, event)
  if (lean === undefined) return reply
  let value: Record<string, unknown> = {}
  if (reply) { try { value = JSON.parse(reply) as Record<string, unknown> } catch { return reply } }
  if (host === 'copilot') {
    const before = text(value.additionalContext)
    return JSON.stringify({ ...value, additionalContext: before ? `${before}\n\n${lean}` : lean })
  }
  const specific = (value.hookSpecificOutput ?? {}) as Record<string, unknown>
  const before = text(specific.additionalContext)
  return JSON.stringify({ ...value, hookSpecificOutput: { ...specific, hookEventName: input.hook_event_name, additionalContext: before ? `${before}\n\n${lean}` : lean } })
}

/** `tokenwise lean [on|off|status]`. */
export function lean(sub: string | undefined, args: string[] = []): number {
  if (sub === 'find') {
    const query = args.join(' ').trim()
    if (!query || args.some(arg => arg.startsWith('-'))) {
      process.stderr.write('Usage: tokenwise lean find <keywords>\n')
      return 2
    }
    const matches = findSymbols(process.cwd(), query)
    if (!matches.length) {
      process.stderr.write('No matching symbols in the Lean map. Try fewer terms or search the source.\n')
      return 1
    }
    process.stdout.write(matches.join('\n') + '\n')
    return 0
  }
  const context = cliContext({ cwd: process.cwd() })
  if (sub === 'on' || sub === 'off') {
    const writable = context.writable()
    if (!writable) { process.stderr.write('tokenwise lean: no writable TokenWise data directory\n'); return 1 }
    try { writeLeanMode(writable.dataDir, sub === 'on' ? 'apply' : 'off') } catch (error) {
      process.stderr.write(`tokenwise lean: ${(error as Error).message}\n`)
      return 1
    }
    process.stdout.write(sub === 'on'
      ? 'Lean is on: new conversations start with the rules for writing the least code, and a map of what the codebase has.\n'
      : 'Lean is off: conversations start without its rules and map.\n')
    return 0
  }
  if (sub !== undefined && sub !== 'status') { process.stderr.write('tokenwise lean: use on, off, status or find\n'); return 2 }
  const config = cliContext({ cwd: process.cwd() }).loaded.config.lean
  process.stdout.write(config.mode === 'apply'
    ? `Lean is on${config.map ? '' : ' (rules only, no codebase map)'}. Turn it off: tokenwise lean off\n`
    : 'Lean is off. Turn it on: tokenwise lean on\n')
  return 0
}
