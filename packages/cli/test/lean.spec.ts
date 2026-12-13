import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LEAN_RULES } from '@tokenwise/mechanisms'
import { readJournals } from '@tokenwise/store'
import type { LeanContextRecord } from '@tokenwise/protocol'

// Each test starts real `tokenwise` processes; under a full parallel run they take longer than the default 5 s.
vi.setConfig({ testTimeout: 30_000 })

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const dirs: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'tokenwise-lean-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function run(args: string[], home: string, input?: object, env: Record<string, string> = {}) {
  // No Grok or CodeBuddy markers from the environment this test runs in.
  const { GROK_HOOK_EVENT: _grok, CODEBUDDY_SESSION_ID: _codebuddy, TOKENWISE_LEAN: _lean, ...base } = process.env
  const result = spawnSync(process.execPath, ['--conditions=source', main, ...args], {
    ...input ? { input: JSON.stringify(input) } : {}, encoding: 'utf8', env: { ...base, TOKENWISE_HOME: home, ...env },
  })
  return { status: result.status, out: result.stdout.trim(), err: result.stderr }
}
const hook = (host: string, input: object, home: string, env?: Record<string, string>) => run(['hook', host], home, input, env).out
function project(): string {
  const dir = temp()
  mkdirSync(join(dir, 'src', 'utils'), { recursive: true })
  writeFileSync(join(dir, 'src', 'utils', 'money.ts'), 'export function formatCents() {}\n')
  return dir
}
const leanRecords = (home: string, host: string) => readJournals([home], { host }).filter(record => record.type === 'lean/context') as LeanContextRecord[]

describe('Lean through tokenwise hook', () => {
  it('Claude Code: a new conversation gets the startup notice and the rules with the map; a subagent and a cleared one too', () => {
    const home = temp(), cwd = project()
    const reply = JSON.parse(hook('claude', { hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd }, home))
    expect(reply.hookSpecificOutput).toMatchObject({ hookEventName: 'SessionStart', additionalContext: expect.stringContaining(LEAN_RULES) })
    expect(reply.hookSpecificOutput.additionalContext).toContain('src/utils/: formatCents')
    const subagent = JSON.parse(hook('claude', { hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a1', agent_type: 'Explore', cwd }, home))
    expect(subagent.hookSpecificOutput).toMatchObject({ hookEventName: 'SubagentStart', additionalContext: expect.stringContaining(LEAN_RULES) })
    expect(JSON.parse(hook('claude', { hook_event_name: 'SessionStart', source: 'clear', session_id: 's2', cwd }, home)).hookSpecificOutput.additionalContext).toContain(LEAN_RULES)
    // A resumed conversation already holds them.
    expect(hook('claude', { hook_event_name: 'SessionStart', source: 'resume', session_id: 's1', cwd }, home)).toBe('')
    expect(leanRecords(home, 'claude').map(record => [record.sessionId, record.event]).sort()).toEqual([['a1', 'subagent'], ['s1', 'startup'], ['s2', 'clear']])
    // Off: nothing at all.
    expect(hook('claude', { hook_event_name: 'SessionStart', source: 'clear', session_id: 's3', cwd }, home, { TOKENWISE_LEAN: 'off' })).toBe('')
    // A Claude Code hook that sees Grok's or CodeBuddy's event leaves it to that host's own hook.
    expect(hook('claude', { hook_event_name: 'SessionStart', hookEventName: 'SessionStart', source: 'startup', session_id: 's4', cwd }, home)).toBe('')
  })

  it('Codex, CodeBuddy and Copilot: the rules in the context each reads at a session start', () => {
    const home = temp(), cwd = project()
    expect(JSON.parse(hook('codex', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'c1', cwd }, home)).hookSpecificOutput.additionalContext).toContain(LEAN_RULES)
    expect(JSON.parse(hook('codebuddy', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'b1', cwd }, home)).hookSpecificOutput.additionalContext).toContain(LEAN_RULES)
    // Copilot reads a top-level additionalContext; its timeline line stays.
    const copilot = JSON.parse(hook('copilot', { sessionId: 'p1', source: 'new', cwd }, home))
    expect(copilot.additionalContext).toContain(LEAN_RULES)
    expect(copilot.hookSpecificOutput).toBeUndefined()
  })

  it('Grok: a session start or a compaction marks Lean due, and the next tool result carries it, once', () => {
    const home = temp(), cwd = project()
    expect(hook('grok', { hook_event_name: 'SessionStart', source: 'new', session_id: 'g1', cwd }, home)).toBe('')
    const first = JSON.parse(hook('grok', { hook_event_name: 'PostToolUse', session_id: 'g1', cwd, tool_name: 'read_file', tool_input: { path: 'a' }, tool_response: 'x' }, home))
    expect(first.hookSpecificOutput.additionalContext).toContain(LEAN_RULES)
    expect(hook('grok', { hook_event_name: 'PostToolUse', session_id: 'g1', cwd, tool_name: 'read_file', tool_input: { path: 'b' }, tool_response: 'y' }, home)).toBe('')
    expect(hook('grok', { hook_event_name: 'PostCompact', session_id: 'g1', cwd }, home)).toBe('')
    expect(JSON.parse(hook('grok', { hook_event_name: 'PostToolUse', session_id: 'g1', cwd, tool_name: 'read_file', tool_input: { path: 'c' }, tool_response: 'z' }, home))
      .hookSpecificOutput.additionalContext).toContain(LEAN_RULES)
    expect(leanRecords(home, 'grok').map(record => record.event)).toEqual(['startup', 'compact'])
  })

  it('Hermes: pre_llm_call gets the rules as context', () => {
    const home = temp(), cwd = project()
    expect(JSON.parse(hook('hermes', { hook_event_name: 'pre_llm_call', session_id: 'h1', cwd }, home)).context).toContain(LEAN_RULES)
    // Asked again (a compaction took the rules out of the conversation): journaled as that.
    expect(JSON.parse(hook('hermes', { hook_event_name: 'pre_llm_call', session_id: 'h1', cwd }, home)).context).toContain(LEAN_RULES)
    expect(leanRecords(home, 'hermes')).toMatchObject([{ sessionId: 'h1', event: 'startup' }, { sessionId: 'h1', event: 'compact' }])
  })
})

describe('tokenwise lean', () => {
  it('switches Lean off and on in the user file, and says which it is', () => {
    const home = temp()
    expect(run(['lean'], home).out).toBe('Lean is on. Turn it off: tokenwise lean off')
    expect(run(['lean', 'off'], home).out).toContain('Lean is off')
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toEqual({ lean: { mode: 'off' } })
    expect(run(['lean', 'status'], home).out).toBe('Lean is off. Turn it on: tokenwise lean on')
    expect(hook('claude', { hook_event_name: 'SessionStart', source: 'clear', session_id: 's1', cwd: project() }, home)).toBe('')
    expect(run(['lean', 'on'], home).out).toContain('Lean is on')
    expect(run(['lean', 'sideways'], home).status).toBe(2)
  })
})
