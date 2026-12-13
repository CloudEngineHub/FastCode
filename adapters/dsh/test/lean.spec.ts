import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LEAN_RULES } from '@tokenwise/mechanisms'
import type { JournalRecord } from '@tokenwise/protocol'
import { LEAN_SOURCE, leanStep } from '../src/lean.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tw-dsh-lean-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'lib'))
  writeFileSync(join(dir, 'lib', 'date.ts'), 'export function parseIsoDate() {}\n')
  return dir
}
function harness(mode: 'apply' | 'off' = 'apply') {
  const records: JournalRecord[] = []
  return {
    records,
    options: {
      config: () => ({ mode, map: true }),
      journal: () => ({ append: (record: JournalRecord) => { records.push(record) } }),
      read: (id: string) => records.filter(record => record.sessionId === id),
    },
  }
}
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, id: text })
function session(cwd: string, events: { type: string; data: { source: unknown } }[] = []) {
  return { id: 's1', header: { cwd }, surface: { nodes: events.map((_, i) => i) }, eventAt: (seq: number) => events[seq] }
}

describe('Lean on DSH', () => {
  it('adds one plugin message after the step\'s own messages, and journals it', () => {
    const cwd = project(), { records, options } = harness()
    const prompt = user('fix the bug')
    const out = leanStep({ agent: { session: session(cwd) }, messages: [prompt] }, { kind: 'accept', messages: [prompt] }, options) as { messages: Record<string, unknown>[] }
    expect(out.messages).toHaveLength(2)
    expect(out.messages[0]).toBe(prompt)
    expect(out.messages[1]).toMatchObject({ role: 'user', source: LEAN_SOURCE })
    const text = (out.messages[1]!.content as { text: string }[])[0]!.text
    expect(text.startsWith(LEAN_RULES)).toBe(true)
    expect(text).toContain('lib/: parseIsoDate')
    expect(Object.isFrozen(out.messages[1])).toBe(true)
    expect(records).toMatchObject([{ type: 'lean/context', host: 'dsh', sessionId: 's1', event: 'startup' }])
  })

  it('leaves a conversation that holds it, a rejected or empty step, and Lean off alone; after a compaction it comes again', () => {
    const cwd = project(), { records, options } = harness()
    const prompt = user('next')
    const decision = { kind: 'accept', messages: [prompt] }
    const holding = session(cwd, [{ type: 'user/message', data: { source: LEAN_SOURCE } }])
    expect(leanStep({ agent: { session: holding }, messages: [prompt] }, decision, options)).toBe(decision)
    expect(leanStep({ agent: { session: session(cwd) }, messages: [] }, { kind: 'reject', messages: [prompt] }, options)).toMatchObject({ kind: 'reject' })
    const empty = { kind: 'accept', messages: [] }
    expect(leanStep({ agent: { session: session(cwd) }, messages: [] }, empty, options)).toBe(empty)
    const off = harness('off')
    expect(leanStep({ agent: { session: session(cwd) }, messages: [prompt] }, decision, off.options)).toBe(decision)
    expect(records).toEqual([])
    // Once given, then gone from what the model sees (a compaction): given again, journaled as after a compaction.
    leanStep({ agent: { session: session(cwd) }, messages: [prompt] }, decision, options)
    leanStep({ agent: { session: session(cwd) }, messages: [prompt] }, decision, options)
    expect(records.map(record => (record as { event: string }).event)).toEqual(['startup', 'compact'])
  })
})
