import { randomUUID } from 'node:crypto'
import { leanStart } from '@tokenwise/mechanisms'
import type { JournalPort, JournalRecord } from '@tokenwise/protocol'
import type { LeanConfig } from '@tokenwise/store'

/**
 * Lean on DeepSeek Harness: its rules and the codebase map as one user-role
 * message with TokenWise's own source kind (`tokenwise-lean`: session format
 * v4 keeps any producer-owned kind but refuses the retired `plugin` wrapper,
 * and DSH's chat shows a message of another kind than `user` as injected
 * context, as it does the workspace's AGENTS.md), added to the first step of a
 * conversation that does not hold it: a new one, or one a compaction rewrote.
 * The message stays in the session, so later requests replay it and the
 * prompt cache holds.
 */
export const LEAN_SOURCE = Object.freeze({ kind: 'tokenwise-lean' })

interface StepSession {
  readonly id?: unknown
  readonly header?: { readonly cwd?: unknown }
  readonly surface?: { readonly nodes?: readonly number[] }
  eventAt?(seq: number): { readonly type?: string; readonly data?: { readonly source?: unknown } } | undefined
}
interface StepPayload { readonly agent?: { readonly session?: StepSession }; readonly messages?: readonly unknown[] }
interface StepDecision { readonly kind?: string; readonly messages?: readonly unknown[] }

const isLeanSource = (source: unknown) => {
  const value = source as Record<string, unknown> | null | undefined
  return value?.kind === LEAN_SOURCE.kind
}
const isLean = (message: unknown) => isLeanSource((message as { source?: unknown } | null)?.source)

/** Whether the conversation the model sees holds the Lean message (a compaction takes it out). */
function held(session: StepSession): boolean {
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt?.(seq)
    if (event?.type === 'user/message' && isLeanSource(event.data?.source)) return true
  }
  return false
}

function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) frozen(item); Object.freeze(value) }
  return value
}

/**
 * The step's decision with the Lean message after the messages it takes in
 * (as DSH's own instruction plugin places the workspace's instructions);
 * the decision unchanged when Lean is off, the conversation already holds it,
 * or the step adds nothing to put it after.
 */
export function leanStep(payload: unknown, decision: unknown, options: {
  readonly config: (session: { id: string; cwd?: string }) => LeanConfig
  readonly journal: () => JournalPort
  readonly read: (sessionId: string) => readonly JournalRecord[]
}): unknown {
  const step = payload as StepPayload | undefined
  const chosen = decision as StepDecision | undefined
  const session = step?.agent?.session
  if (!session || !chosen || chosen.kind === 'reject' || !Array.isArray(chosen.messages) || chosen.messages.length === 0) return decision
  if (chosen.messages.some(isLean) || step?.messages?.some(isLean) || held(session)) return decision
  const id = typeof session.id === 'string' && session.id ? session.id : null
  const cwd = typeof session.header?.cwd === 'string' && session.header.cwd ? session.header.cwd : undefined
  const config = options.config({ id: id ?? '', ...cwd === undefined ? {} : { cwd } })
  if (config.mode !== 'apply') return decision
  const before = id !== null && options.read(id).some(record => record.type === 'lean/context')
  const text = leanStart({ host: 'dsh', sessionId: id, event: before ? 'compact' : 'startup', ...cwd === undefined ? {} : { cwd } },
    { config, journal: options.journal(), read: options.read })
  if (text === undefined) return decision
  const message = frozen({ role: 'user', content: [{ type: 'text', text }], source: { ...LEAN_SOURCE }, id: randomUUID() })
  const claimed = step?.messages ?? []
  const last = chosen.messages.findLastIndex(item => claimed.includes(item))
  return { ...chosen, messages: chosen.messages.toSpliced(last + 1, 0, message) }
}
