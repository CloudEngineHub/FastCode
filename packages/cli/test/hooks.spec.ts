import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reviewActiveRules } from '@tokenwise/mechanisms'
import { FileArtifactStore, RuleStore } from '@tokenwise/store'
import { conversationNotice } from '../src/conversation.ts'
import { claudeHook, codebuddyHook, copilotHook, eventHost, grokHook, hermesHook } from '../src/hook.ts'
import { startupNotice } from '../src/learn.ts'
import { projectOutput } from '../src/project.ts'

const dirs: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'tokenwise-hooks-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Three source files whose `grep -rn value src` output TokenWise shortens. */
function grepCase() {
  const cwd = temp()
  mkdirSync(join(cwd, 'src'))
  for (let f = 0; f < 3; f++) writeFileSync(join(cwd, 'src', `f${f}.ts`), Array.from({ length: 80 }, (_, i) => `export const value${i} = ${i} // value line`).join('\n') + '\n')
  const output = spawnSync('/bin/sh', ['-c', 'grep -rn value src'], { cwd, encoding: 'utf8' }).stdout
  return { cwd, output, home: temp() }
}

/** An environment with `tokenwise` on PATH (a stub: wrapping never runs it). */
function withLc(home: string) {
  const bin = temp()
  writeFileSync(join(bin, 'tokenwise'), '#!/bin/sh\n')
  chmodSync(join(bin, 'tokenwise'), 0o755)
  // Claude Code's settings come from a temporary folder, never the machine's own ~/.claude.
  return { TOKENWISE_HOME: home, PATH: bin, HOME: temp(), CLAUDE_CONFIG_DIR: temp() } as NodeJS.ProcessEnv
}

/** `pytest -v` with 150 passing tests and one failure, as the e2e fixture project prints it. */
const failingPytest = [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.12.4, pytest-8.3.2, pluggy-1.5.0 -- /usr/bin/python3', 'cachedir: .pytest_cache', 'rootdir: /w',
  'collecting ... collected 151 items', '',
  ...Array.from({ length: 150 }, (_, i) => `tests/test_versions.py::test_parse_${i} PASSED${' '.repeat(30)}[${String(Math.floor(i * 100 / 151)).padStart(3)}%]`),
  `tests/test_versions.py::test_version_ordering FAILED${' '.repeat(22)}[100%]`, '',
  '=================================== FAILURES ===================================',
  '____________________________ test_version_ordering _____________________________', '',
  '    def test_version_ordering():', ">       assert '1.10.0' > '1.9.0'", "E       AssertionError: assert '1.10.0' > '1.9.0'", '',
  'tests/test_versions.py:12: AssertionError',
  '=========================== short test summary info ============================',
  "FAILED tests/test_versions.py::test_version_ordering - AssertionError: assert '1.10.0' > '1.9.0'",
  '========================= 1 failed, 150 passed in 0.12s =========================', '',
].join('\n')

/**
 * `pytest -v` over 826 tests (65 KB, as a real run printed it), more than Grok or Copilot keep inline. Failing: one
 * test fails, with `failureLines` lines of assertion detail.
 */
const bigPytest = (failing: boolean, failureLines = 2) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.3, pytest-9.0.2, pluggy-1.6.0 -- /opt/homebrew/bin/python3', 'cachedir: .pytest_cache', 'rootdir: /w',
  'plugins: anyio-4.12.1, asyncio-1.3.0', 'collecting ... collected 826 items', '',
  ...Array.from({ length: 826 }, (_, i) => `tests/test_history.py::test_history_day_is_reconciled[${i + 1}] ${failing && i === 776 ? 'FAILED' : 'PASSED'}`
    + `${' '.repeat(i + 1 < 10 ? 10 : i + 1 < 100 ? 9 : 8)}[${String(Math.floor((i + 1) * 100 / 826)).padStart(3)}%]`),
  ...failing ? ['', '=================================== FAILURES ===================================',
    '_____________________ test_history_day_is_reconciled[777] _____________________', '', 'day = 777', '',
    '    def test_history_day_is_reconciled(day):', '>       assert day != 777, f"day {day}: balance 1498 != amount 749"',
    ...Array.from({ length: failureLines }, (_, i) => `E       AssertionError: day 777: balance 1498 != amount 749 (posting ${i})`), '',
    'tests/test_history.py:5: AssertionError', '=========================== short test summary info ============================',
    'FAILED tests/test_history.py::test_history_day_is_reconciled[777] - AssertionError: day 777: balance 1498 != amount 749',
    '======================== 1 failed, 825 passed in 0.71s ========================='] : ['',
    '============================= 826 passed in 0.30s =============================='],
  '',
].join('\n')

const records = (home: string, host: string) => readdirSync(join(home, 'journal', host))
  .flatMap(file => readFileSync(join(home, 'journal', host, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))

// Event shapes as Claude Code 2.1.310, CodeBuddy 2.175.0 and Grok 1.0.70 sent them (captured from real sessions).
const claudeEvent = (event: string, command: string, extra: Record<string, unknown> = {}) => ({
  session_id: 'cc-session', cwd: '/w', prompt_id: 'p1', permission_mode: 'default', hook_event_name: event, tool_name: 'Bash',
  tool_input: { command, description: 'Search' }, tool_use_id: 'toolu_01', ...extra,
})

describe('Claude Code hook', () => {
  it('replaces a successful call\'s output with its projection and keeps the original', () => {
    const { cwd, output, home } = grepCase()
    const response = { stdout: output.trimEnd(), stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
    const reply = JSON.parse(claudeHook(claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: response }), { TOKENWISE_HOME: home })!)
    const replaced = reply.hookSpecificOutput.updatedToolOutput
    expect(reply.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    // The replacement keeps Bash's own result shape, which Claude Code requires.
    expect(Object.keys(replaced).sort()).toEqual(Object.keys(response).sort())
    expect(replaced.stdout.length).toBeLessThan(response.stdout.length)
    expect(replaced.stdout).toContain('omitted')
    const [record] = records(home, 'claude')
    expect(record).toMatchObject({ host: 'claude', sessionId: 'cc-session', callId: 'toolu_01', tool: 'Bash', delivery: 'result-hook', streams: 'separate', outcome: 'projected' })
    expect(new FileArtifactStore(home).read(record.raw.sha256)).toBe(response.stdout)
  })

  it('wraps commands in bypassPermissions mode only, and then leaves their output alone', () => {
    const { home } = grepCase()
    const env = withLc(home)
    expect(claudeHook(claudeEvent('PreToolUse', 'grep -rn value src'), env)).toBeUndefined()
    const wrapped = JSON.parse(claudeHook(claudeEvent('PreToolUse', 'grep -rn value src', { permission_mode: 'bypassPermissions' }), env)!)
    // No permission decision; the rest of the input stays as the model wrote it.
    expect(wrapped).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse',
      updatedInput: { command: "tokenwise run --host claude --session cc-session --call toolu_01 -c 'grep -rn value src'", description: 'Search' } } })
    expect(claudeHook(claudeEvent('PreToolUse', 'grep -rn value src', { permission_mode: 'bypassPermissions', tool_input: { command: 'grep -rn value src', run_in_background: true } }), env)).toBeUndefined()
    const after = claudeEvent('PostToolUse', wrapped.hookSpecificOutput.updatedInput.command, { tool_response: { stdout: 'x', stderr: '', interrupted: false, isImage: false } })
    expect(claudeHook(after, env)).toBeUndefined()
  })

  it('outside bypassPermissions, wraps only one simple command the user\'s rules allow, and allows the wrapped form', () => {
    const { home } = grepCase()
    const env = withLc(home)
    const project = temp()
    const settings = (permissions: unknown) => { mkdirSync(join(project, '.claude'), { recursive: true }); writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ permissions })) }
    const pre = (command: string, extra: Record<string, unknown> = {}) => claudeHook(claudeEvent('PreToolUse', command, { cwd: project, ...extra }), { ...env, CLAUDE_PROJECT_DIR: project })
    expect(pre('grep -rn value src')).toBeUndefined()
    settings({ allow: ['Bash(grep:*)', 'Bash(python3 -m pytest:*)'] })
    expect(JSON.parse(pre('grep -rn value src')!)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
      updatedInput: { command: "tokenwise run --host claude --session cc-session --call toolu_01 -c 'grep -rn value src'", description: 'Search' } } })
    // A trailing 2>&1 only merges stderr in (seen in a live session: the failing run went unfiltered without this).
    expect(JSON.parse(pre('grep -rn value src 2>&1')!).hookSpecificOutput.permissionDecision).toBe('allow')
    // Not allowed by a rule, compound, or in plan mode: as written.
    expect(pre('git diff')).toBeUndefined()
    expect(pre('grep -rn value src | head -5')).toBeUndefined()
    expect(pre('grep -rn value src', { permission_mode: 'plan' })).toBeUndefined()
    // Any deny or ask rule that could match wins, and so does a settings file that cannot be read.
    for (const permissions of [{ allow: ['Bash(grep:*)'], deny: ['Bash(grep -rn:*)'] }, { allow: ['Bash'], ask: ['Bash(gre:*)'] },
      { allow: ['Bash(grep:*)'], deny: ['Bash(grep -r*)'] }, { allow: ['Bash(grep:*)'], ask: ['Bash(something odd:*:*)'] }]) {
      settings(permissions)
      expect(pre('grep -rn value src'), JSON.stringify(permissions)).toBeUndefined()
    }
    // An exact allow rule covers the command as written, not one with 2>&1 added.
    settings({ allow: ['Bash(grep -rn value src)'] })
    expect(pre('grep -rn value src')).toBeDefined()
    expect(pre('grep -rn value src 2>&1')).toBeUndefined()
    writeFileSync(join(project, '.claude', 'settings.json'), '{ not json')
    expect(pre('grep -rn value src')).toBeUndefined()
    // The user's own settings count too; a deny there blocks a project allow.
    settings({ allow: ['Bash(grep:*)'] })
    writeFileSync(join(env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(grep:*)'] } }))
    expect(pre('grep -rn value src')).toBeUndefined()
  })

  it('leaves other tools, unrecognized output and images alone', () => {
    const { cwd, output, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    const response = { stdout: output, stderr: '', interrupted: false, isImage: false }
    expect(claudeHook(claudeEvent('PostToolUse', 'echo hi', { cwd, tool_response: { ...response, stdout: 'hi' } }), env)).toBeUndefined()
    expect(claudeHook({ ...claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: response }), tool_name: 'Read' }, env)).toBeUndefined()
    expect(claudeHook(claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: { ...response, isImage: true } }), env)).toBeUndefined()
    expect(claudeHook(claudeEvent('PostToolUseFailure', 'grep -rn value src', { cwd, error: 'Exit code 1' }), env)).toBeUndefined()
    expect(claudeHook(claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: response }), { ...env, TOKENWISE_DISABLE: '1' })).toBeUndefined()
  })

  it('leaves events from Grok and CodeBuddy, which also run Claude Code hooks, to their own hook', () => {
    const { cwd, output, home } = grepCase()
    const response = { stdout: output, stderr: '', interrupted: false, isImage: false }
    const event = claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: response })
    expect(eventHost({ ...event, hookEventName: 'post_tool_use' }, {})).toBe('grok')
    expect(eventHost(event, { GROK_HOOK_EVENT: 'post_tool_use' })).toBe('grok')
    expect(eventHost({ ...event, generation_id: 'g1' }, {})).toBe('codebuddy')
    expect(eventHost(event, {})).toBeUndefined()
    expect(claudeHook(event, { TOKENWISE_HOME: home, GROK_HOOK_EVENT: 'post_tool_use' })).toBeUndefined()
    expect(claudeHook({ ...event, generation_id: 'g1' }, { TOKENWISE_HOME: home })).toBeUndefined()
  })
})

describe('CodeBuddy hook', () => {
  const event = (command: string, extra: Record<string, unknown> = {}) => ({
    session_id: 'cb-session', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'Search' },
    call_id: 'call_00_x', tool_use_id: 'call_00_x', agent_type: 'cli', permission_mode: 'default', client: 'CLI', version: '2.175.0', generation_id: 'g1', ...extra,
  })

  it('in bypassPermissions mode wraps recognizable commands without a permission decision, and normalizes them', () => {
    const { home } = grepCase()
    const reply = JSON.parse(codebuddyHook(event('rg value src', { permission_mode: 'bypassPermissions' }), withLc(home))!)
    expect(reply).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse',
      updatedInput: { command: "tokenwise run --host codebuddy --session cb-session --call call_00_x -c 'rg -n -H value src'", description: 'Search' } } })
    expect(reply.hookSpecificOutput).not.toHaveProperty('permissionDecision')
    expect(records(home, 'codebuddy')).toMatchObject([{ type: 'economy/command-rewrite', original: 'rg value src', tool: 'Bash' }])
  })

  it('otherwise wraps only a command the user\'s own rules allow, answered with allow and not normalized', () => {
    // CodeBuddy checks its rules against the wrapped command, so a wrap would ask where the user had allowed.
    const user = temp(), project = temp()
    const rules = (dir: string, permissions: Record<string, string[]>) => {
      mkdirSync(join(dir, '.codebuddy'), { recursive: true })
      writeFileSync(join(dir, '.codebuddy', 'settings.json'), JSON.stringify({ permissions }))
    }
    const env = { ...withLc(temp()), HOME: user }
    const at = (command: string, extra: Record<string, unknown> = {}) => codebuddyHook(event(command, { cwd: project, ...extra }), env)
    expect(at('rg value src')).toBeUndefined()
    rules(project, { allow: ['Bash(rg value src)', 'Bash(git diff:*)'] })
    expect(JSON.parse(at('rg value src')!)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
      updatedInput: { command: "tokenwise run --host codebuddy --session cb-session --call call_00_x -c 'rg value src'", description: 'Search' } } })
    expect(at('git diff && git status')).toBeUndefined()
    expect(at('rg value src', { permission_mode: 'plan' })).toBeUndefined()
    rules(user, { deny: ['Bash(rg:*)'] })
    expect(at('rg value src')).toBeUndefined()
    rmSync(join(user, '.codebuddy'), { recursive: true })
    expect(at('rg value src')).toBeDefined()
    // A managed settings folder may hold deny rules this hook cannot be sure to read.
    expect(codebuddyHook(event('rg value src', { cwd: project }), { ...env, CODEBUDDY_MANAGED_SETTINGS_DIR: temp() })).toBeUndefined()
  })

  it('leaves other commands, background commands, other events and wrapped commands alone', () => {
    const env = withLc(temp())
    expect(codebuddyHook(event('echo hi'), env)).toBeUndefined()
    expect(codebuddyHook(event('pytest', { tool_input: { command: 'pytest', run_in_background: true } }), env)).toBeUndefined()
    expect(codebuddyHook(event('pytest', { hook_event_name: 'PostToolUse' }), env)).toBeUndefined()
    expect(codebuddyHook(event("tokenwise run -c 'pytest'"), env)).toBeUndefined()
  })

  it('wraps the command tokenwise doctor --probe asks for, and only that one of its own', () => {
    const env = withLc(temp())
    const bypass = (command: string) => event(command, { permission_mode: 'bypassPermissions' })
    expect(JSON.parse(codebuddyHook(bypass('tokenwise probe tw0123abcd'), env)!).hookSpecificOutput.updatedInput.command)
      .toBe("tokenwise run --host codebuddy --session cb-session --call call_00_x -c 'tokenwise probe tw0123abcd'")
    for (const command of ['tokenwise probe tw0123abcd; rm -rf x', 'tokenwise probe', 'tokenwise rules']) expect(codebuddyHook(bypass(command), env), command).toBeUndefined()
  })
})

describe('Grok hook', () => {
  const event = (command: string, output: string, exitCode: number, extra: Record<string, unknown> = {}) => {
    const toolResult = { type: 'Bash', output: [...Buffer.from(output)], output_for_prompt: `exit: ${exitCode}\n${output}`, exit_code: exitCode,
      command, truncated: false, signal: null, timed_out: false, description: 'Search', current_dir: '/w', output_file: '/s/terminal/c.log', total_bytes: Buffer.byteLength(output) }
    return { hookEventName: 'post_tool_use', sessionId: 'gk-session', cwd: '/w', toolName: 'run_terminal_command', toolUseId: 'call-1-0', toolInput: { command },
      toolResult, isBackgrounded: false, hook_event_name: 'PostToolUse', session_id: 'gk-session', tool_name: 'run_terminal_command',
      tool_input: { command }, tool_response: toolResult, tool_use_id: 'call-1-0', ...extra }
  }

  it('replaces the model\'s copy of a result, failed commands included', () => {
    const { cwd, output, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    const grep = JSON.parse(grokHook(event('grep -rn value src', output, 0, { cwd }), env)!).hookSpecificOutput.updatedToolOutput as string
    expect(grep.startsWith('exit: 0\n')).toBe(true)
    expect(grep.length).toBeLessThan(output.length)
    expect(grep).toContain('omitted')
    const tests = JSON.parse(grokHook(event('python3 -m pytest -v', failingPytest, 1, { cwd }), env)!).hookSpecificOutput.updatedToolOutput as string
    expect(tests.startsWith('exit: 1\n')).toBe(true)
    expect(tests.length).toBeLessThan(failingPytest.length / 4)
    expect(tests).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(tests).toContain('tests/test_versions.py::test_version_ordering')
    const journaled = records(home, 'grok')
    expect(journaled).toMatchObject([{ exitCode: 0, outcome: 'projected', streams: 'merged', delivery: 'result-hook', tool: 'run_terminal_command' },
      { exitCode: 1, outcome: 'projected', filter: 'pytest' }])
    expect(new FileArtifactStore(home).read(journaled[0].raw.sha256)).toBe(output)
  })

  it('filters the text Grok shows, which has no carriage returns', () => {
    const { cwd, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    // CRLF line ends, as a Windows-made file or `gh pr view` of a PR body prints them; Grok 1.0.77 drops every `\r`.
    const crlf = failingPytest.replace(/\n/gu, '\r\n')
    const shown = crlf.replace(/\r/gu, '')
    const grokEvent = event('python3 -m pytest -v', crlf, 1, { cwd })
    const tests = JSON.parse(grokHook({ ...grokEvent, toolResult: { ...grokEvent.toolResult, output_for_prompt: `exit: 1\n${shown}` } }, env)!).hookSpecificOutput.updatedToolOutput as string
    expect(tests.startsWith('exit: 1\n')).toBe(true)
    expect(tests).not.toContain('\r')
    expect(tests).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(records(home, 'grok')).toMatchObject([{ outcome: 'projected', filter: 'pytest' }])
    expect(new FileArtifactStore(home).read(records(home, 'grok')[0].raw.sha256)).toBe(shown)
    // Any other difference still leaves the result alone.
    expect(grokHook({ ...grokEvent, toolResult: { ...grokEvent.toolResult, output_for_prompt: `exit: 1\n${shown.slice(1)}` } }, env)).toBeUndefined()
  })

  it('filters the text Grok shows, which has no colour codes', () => {
    const { cwd, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    // `ls` colours its names in Grok's shell; Grok 1.0.92 shows the model the names without the codes.
    const shown = 'total 16\ndrwxr-xr-x  4 me  staff  128 Nov 29 16:09 .\ndrwxr-xr-x  7 me  staff  224 Nov 29 16:09 ..\n'
      + Array.from({ length: 30 }, (_, i) => `-rw-r--r--  1 me  staff  ${100 + i} Nov 29 16:09 mod${i}.py\n`).join('')
    const coloured = shown.replace(/ (\.\.?)\n/gu, ' \u001b[34m$1\u001b[39;49m\u001b[0m\n')
    const grokEvent = event('ls -la src', coloured, 0, { cwd })
    const listing = JSON.parse(grokHook({ ...grokEvent, toolResult: { ...grokEvent.toolResult, output_for_prompt: `exit: 0\n${shown}` } }, env)!).hookSpecificOutput.updatedToolOutput as string
    expect(listing).not.toContain('\u001b')
    expect(listing).toContain('mod29.py')
    expect(records(home, 'grok')).toMatchObject([{ outcome: 'projected', filter: 'ls-listing' }])
    expect(new FileArtifactStore(home).read(records(home, 'grok')[0].raw.sha256)).toBe(shown)
  })

  it('leaves cut, oversized, unexpected and undecodable results alone', () => {
    const { cwd, output, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    const base = event('grep -rn value src', output, 0, { cwd })
    const result = base.toolResult
    // Cut, without the header naming Grok's log of the whole output: recorded as passed, never projected.
    expect(grokHook({ ...base, toolResult: { ...result, truncated: true } }, env)).toBeUndefined()
    // Over 128 KiB Grok sends the model-facing text as a string; without the header, there is no log to read.
    expect(grokHook({ ...base, toolResult: `exit: 0\n${output}` }, env)).toBeUndefined()
    expect(grokHook({ ...base, toolResult: { ...result, output_for_prompt: `exit: 0\n[shortened]` } }, env)).toBeUndefined()
    expect(grokHook({ ...base, toolResult: { ...result, output: [0xff, 0xfe], output_for_prompt: 'exit: 0\n�' } }, env)).toBeUndefined()
    expect(grokHook({ ...base, isBackgrounded: true }, env)).toBeUndefined()
    expect(grokHook({ ...base, tool_name: 'read_file' }, env)).toBeUndefined()
    expect(records(home, 'grok')).toMatchObject([{ outcome: 'passed', reason: 'already-truncated' }])
  })

  // A result Grok 1.0.92 cut (over 20 KB): the model reads the first and last 10 KB; Grok's log under the session holds all of it.
  const cutEvent = (session: string, whole: string, exitCode: number, options: { log?: string; string?: boolean } = {}) => {
    const callId = 'call-b6793445-68c1-439e-a216-ed83f3f3e510-0'
    const log = options.log ?? join(session, 'terminal', `${callId}.log`)
    const shown = `${whole.slice(0, 10_000)}\n\n... (output truncated) ...\n\n${whole.slice(-10_000)}`
    const prompt = `exit: ${exitCode} [truncated: showing first/last 19.6 KB of ${(whole.length / 1024).toFixed(1)} KB - full output at: ${log}]\n${shown}`
    const toolResult = options.string ? prompt : { type: 'Bash', command: 'python3 -m pytest -v tests', current_dir: '/w', description: 'Run the tests',
      exit_code: exitCode, output: [...Buffer.from(shown)], output_file: log, output_for_prompt: prompt, signal: null, timed_out: false,
      total_bytes: Buffer.byteLength(whole), truncated: true }
    return { shown, event: { hook_event_name: 'PostToolUse', session_id: '01a208d3-1d47-7403-bfd5-1f51d1d884f9', cwd: '/w', tool_name: 'run_terminal_command',
      tool_use_id: callId, tool_input: { command: 'python3 -m pytest -v tests' }, toolResult, tool_response: toolResult, isBackgrounded: false,
      transcript_path: join(session, 'updates.jsonl'), ...options.string ? { toolResultTruncated: true } : {} } }
  }
  const grokSession = (whole: string) => {
    const session = temp()
    mkdirSync(join(session, 'terminal'))
    writeFileSync(join(session, 'terminal', 'call-b6793445-68c1-439e-a216-ed83f3f3e510-0.log'), whole)
    return session
  }

  it('filters a result Grok cut from its log of the whole output, when that is shorter than what Grok shows', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const whole = bigPytest(true)
    const session = grokSession(whole)
    for (const string of [false, true]) {
      const { shown, event } = cutEvent(session, whole, 1, { string })
      const text = JSON.parse(grokHook(event, env)!).hookSpecificOutput.updatedToolOutput as string
      expect(text.startsWith('exit: 1\n')).toBe(true)
      // The failure Grok's cut kept only half of is whole again.
      expect(text).toContain('E       AssertionError: day 777: balance 1498 != amount 749 (posting 1)')
      expect(text).toContain('1 failed, 825 passed')
      expect(text).not.toContain('(output truncated)')
      expect(text.length).toBeLessThan(shown.length / 10)
    }
    const journaled = records(home, 'grok')
    expect(journaled).toMatchObject([{ outcome: 'projected', filter: 'pytest', exitCode: 1 }, { outcome: 'projected', filter: 'pytest', exitCode: 1 }])
    expect(journaled[0].truncated).toBeUndefined()
    expect(new FileArtifactStore(home).read(journaled[0].raw.sha256)).toBe(whole)
    // Savings count from Grok's cut, which the model would have read instead.
    expect(journaled[0].baseline.bytes).toBeLessThan(25_000)
    expect(journaled[0].baseline.bytes).toBeGreaterThan(19_000)
    // A log that is not UTF-8 is not what the model reads: left alone.
    const binary = Buffer.concat([Buffer.from(whole.slice(0, 30_000)), Buffer.from([0xff]), Buffer.from(whole.slice(30_000))])
    const odd = grokSession('')
    writeFileSync(join(odd, 'terminal', 'call-b6793445-68c1-439e-a216-ed83f3f3e510-0.log'), binary)
    expect(grokHook(cutEvent(odd, whole, 1).event, env)).toBeUndefined()
    // A passing run keeps its summary.
    const passing = bigPytest(false)
    const text = JSON.parse(grokHook(cutEvent(grokSession(passing), passing, 0).event, env)!).hookSpecificOutput.updatedToolOutput as string
    expect(text).toContain('826 passed in 0.30s')
  })

  it('leaves a cut result alone without this call\'s log holding what Grok showed, or when the projection is not shorter', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const whole = bigPytest(true)
    const session = grokSession(whole)
    // Another call's log, a file elsewhere, a log that is not this output, and no log at all.
    const other = join(session, 'terminal', 'call-0f0e0d0c-68c1-439e-a216-ed83f3f3e510-0.log')
    writeFileSync(other, whole)
    const elsewhere = join(temp(), 'out.log')
    writeFileSync(elsewhere, whole)
    expect(grokHook(cutEvent(session, whole, 1, { log: other }).event, env)).toBeUndefined()
    expect(grokHook(cutEvent(session, whole, 1, { log: elsewhere }).event, env)).toBeUndefined()
    expect(grokHook(cutEvent(grokSession(whole.replace('[700] PASSED', '[700] FAILED')), whole.replace('[1] PASSED', '[1] FAILED'), 1).event, env)).toBeUndefined()
    expect(grokHook(cutEvent(temp(), whole, 1).event, env)).toBeUndefined()
    expect(existsSync(join(home, 'journal'))).toBe(false)
    // All 2,000 lines of the failure are what matters: longer than the 20 KB Grok shows, so Grok's cut stays.
    const long = bigPytest(true, 2000)
    expect(grokHook(cutEvent(grokSession(long), long, 1).event, env)).toBeUndefined()
    expect(records(home, 'grok')).toMatchObject([{ outcome: 'passed', reason: 'over-host-inline-limit', filter: 'pytest' }])
  })
})

describe('GitHub Copilot CLI hook', () => {
  // postToolUse as Copilot CLI 1.0.103 sent it (captured from a real session).
  const event = (command: string, text: string, extra: Record<string, unknown> = {}) => ({
    sessionId: 'cp-session', timestamp: 1794143076473, cwd: '/w', toolName: 'bash', toolArgs: { command, description: 'Run tests' },
    toolResult: { resultType: 'success', textResultForLlm: text }, ...extra,
  })
  const status = '\n<shellId: 0 completed with exit code 1>'

  it('replaces the model\'s copy of a failed test run and keeps Copilot\'s status line', () => {
    const home = temp()
    const reply = JSON.parse(copilotHook(event('pytest -v', failingPytest.trimEnd() + status), withLc(home))!)
    const text = reply.modifiedResult.textResultForLlm as string
    expect(reply.modifiedResult.resultType).toBe('success')
    expect(text.endsWith(status)).toBe(true)
    expect(text).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(text.length).toBeLessThan(failingPytest.length / 3)
    // The shortened output alone: TokenWise adds no text of its own.
    expect(text).not.toContain('TokenWise')
    expect(text).not.toContain('[full output')
    expect(records(home, 'copilot')).toMatchObject([{ type: 'economy/decision', outcome: 'projected', command: 'pytest -v', exitCode: 1, delivery: 'result-hook' }])
  })

  it('works on the original when Copilot shortened the output itself, and keeps Copilot\'s version when it is shorter', () => {
    const home = temp()
    const tmp = temp()
    const original = join(tmp, 'original-output-1794143357943-cea17571da824486aaa4d2a3ebbfb51a.txt')
    writeFileSync(original, failingPytest)
    const env = { ...withLc(home), TMPDIR: tmp }
    const header = `Shell output was automatically compacted. Compacted output below. Original at ${original}; only use if exact omitted lines are needed.\n\n`
    const long = header + 'x\n'.repeat(2000)
    const reply = JSON.parse(copilotHook(event('pytest -v', long + status), env)!)
    expect(reply.modifiedResult.textResultForLlm).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(reply.modifiedResult.textResultForLlm).not.toContain('Shell output was automatically compacted')
    // Copilot's own summary is already shorter than TokenWise's: it stays, and the original is kept as evidence.
    expect(copilotHook(event('pytest -v', header + 'short' + status), env)).toBeUndefined()
    expect(records(home, 'copilot').map(record => [record.outcome, record.reason, record.raw?.bytes]))
      // Without its last newline, as Copilot's own results end before the status line.
      .toEqual([['projected', undefined, failingPytest.length - 1], ['passed', 'over-host-inline-limit', failingPytest.length - 1]])
  })

  it('reads an original only from a file of Copilot\'s naming in the temporary folder', () => {
    const home = temp()
    const tmp = temp()
    const secret = join(temp(), 'original-output-1-0123456789abcdef0123456789abcdef.txt')
    writeFileSync(secret, failingPytest)
    const named = join(tmp, 'notes.txt')
    writeFileSync(named, failingPytest)
    const env = { ...withLc(home), TMPDIR: tmp }
    for (const path of [secret, named]) {
      const text = `Shell output was automatically compacted. Compacted output below. Original at ${path}; only use if exact omitted lines are needed.\n\n${'x\n'.repeat(2000)}`
      expect(copilotHook(event('cat x', text + status), env), path).toBeUndefined()
    }
  })

  // Output over about 20 KB, as Copilot 1.0.107 shows it: the file it saved, advice, and the first 500 characters.
  const savedFile = '1795444648382-copilot-tool-output-17987-c72b061f-b34a-4ab9-82c1-375713730483.txt'
  const savedText = (path: string, whole: string, exitCode: number, shellId = '0') => `Output too large to read at once (${(whole.length / 1024).toFixed(1)} KB). Saved to: ${path}\n`
    + 'Consider using tools like grep (for searching), head/tail (for viewing start/end), view with view_range (for specific sections), or jq (for JSON) to examine portions of the output.\n\n'
    + `Preview (first 500 chars):\n${whole.slice(0, 500)}\n<shellId: ${shellId} completed with exit code ${exitCode}>`

  it('filters output Copilot saved to a file from that file, when the projection fits inline', () => {
    const home = temp()
    const tmp = temp()
    const whole = bigPytest(true)
    writeFileSync(join(tmp, savedFile), whole)
    const env = { ...withLc(home), TMPDIR: tmp }
    const text = JSON.parse(copilotHook(event('python3 -m pytest -v tests', savedText(join(tmp, savedFile), whole, 1)), env)!).modifiedResult.textResultForLlm as string
    expect(text).toContain('E       AssertionError: day 777: balance 1498 != amount 749 (posting 1)')
    expect(text).toContain('1 failed, 825 passed')
    expect(text).not.toContain('Output too large')
    expect(text.endsWith('\n<shellId: 0 completed with exit code 1>')).toBe(true)
    expect(text.length).toBeLessThan(3000)
    const journaled = records(home, 'copilot')
    expect(journaled).toMatchObject([{ outcome: 'projected', filter: 'pytest', command: 'python3 -m pytest -v tests', exitCode: 1 }])
    // Savings count from what Copilot showed instead (its advice and the preview), not from the whole file.
    expect(journaled[0].baseline.bytes).toBeLessThan(1200)
    expect(journaled[0].raw.chars).toBe(whole.length - 1)
    // Without its last newline, as Copilot's own results end before the status line.
    expect(new FileArtifactStore(home).read(journaled[0].raw.sha256)).toBe(whole.slice(0, -1))
  })

  it('leaves saved output alone unless the file is Copilot\'s, in the temporary folder, and starts with the preview; or when the projection is too long', () => {
    const home = temp()
    const tmp = temp()
    const whole = bigPytest(true)
    const elsewhere = temp()
    writeFileSync(join(elsewhere, savedFile), whole)
    writeFileSync(join(tmp, 'notes.txt'), whole)
    const other = '1795444648382-copilot-tool-output-17987-0f0e0d0c-b34a-4ab9-82c1-375713730483.txt'
    writeFileSync(join(tmp, other), whole.replace('platform darwin', 'platform linux'))
    const env = { ...withLc(home), TMPDIR: tmp }
    for (const path of [join(elsewhere, savedFile), join(tmp, 'notes.txt'), join(tmp, other), join(tmp, savedFile)]) {
      expect(copilotHook(event('python3 -m pytest -v tests', savedText(path, whole, 1)), env), path).toBeUndefined()
    }
    expect(copilotHook(event('seq 1 200000', `Output too large to read at once (1.2 MB). Saved to: /tmp/x.txt\n${failingPytest}${status}`), env)).toBeUndefined()
    // A command printing such a header itself: a short preview matches the start of any file; an old file is some other output.
    writeFileSync(join(tmp, savedFile), whole)
    const short = savedText(join(tmp, savedFile), whole, 1).replace(`Preview (first 500 chars):\n${whole.slice(0, 500)}`, `Preview (first 500 chars):\n${whole.slice(0, 1)}`)
    expect(copilotHook(event('cat notes', short), env)).toBeUndefined()
    utimesSync(join(tmp, savedFile), new Date(Date.now() - 20 * 60_000), new Date(Date.now() - 20 * 60_000))
    expect(copilotHook(event('python3 -m pytest -v tests', savedText(join(tmp, savedFile), whole, 1)), env)).toBeUndefined()
    rmSync(join(tmp, savedFile))
    expect(existsSync(join(home, 'journal'))).toBe(false)
    // All 2,000 lines of the failure are what matters, over what Copilot keeps inline: its preview stays.
    const long = bigPytest(true, 2000)
    writeFileSync(join(tmp, savedFile), long)
    expect(copilotHook(event('python3 -m pytest -v tests', savedText(join(tmp, savedFile), long, 1)), env)).toBeUndefined()
    expect(records(home, 'copilot')).toMatchObject([{ outcome: 'passed', reason: 'over-host-inline-limit', filter: 'pytest' }])
  })

  it('filters a read_bash of a background shell whose output Copilot saved to a file', () => {
    const home = temp()
    const tmp = temp()
    const whole = bigPytest(true)
    writeFileSync(join(tmp, savedFile), whole)
    const env = { ...withLc(home), TMPDIR: tmp }
    const call = (tool: string, args: Record<string, unknown>, text: string) => event('', text, { toolName: tool, toolArgs: args, toolCallId: 'call_m6mg' })
    expect(copilotHook(call('bash', { command: 'python3 -m pytest -v tests', mode: 'async' }, '<command started in background with shellId: 2>'), env)).toBeUndefined()
    const text = JSON.parse(copilotHook(call('read_bash', { shellId: '2', delay: 30 }, savedText(join(tmp, savedFile), whole, 1, '2')), env)!).modifiedResult.textResultForLlm as string
    expect(text).toContain('E       AssertionError: day 777: balance 1498 != amount 749 (posting 1)')
    expect(text.endsWith('\n<shellId: 2 completed with exit code 1>')).toBe(true)
    expect(records(home, 'copilot')).toMatchObject([{ tool: 'read_bash', command: 'python3 -m pytest -v tests', outcome: 'projected', filter: 'pytest' }])
  })

  it('leaves other tools and still-running shells alone', () => {
    const env = withLc(temp())
    expect(copilotHook(event('pytest -v', failingPytest + status, { toolName: 'view' }), env)).toBeUndefined()
    expect(copilotHook(event('pytest -v', `${failingPytest}\n<shellId: 3 is still running>`), env)).toBeUndefined()
  })

  it('during tokenwise doctor --probe, lets the probe command alone run', () => {
    const env = { ...withLc(temp()), TOKENWISE_PROBE: 'tw0123abcd' }
    const pre = (command: string, toolName = 'bash') => JSON.parse(copilotHook({ sessionId: 's', cwd: '/w', toolName, toolArgs: { command } }, env)!)
    expect(pre('tokenwise probe tw0123abcd')).toEqual({ permissionDecision: 'allow' })
    for (const command of ['tokenwise rules off', 'tokenwise probe tw0123abcd; rm -rf ~', 'ls']) expect(pre(command).permissionDecision, command).toBe('deny')
    expect(pre('tokenwise probe tw0123abcd', 'edit').permissionDecision).toBe('deny')
    // Outside a probe the hook says nothing before a tool runs.
    expect(copilotHook({ sessionId: 's', cwd: '/w', toolName: 'bash', toolArgs: { command: 'ls' } }, withLc(temp()))).toBeUndefined()
  })
})

describe('Hermes hook', () => {
  // What the Hermes plugin sends for transform_terminal_output (Hermes 0.22.5).
  const event = (command: string, output: string, returncode: unknown, extra: Record<string, unknown> = {}) => ({
    hook_event_name: 'transform_terminal_output', command, output, returncode, task_id: 'hm-task', tool_call_id: 'call_1', env_type: 'local', ...extra })

  it('answers with the projection of a recognized output, failed commands included', () => {
    const { cwd, output, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    const grep = JSON.parse(hermesHook(event('grep -rn value src', output, 0, { cwd }), env)!).output as string
    expect(grep.length).toBeLessThan(output.length)
    expect(grep).toContain('omitted')
    const tests = JSON.parse(hermesHook(event('python3 -m pytest -v', failingPytest, 1, { cwd }), env)!).output as string
    expect(tests.length).toBeLessThan(failingPytest.length / 4)
    expect(tests).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(records(home, 'hermes')).toMatchObject([
      { sessionId: 'hm-task', callId: 'call_1', tool: 'terminal', delivery: 'result-hook', streams: 'merged', exitCode: 0, outcome: 'projected' },
      { exitCode: 1, outcome: 'projected', filter: 'pytest' }])
  })

  it('leaves cut, stopped, background and unrecognized output alone', () => {
    const { cwd, output, home } = grepCase()
    const env = { TOKENWISE_HOME: home }
    const cut = `${output.slice(0, 2000)}\n\n... [OUTPUT TRUNCATED - 9,000 chars omitted out of 12,000 total] ...\n\n${output.slice(-2000)}`
    expect(hermesHook(event('grep -rn value src', cut, 0, { cwd }), env)).toBeUndefined()
    expect(hermesHook(event('python3 -m pytest -v', `${failingPytest}\n[Command timed out after 180s]`, 124, { cwd }), env)).toBeUndefined()
    expect(hermesHook(event('python3 -m pytest -v', `${failingPytest}\n[Command interrupted]`, 130, { cwd }), env)).toBeUndefined()
    expect(hermesHook(event('python3 -m pytest -v', failingPytest, null, { cwd }), env)).toBeUndefined()
    expect(hermesHook(event('echo hi', 'hi\n'.repeat(200), 0, { cwd }), env)).toBeUndefined()
    expect(hermesHook({ ...event('grep -rn value src', output, 0, { cwd }), hook_event_name: 'transform_tool_result' }, env)).toBeUndefined()
    // Output no filter recognizes passes through unchanged, recorded as evidence for learning.
    expect(records(home, 'hermes').map(record => record.reason)).toEqual(['already-truncated', 'interrupted-result', 'interrupted-result', 'no-filter-match'])
  })
})

describe('Claude Code output over its limit', () => {
  // Shape from Claude Code 2.1.x: stdout cut at 30,000 characters, the whole output in persistedOutputPath.
  it('filters the whole saved output instead of the cut, and replaces Claude\'s preview only when the result is shorter', () => {
    const { cwd, output, home } = grepCase()
    const saved = join(home, 'persisted.txt')
    writeFileSync(saved, output)
    const cut = output.slice(0, Math.floor(output.length * 0.9))
    const response = { stdout: cut, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, persistedOutputPath: saved, persistedOutputSize: Buffer.byteLength(output) }
    const reply = JSON.parse(claudeHook(claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: response }), { TOKENWISE_HOME: home })!)
    const replaced = reply.hookSpecificOutput.updatedToolOutput
    expect(replaced.persistedOutputPath).toBeUndefined()
    expect(replaced.stdout.length).toBeLessThan(cut.length)
    // Built from the whole output: its last match is there, though the cut ended long before it.
    const last = output.trimEnd().split('\n').at(-1)!
    expect(cut).not.toContain(last)
    expect(replaced.stdout).toContain(last.split(':')[0])
    expect(records(home, 'claude').at(-1)).toMatchObject({ outcome: 'projected', raw: { bytes: Buffer.byteLength(output) } })
    // A saved file that is gone or of another size: Claude's own preview stays.
    for (const broken of [{ ...response, persistedOutputPath: join(home, 'gone.txt') }, { ...response, persistedOutputSize: 1 }]) {
      expect(claudeHook(claudeEvent('PostToolUse', 'grep -rn value src', { cwd, tool_response: broken }), { TOKENWISE_HOME: home })).toBeUndefined()
    }
  })
})

describe('learned rules on hook-based agents', () => {
  // Seen in a real Claude Code session: `pytest -v 2>&1 | tail -n 400` and project scripts never reached a learned rule.
  it('apply to a project\'s own command and to piped output, after the fact', () => {
    const home = temp()
    const store = new RuleStore(home)
    store.activate(store.installFiles([
      { path: 'index.json', text: JSON.stringify({ schemaVersion: 1, rules: [{ id: 'deploy-steps', file: 'rules/deploy-steps.js', transformation: 'noise-removal' }] }) },
      { path: 'rules/deploy-steps.js', text: "defineRule({ project(input, tw) { return /deploy\\.sh/.test(input.command) ? tw.keepLines(input.raw, line => !/^step \\d+ ok$/.test(line.text), n => '[' + n + ' step lines omitted]\\n') : null } })" },
    ]))
    const output = Array.from({ length: 200 }, (_, i) => `step ${i} ok`).join('\n') + '\ndeployed release 42\n'
    for (const command of ['./deploy.sh staging', './deploy.sh staging 2>&1 | tail -n 400']) {
      const response = { stdout: output, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
      const reply = JSON.parse(claudeHook(claudeEvent('PostToolUse', command, { cwd: home, tool_response: response }), { TOKENWISE_HOME: home })!)
      const shown = reply.hookSpecificOutput.updatedToolOutput.stdout as string
      expect(shown).toMatch(/^deployed release 42\n\[200 step lines omitted\]\n/u)
      expect(shown).not.toContain('step 7 ok')
    }
    const hermes = JSON.parse(hermesHook({ hook_event_name: 'transform_terminal_output', command: './deploy.sh staging', output, returncode: 0, task_id: 't', cwd: home },
      { TOKENWISE_HOME: home })!)
    expect(hermes.output).toContain('[200 step lines omitted]')
    expect(records(home, 'claude').map(record => record.rule)).toEqual(['deploy-steps', 'deploy-steps'])
  })
})

describe('what a conversation saved, at the end of a turn', () => {
  /** A conversation in which TokenWise shortened one failing pytest. */
  const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, '')
  function savedConversation(host: string, sessionId = 's1') {
    const home = temp()
    const stdout = projectOutput({ host, delivery: 'result-hook', tool: 'Bash', sessionId, callId: 'c1', command: 'pytest -v', exitCode: 1,
      interrupted: false, stdout: failingPytest, env: { TOKENWISE_HOME: home, HOME: temp() } })
    expect(stdout).toBeDefined()
    return { TOKENWISE_HOME: home, HOME: temp(), LANG: 'en_US.UTF-8' } as NodeJS.ProcessEnv
  }

  it('says it once in Claude Code, CodeBuddy and Codex, and again only when it grew', () => {
    for (const [host, run] of [['claude', claudeHook], ['codebuddy', codebuddyHook]] as const) {
      const env = savedConversation(host)
      const stop = { hook_event_name: 'Stop', session_id: 's1', stop_hook_active: false, cwd: '/w' }
      const reply = JSON.parse(run(stop, env)!)
      // The card: a small jar, what was saved, a bar. Claude Code labels the first line, so the card starts below it; both show colour.
      const card = stripAnsi(reply.systemMessage as string)
      expect(card).toMatch(new RegExp(`^${host === 'claude' ? '\\n' : ''} ▗▄▄▖\\n▗▛[●░]{2}▜▖ TokenWise · saved [\\d,]+ tokens in this conversation\\n▐[●·]{4}▌ [▰▱]{10} \\d+% off$`, 'u'))
      expect(reply.systemMessage).toContain('\x1b[')
      expect(run(stop, env)).toBeUndefined()
      expect(run({ ...stop, stop_hook_active: true }, env)).toBeUndefined()
    }
    const env = savedConversation('copilot')
    const reply = JSON.parse(copilotHook({ sessionId: 's1', stopReason: 'end_turn', stop_hook_active: false, cwd: '/w' }, env)!)
    // Copilot drops colour: none is sent.
    expect(reply).toMatchObject({ type: 'progress', message: expect.stringMatching(/^ ▗▄▄▖\n▗▛[●░]{2}▜▖ TokenWise · saved [\d,]+ tokens in this conversation\n/u) })
    expect(reply.message).not.toContain('\x1b[')
    expect(copilotHook({ sessionId: 's1', stopReason: 'end_turn', cwd: '/w' }, env)).toBeUndefined()
    // Grok prints escape codes as text and trims the message's leading whitespace: no colour, and a lid that keeps its place.
    const grok = conversationNotice('grok', 's1', savedConversation('grok'))!
    expect(grok).toMatch(/^\u2800▗▄▄▖\n▗▛[●░]{2}▜▖ TokenWise · saved [\d,]+ tokens in this conversation\n/u)
    expect(grok).not.toContain('\x1b[')
  })

  it('says once, at the end of the next turn, what a learning run just taught TokenWise, and never a rule undone since', () => {
    const env = savedConversation('claude')
    const home = env.TOKENWISE_HOME!
    const store = new RuleStore(home)
    const adopted = store.installFiles([{ path: 'index.json', text: JSON.stringify({ schemaVersion: 1, rules: [{ id: 'etl-progress', file: 'rules/etl.js' }] }) },
      { path: 'rules/etl.js', text: 'defineRule({ project(input, tw) { return null } })' }])
    store.activate(adopted)
    const status = (runId: string) => {
      mkdirSync(join(home, 'evolve'), { recursive: true })
      writeFileSync(join(home, 'evolve', 'status.json'), JSON.stringify({ schemaVersion: 1, runId, host: 'cli', learner: 'pi', pid: 999999, startedAt: '2026-11-23T00:00:00.000Z',
        phase: 'done', finishedAt: '2026-11-23T00:05:00.000Z', outcome: { result: 'adopted', adopted, rules: ['etl-progress'], changes: { added: ['etl-progress'], changed: [], removed: [] },
          generalization: { status: 'confirmed', commands: ['python3 etl.py'], heldOutCases: 3, heldOutGain: 900 } } }))
    }
    status('r-1')
    const stop = { hook_event_name: 'Stop', session_id: 's1', stop_hook_active: false, cwd: '/w' }
    const card = stripAnsi(JSON.parse(claudeHook(stop, env)!).systemMessage as string).split('\n')
    expect(card.slice(-2)).toEqual([expect.stringMatching(/^▐[●·]{4}▌ [▰▱]{10} \d+% off$/u),
      '       ✦ Just learned: output from python3 etl.py is now shorter for every agent (/tokenwise to see or undo)'])
    // Said once: not again at the end of the next turn, nor at the next start.
    expect(claudeHook(stop, env)).toBeUndefined()
    expect(conversationNotice('claude', 'other', env)).toBeUndefined()
    // Another agent hears it at the end of its next turn, alone when that conversation saved nothing more; a peek leaves it untold.
    expect(stripAnsi(conversationNotice('codex', 'quiet', env, { peek: true })!)).toContain('Just learned: output from python3 etl.py is now shorter for every agent ($tokenwise to see or undo)')
    expect(stripAnsi(conversationNotice('codex', 'quiet', env)!)).toBe('\nTokenWise ✦ Just learned: output from python3 etl.py is now shorter for every agent ($tokenwise to see or undo)')
    expect(conversationNotice('codex', 'quiet', env)).toBeUndefined()
    // Rolled back before Grok looked: Grok never hears of it.
    store.rollback()
    expect(conversationNotice('grok', 'g1', env)).toBeUndefined()
  })

  it('says once, at the end of the next turn and at the next start, that the monitor switched a learned rule off', () => {
    const env = savedConversation('claude')
    const home = env.TOKENWISE_HOME!
    const store = new RuleStore(home)
    store.activate(store.installFiles([{ path: 'index.json', text: JSON.stringify({ schemaVersion: 1, rules: [{ id: 'etl-batch-progress', file: 'rules/etl.js' }] }) },
      { path: 'rules/etl.js', text: 'defineRule({ project(input, tw) { return null } })' }]))
    expect(reviewActiveRules(home, new Map([['etl-batch-progress', { id: 'etl-batch-progress', projections: 7, savedTokens: 900, originalRecalls: 3 }]]))).toHaveLength(1)
    const stop = { hook_event_name: 'Stop', session_id: 's1', stop_hook_active: false, cwd: '/w' }
    const card = stripAnsi(JSON.parse(claudeHook(stop, env)!).systemMessage as string).split('\n')
    expect(card.at(-1)).toBe('       ✦ Switched off: rule etl-batch-progress, since the agent asked for the original 3 of 7 times it shortened output (/tokenwise to see or bring it back)')
    expect(conversationNotice('claude', 'other', env)).toBeUndefined()
    // Another agent's start says it, once; one brought back before an agent looked is no news to it.
    expect(startupNotice('codex', env)).toBe('TokenWise switched off rule etl-batch-progress, since the agent asked for the original 3 of 7 times it shortened output. See it, or bring it back, with $tokenwise.')
    expect(startupNotice('codex', env)).toBeUndefined()
    store.rollback()
    expect(conversationNotice('grok', 'g1', env)).toBeUndefined()
    expect(startupNotice('grok', env)).toBeUndefined()
  })

  it('speaks English whatever the locale, and says nothing for a conversation that saved nothing', () => {
    const env = { ...savedConversation('claude'), LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' }
    expect(stripAnsi(JSON.parse(claudeHook({ hook_event_name: 'Stop', session_id: 's1' }, env)!).systemMessage)).toMatch(/TokenWise · saved [\d,]+ tokens in this conversation\n▐[●·]{4}▌ [▰▱]{10} \d+% off$/u)
    expect(claudeHook({ hook_event_name: 'Stop', session_id: 'other' }, env)).toBeUndefined()
    // NO_COLOR is honoured.
    expect(JSON.parse(claudeHook({ hook_event_name: 'Stop', session_id: 's2' }, { ...savedConversation('claude', 's2'), NO_COLOR: '1' })!).systemMessage).not.toContain('\x1b[')
  })
})

describe('CodeBuddy\'s own Grep and Glob', () => {
  const root = '/Users/me/work/project/'
  /** CodeBuddy's transcript as it stands when PostToolUse runs: the model's own call is in it. */
  const transcript = (ids: string[]) => {
    const path = join(temp(), 'session.jsonl')
    writeFileSync(path, ids.map(id => JSON.stringify({ id: `m-${id}`, type: 'function_call', name: 'Glob', arguments: '{}', callId: id })).join('\n') + '\n')
    return path
  }
  let calls = 0
  const event = (tool: string, input: Record<string, unknown>, response: unknown, id = `call_${++calls}`, recorded = true) => ({ session_id: 'cb',
    hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input, tool_response: response, tool_use_id: id, cwd: root, generation_id: 'g1',
    transcript_path: transcript(recorded ? [`call_0`, id] : ['call_0']) })
  const paths = Array.from({ length: 40 }, (_, i) => `${root}tools/${i % 3 ? 'web/' : ''}module_${i}.py`)

  it('lays out a Glob result and files_with_matches as paths, every path kept, and journals it', () => {
    const env = { TOKENWISE_HOME: temp(), HOME: temp() }
    for (const [tool, input] of [['Glob', { pattern: '**/*.py' }], ['Grep', { pattern: 'x' }]] as const) {
      const reply = JSON.parse(codebuddyHook(event(tool, input, paths), env)!)
      const text = reply.hookSpecificOutput.updatedToolOutput as string
      expect(text.startsWith(`[paths under ${root}tools/, grouped by directory; original order retained]\n`)).toBe(true)
      for (const path of paths) expect(text).toContain(path.slice(path.lastIndexOf('/') + 1))
      expect(text.length).toBeLessThan(JSON.stringify(paths).length / 2)
    }
    expect(records(env.TOKENWISE_HOME, 'codebuddy').filter(r => r.outcome === 'projected').map(r => r.tool)).toEqual(['Glob', 'Grep'])
  })

  it('groups content-mode rows by file, and leaves count mode, other tools and other shapes alone', () => {
    const env = { TOKENWISE_HOME: temp(), HOME: temp() }
    const rows = paths.slice(0, 10).flatMap((path, i) => [`${path}:${i + 1}:def register_${i}(x: str = "a") -> None:`, `${path}:${i + 40}:    register_${i}()`])
    const text = JSON.parse(codebuddyHook(event('Grep', { pattern: 'register', output_mode: 'content', '-n': true }, rows), env)!).hookSpecificOutput.updatedToolOutput as string
    expect(text).toContain('  1:def register_0(x: str = "a") -> None:\n  40:    register_0()\n')
    expect(codebuddyHook(event('Grep', { pattern: 'x', output_mode: 'count' }, paths.map(p => `${p}:3`)), env)).toBeUndefined()
    expect(codebuddyHook(event('Read', { file_path: paths[0] }, paths), env)).toBeUndefined()
    expect(codebuddyHook(event('Glob', { pattern: '*' }, 'not a list'), env)).toBeUndefined()
  })

  it('leaves alone a call from code the model wrote (CodeBuddy\'s REPL), which the transcript does not list as the model\'s', () => {
    const env = { TOKENWISE_HOME: temp(), HOME: temp() }
    expect(codebuddyHook(event('Glob', { pattern: '**/*.py' }, paths, '01a1e200-46d7-7d80-8e2e-a60e37a6a6e6', false), env)).toBeUndefined()
    expect(codebuddyHook({ ...event('Glob', { pattern: '**/*.py' }, paths), transcript_path: join(temp(), 'missing.jsonl') }, env)).toBeUndefined()
    expect(codebuddyHook(event('Glob', { pattern: '**/*.py' }, paths), env)).toBeDefined()
  })
})

describe('Output of a background command, read later', () => {
  const tasks = '/private/tmp/claude-501/-w/cc-session/tasks'

  it('Claude Code: a finished task read whole (Read or cat) is filtered as the command that started it', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    // Started in the background: nothing to filter yet, but the command is remembered under the task.
    const start = claudeEvent('PostToolUse', 'python3 -m pytest -v', { tool_input: { command: 'python3 -m pytest -v', run_in_background: true },
      tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'b0abc1234' } })
    expect(claudeHook(start, env)).toBeUndefined()
    const content = `${failingPytest}\n[exited with code 1]\n`
    const lines = content.split('\n').length
    const read = (file: Record<string, unknown>, extra: Record<string, unknown> = {}, path = `${tasks}/b0abc1234.output`) => claudeHook({ ...claudeEvent('PostToolUse', ''),
      tool_name: 'Read', tool_input: { file_path: path, ...extra }, tool_use_id: 'toolu_02',
      tool_response: { type: 'text', file: { filePath: path, content, numLines: lines, startLine: 1, totalLines: lines, ...file } } }, env)
    const reply = JSON.parse(read({})!).hookSpecificOutput.updatedToolOutput
    expect(reply.type).toBe('text')
    expect(reply.file.content.length).toBeLessThan(content.length / 4)
    expect(reply.file.content).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(reply.file.content).toMatch(/\n\[exited with code 1\]\n$/u)
    expect(reply.file.numLines).toBe(reply.file.content.split('\n').length)
    expect(reply.file.totalLines).toBe(reply.file.numLines)
    // `cat` of the same file.
    const cat = claudeEvent('PostToolUse', `cat ${tasks}/b0abc1234.output`, { tool_response: { stdout: content, stderr: '', interrupted: false, isImage: false } })
    expect(JSON.parse(claudeHook(cat, env)!).hookSpecificOutput.updatedToolOutput.stdout).toBe(reply.file.content)
    expect(records(home, 'claude')).toMatchObject([
      { command: 'python3 -m pytest -v', exitCode: 1, tool: 'Bash', callId: 'toolu_02', outcome: 'projected', filter: 'pytest' },
      { command: 'python3 -m pytest -v', outcome: 'projected' }])
    // Still running, killed, read in part, a task never seen start, another conversation's task: left alone.
    expect(read({ content: failingPytest })).toBeUndefined()
    expect(read({ content: `${failingPytest}\n[killed]\n` })).toBeUndefined()
    expect(read({}, { offset: 1, limit: 2000 })).toBeUndefined()
    expect(read({ numLines: 40 })).toBeUndefined()
    expect(read({}, {}, `${tasks}/b0zzz9999.output`)).toBeUndefined()
    expect(read({}, {}, '/w/notes/tasks.output')).toBeUndefined()
    expect(claudeHook({ ...JSON.parse(JSON.stringify(cat)), session_id: 'other' }, env)).toBeUndefined()
  })

  it('CodeBuddy: TaskOutput of a finished command, read from its start, has its stdout filtered and nothing else changed', () => {
    const env = { TOKENWISE_HOME: temp() }
    const notice = 'Background command \\"python3 -m pytest -v\\" failed with exit code 1\\nUse the TaskOutput tool with task_id=\\"Ab12Cd\\" to retrieve unread output'
    const transcript = (withNotice: boolean) => {
      const path = join(temp(), 'session.jsonl')
      writeFileSync(path, [JSON.stringify({ type: 'function_call', name: 'TaskOutput', arguments: '{}', callId: 'call_t1' }),
        ...withNotice ? [`{"type":"message","role":"user","content":[{"type":"input_text","text":"${notice}"}]}`] : []].join('\n') + '\n')
      return path
    }
    const output = (status: string, body: string, label = `full snapshot; chars=0-${body.length}; caught_up=true; more_expected=false`, header = '') => [
      'Shell ID: Ab12Cd', 'Command: python3 -m pytest -v', `Status: ${status}`, ...header ? [header] : [], 'Duration: 3s', 'Timestamp: 2026-11-16T09:00:00.000Z', '',
      `Stdout (${label}):`, body, '', 'Stderr (full snapshot; chars=0-0; caught_up=true; more_expected=false):', '(no output)'].join('\n')
    const event = (result: string, withNotice = true, input: Record<string, unknown> = { task_id: 'Ab12Cd', full: true }) => ({ session_id: 'cb',
      hook_event_name: 'PostToolUse', tool_name: 'TaskOutput', tool_input: input, tool_response: result, tool_use_id: 'call_t1', cwd: '/w',
      generation_id: 'g1', transcript_path: transcript(withNotice) })
    const failed = output('failed', failingPytest)
    const text = JSON.parse(codebuddyHook(event(failed), env)!).hookSpecificOutput.updatedToolOutput as string
    expect(text.length).toBeLessThan(failed.length / 4)
    expect(text.startsWith(failed.slice(0, failed.indexOf('Stdout (') + `Stdout (full snapshot; chars=0-${failingPytest.length}; caught_up=true; more_expected=false):\n`.length))).toBe(true)
    expect(text).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(text.endsWith('\n\nStderr (full snapshot; chars=0-0; caught_up=true; more_expected=false):\n(no output)')).toBe(true)
    expect(records(env.TOKENWISE_HOME, 'codebuddy')).toMatchObject([{ tool: 'TaskOutput', command: 'python3 -m pytest -v', exitCode: 1, streams: 'separate', outcome: 'projected' }])
    // A completed one is exit 0 (its pytest output must then say so, or the filter declines).
    const passing = failingPytest.replace(/FAILED/gu, 'PASSED')
    expect(codebuddyHook(event(output('completed', passing), false), env)).toBeUndefined()
    // A failure read before CodeBuddy sent its notice (the model waited with TaskOutput itself) is read as exit 1.
    expect(JSON.parse(codebuddyHook(event(failed, false), env)!).hookSpecificOutput.updatedToolOutput).toBe(text)
    expect(records(env.TOKENWISE_HOME, 'codebuddy').at(-1)).toMatchObject({ exitCode: 1, outcome: 'projected' })
    // Left alone: a running task, a read that does not start at 0, a cut or filtered read, an exit status CodeBuddy
    // did not capture, a regex-filtered call, TokenWise's own output.
    expect(codebuddyHook(event(output('running', failingPytest, `delta; chars=0-${failingPytest.length}; caught_up=true; more_expected=true`)), env)).toBeUndefined()
    expect(codebuddyHook(event(output('failed', failingPytest, `delta; chars=40-${40 + failingPytest.length}; caught_up=true; more_expected=false`)), env)).toBeUndefined()
    expect(codebuddyHook(event(output('failed', failingPytest, `full snapshot; chars=0-${failingPytest.length}; caught_up=true; more_expected=false; omitted=900`)), env)).toBeUndefined()
    expect(codebuddyHook(event(output('completed', passing, undefined, 'Exit code: unknown. The process has ended; successful execution is not confirmed.')), env)).toBeUndefined()
    expect(codebuddyHook(event(failed, true, { task_id: 'Ab12Cd', filter: 'FAIL' }), env)).toBeUndefined()
  })

  it('Grok: a finished command\'s whole output in get_command_or_subagent_output is filtered, the rest of the result kept', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const log = join(temp(), 'terminal', 'call-d75de844-39.log')
    mkdirSync(join(log, '..'), { recursive: true })
    writeFileSync(log, failingPytest)
    const task = { task_id: 'call-d75de844-39', command: 'python3 -m pytest -v', status: 'completed', exit_code: 1, started: 'a', ended: 'b', duration_secs: 0.4,
      output: failingPytest, output_file: log, truncated: false, truncation_hint: null, raw_output_bytes: Buffer.byteLength(failingPytest) }
    const event = (result: unknown, extra: Record<string, unknown> = {}) => ({ hook_event_name: 'PostToolUse', hookEventName: 'post_tool_use', session_id: 'gk-1',
      tool_name: 'get_command_or_subagent_output', tool_input: { task_ids: [task.task_id] }, tool_use_id: 'call_r1', toolResult: result, cwd: '/w', ...extra })
    const reply = JSON.parse(grokHook(event({ type: 'TaskOutput', Result: task }), env)!).hookSpecificOutput.updatedToolOutput
    expect(reply.type).toBe('TaskOutput')
    expect({ ...reply.Result, output: 'x' }).toEqual({ ...task, output: 'x' })
    expect(reply.Result.output.length).toBeLessThan(failingPytest.length / 4)
    expect(reply.Result.output).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(records(home, 'grok')).toMatchObject([{ tool: 'get_command_or_subagent_output', command: 'python3 -m pytest -v', exitCode: 1, outcome: 'projected' }])
    // Left alone: running, timed out, cut, not all its bytes, not what its log holds, a monitor, a log elsewhere, a result Grok sent as text.
    for (const changed of [{ status: 'running', exit_code: null }, { status: 'timed_out' }, { truncated: true }, { raw_output_bytes: 10 },
      { output: failingPytest.replace('PASSED', 'passed') }, { command: '[monitor] Watch the tests' }, { output_file: join(temp(), 'monitor-call-1.log') }]) {
      expect(grokHook(event({ type: 'TaskOutput', Result: { ...task, ...changed } }), env), JSON.stringify(changed)).toBeUndefined()
    }
    expect(grokHook(event({ type: 'MultiResult', results: [] }), env)).toBeUndefined()
    expect(grokHook(event('=== Task x ===', { toolResultTruncated: true }), env)).toBeUndefined()
  })

  it('Copilot: a read_bash of a finished shell is filtered as the command bash started there, status line kept', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const event = (tool: string, args: Record<string, unknown>, text: string, sessionId = 'cp-1') => ({ sessionId, timestamp: 1, cwd: '/w', toolName: tool,
      toolArgs: args, toolCallId: 'tc-2', toolResult: { resultType: 'success', textResultForLlm: text } })
    // Started in the background: nothing to filter, the shell's command remembered.
    expect(copilotHook(event('bash', { command: 'python3 -m pytest -v', mode: 'async' }, '<command started in background with shellId: 7>'), env)).toBeUndefined()
    const done = `${failingPytest}\n<shellId: 7 completed with exit code 1>`
    const text = JSON.parse(copilotHook(event('read_bash', { shellId: '7', delay: 10 }, done), env)!).modifiedResult.textResultForLlm as string
    expect(text.length).toBeLessThan(done.length / 4)
    expect(text.endsWith('\n<shellId: 7 completed with exit code 1>')).toBe(true)
    expect(records(home, 'copilot')).toMatchObject([{ tool: 'read_bash', command: 'python3 -m pytest -v', exitCode: 1, outcome: 'projected' }])
    // A detached shell's read keeps its `Output:` lead.
    expect(copilotHook(event('bash', { command: 'python3 -m pytest -v', detach: true }, '<command started in detached background with shellId: d1>'), env)).toBeUndefined()
    const detached = JSON.parse(copilotHook(event('read_bash', { shellId: 'd1', delay: 5 }, `Output:\n${failingPytest}\n<detached command with shellId: d1 completed with exit code 1>`), env)!)
    expect(detached.modifiedResult.textResultForLlm.startsWith('Output:\n')).toBe(true)
    // A command still running when bash returned is remembered too.
    expect(copilotHook(event('bash', { command: 'python3 -m pytest -v' }, 'tests/a.py::t PASSED\n<command with shellId: 9 is still running after 30 seconds. The command is still running.>'), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '9', delay: 5 }, `${failingPytest}\n<shellId: 9 completed with exit code 1>`), env)).toBeDefined()
    // Left alone: still running, another shell's status, an empty later read, a shell never seen start, another conversation, saved to a file.
    expect(copilotHook(event('read_bash', { shellId: '7', delay: 5 }, `${failingPytest}\n<command with shellId: 7 is still running after 5 seconds.>`), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '8', delay: 5 }, done), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '7', delay: 5 }, '\n<shellId: 7 completed with exit code 1>'), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '5', delay: 5 }, `${failingPytest}\n<shellId: 5 completed with exit code 1>`), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '7', delay: 5 }, done, 'cp-other'), env)).toBeUndefined()
    expect(copilotHook(event('read_bash', { shellId: '7', delay: 5 }, `Output too large to read at once (40 KB). Saved to: /tmp/x\n<shellId: 7 completed with exit code 1>`), env)).toBeUndefined()
  })

  it('Copilot: a read_bash Copilot compacted itself is filtered from the original it kept, when that is shorter', () => {
    const home = temp()
    const tmp = temp()
    const original = join(tmp, 'original-output-1794844690409-2fc82fd831a24486aaa4d2a3ebbfb51a.txt')
    writeFileSync(original, failingPytest)
    const env = { TOKENWISE_HOME: home, TMPDIR: tmp }
    const event = (tool: string, args: Record<string, unknown>, text: string) => ({ sessionId: 'cp-2', timestamp: 1, cwd: '/w', toolName: tool,
      toolArgs: args, toolCallId: 'tc-3', toolResult: { resultType: 'success', textResultForLlm: text } })
    expect(copilotHook(event('bash', { command: 'python3 -m pytest -v', mode: 'async' }, '<command started in background with shellId: 4>'), env)).toBeUndefined()
    const header = `Shell output was automatically compacted. Compacted output below. Original at ${original}; only use if exact omitted lines are needed.\n\n`
    const text = JSON.parse(copilotHook(event('read_bash', { shellId: '4', delay: 10 }, `${header}${'x\n'.repeat(2000)}\n<shellId: 4 completed with exit code 1>`), env)!).modifiedResult.textResultForLlm as string
    expect(text).toContain("E       AssertionError: assert '1.10.0' > '1.9.0'")
    expect(text).not.toContain('Shell output was automatically compacted')
    expect(text.endsWith('\n<shellId: 4 completed with exit code 1>')).toBe(true)
    // Copilot's own version is already shorter: it stays.
    expect(copilotHook(event('read_bash', { shellId: '4', delay: 10 }, `${header}short\n<shellId: 4 completed with exit code 1>`), env)).toBeUndefined()
    expect(records(home, 'copilot').map(record => [record.tool, record.outcome, record.reason])).toEqual([['read_bash', 'projected', undefined], ['read_bash', 'passed', 'over-host-inline-limit']])
  })

  it('Hermes: only the plugin\'s process_output is a background process\'s output; the tails Hermes also hands over are left alone', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const event = (name: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: name, command: 'python3 -m pytest -v', output: failingPytest,
      returncode: 1, session_id: 'hm-1', tool_call_id: 'call_7', ...extra })
    expect(hermesHook(event('transform_terminal_output', { env_type: '' }), env)).toBeUndefined()
    const projected = JSON.parse(hermesHook(event('process_output'), env)!).output as string
    expect(projected.length).toBeLessThan(failingPytest.length / 4)
    expect(records(home, 'hermes')).toMatchObject([{ tool: 'process_manage', sessionId: 'hm-1', callId: 'call_7', exitCode: 1, outcome: 'projected' }])
  })
})

describe('Every tool through TokenWise: a file read again, unchanged', () => {
  const content = Array.from({ length: 80 }, (_, i) => `export const value${i} = ${i}`).join('\n')

  it('Claude Code: a repeat of a read still in the transcript is a note once; compaction, clearing, a change or a subagent get the text', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const transcript = join(temp(), 'session.jsonl')
    const rows: string[] = []
    const write = () => writeFileSync(transcript, rows.join('\n') + '\n')
    const result = (id: string, body: string) => rows.push(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: body }] } }))
    let n = 0
    const read = (body = content, extra: Record<string, unknown> = {}) => {
      const id = `toolu_r${++n}`
      write()
      const reply = claudeHook({ ...claudeEvent('PostToolUse', ''), tool_name: 'Read', tool_use_id: id, transcript_path: transcript, tool_input: { file_path: '/w/a.ts' },
        tool_response: { type: 'text', file: { filePath: '/w/a.ts', content: body, numLines: 80, startLine: 1, totalLines: 80 } }, ...extra }, env)
      result(id, reply ? '1\t[TokenWise note]' : body)
      return reply ? JSON.parse(reply).hookSpecificOutput.updatedToolOutput : undefined
    }
    expect(read()).toBeUndefined() // r1: whole
    const note = read() // r2: repeats r1
    expect(note.file).toEqual({ filePath: '/w/a.ts', content: expect.stringMatching(/^\[TokenWise: \/w\/a\.ts is unchanged since you read it earlier/u), numLines: 1, startLine: 1, totalLines: 80 })
    expect(read()).toBeUndefined() // r3: asked again right after the note
    rows.push(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }))
    expect(read()).toBeUndefined() // r4: r3 was compacted away
    rows.push(JSON.stringify({ type: 'assistant', message: { context_management: { applied_edits: [{ type: 'clear_tool_uses_20250919', cleared_tool_uses: 3 }] } } }))
    expect(read()).toBeUndefined() // r5: tool results were cleared after r4
    expect(read()).toBeDefined() // r6: repeats r5, nothing taken away since
    expect(read(`${content}\n// changed`)).toBeUndefined() // r7: the file changed
    expect(read(`${content}\n// changed`, { agent_id: 'sub-1' })).toBeUndefined() // a subagent: its own context
    expect(read(`${content}\n// changed`, { agent_id: 'sub-1' })).toBeUndefined()
    expect(records(home, 'claude').filter(record => record.tool === 'Read').map(record => record.outcome))
      .toEqual(['passed', 'projected', 'passed', 'passed', 'passed', 'projected', 'passed', 'passed', 'passed'])
  })

  it('Claude Code: other tools\' text is journaled unchanged; TokenWise\'s own recall is not counted', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const event = (tool: string, response: unknown) => ({ ...claudeEvent('PostToolUse', ''), tool_name: tool, tool_input: { url: 'https://example.com' }, tool_response: response })
    expect(claudeHook(event('WebFetch', { bytes: 9, code: 200, codeText: 'OK', result: 'page text', durationMs: 5, url: 'https://example.com' }), env)).toBeUndefined()
    expect(claudeHook(event('mcp__docs__search', [{ type: 'text', text: 'found it' }]), env)).toBeUndefined()
    expect(claudeHook(event('mcp__plugin_tokenwise_tokenwise__tokenwise_recall', [{ type: 'text', text: 'the original' }]), env)).toBeUndefined()
    expect(claudeHook(event('Edit', null), env)).toBeUndefined()
    expect(records(home, 'claude').map(record => [record.tool, record.outcome])).toEqual([['WebFetch', 'passed'], ['mcp__docs__search', 'passed']])
  })

  it('CodeBuddy: a repeat Read of one still in the transcript is a note once; a compaction gives the text again', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const numbered = content.split('\n').map((line, i) => `${String(i + 1).padStart(4)}→${line}`).join('\n')
    const transcript = join(temp(), 'session.jsonl')
    const rows: string[] = []
    let n = 0
    const read = (extra: Record<string, unknown> = {}) => {
      const id = `call_r${++n}`
      rows.push(JSON.stringify({ type: 'function_call', name: 'Read', arguments: '{}', callId: id }))
      writeFileSync(transcript, rows.join('\n') + '\n')
      const reply = codebuddyHook({ session_id: 'cb', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/w/a.ts' }, tool_response: numbered,
        tool_use_id: id, cwd: '/w', generation_id: 'g1', transcript_path: transcript, ...extra }, env)
      // CodeBuddy's screen copy (providerData) of a long read is a saved-to-file preview; the model's copy is `output.text`.
      rows.push(JSON.stringify({ type: 'function_call_result', name: 'Read', callId: id, status: 'completed', output: { type: 'text', text: reply ? 'note' : numbered },
        providerData: { toolResult: { content: '<persisted-output>\nOutput too large (12.0KB). Full output saved to: /x' } } }))
      return reply ? JSON.parse(reply).hookSpecificOutput.updatedToolOutput as string : undefined
    }
    expect(read()).toBeUndefined()
    expect(read()).toMatch(/^\[TokenWise: \/w\/a\.ts is unchanged/u)
    expect(read()).toBeUndefined()
    rows.push(JSON.stringify({ type: 'message', role: 'user', providerData: { agent: 'compact', isSummary: true } }))
    expect(read()).toBeUndefined()
    expect(read()).toBeDefined()
    expect(read({ agent_id: 'sub-1' })).toBeUndefined()
    expect(read({ agent_id: 'sub-1' })).toBeUndefined()
  })
})

describe('Every tool through TokenWise: Grok and Copilot reads', () => {
  const content = Array.from({ length: 80 }, (_, i) => `${i + 1}→export const value${i} = ${i}`).join('\n')

  it('Grok: a repeat read_file of one still in chat_history is a note; three prompts later, a compaction, or a subagent get the text', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    const session = temp()
    const rows: unknown[] = [{ type: 'user', content: [{ type: 'text', text: 'q' }], prompt_index: 0 }]
    let n = 0
    const read = (extra: Record<string, unknown> = {}) => {
      const id = `call-r${++n}`
      rows.push({ type: 'assistant', content: '', tool_calls: [{ id, name: 'read_file', arguments: '{}' }] })
      writeFileSync(join(session, 'chat_history.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      const reply = grokHook({ hook_event_name: 'PostToolUse', hookEventName: 'post_tool_use', session_id: 'gk-2', tool_name: 'read_file', tool_use_id: id,
        transcript_path: join(session, 'updates.jsonl'), tool_input: { target_file: 'a.ts' }, cwd: '/w',
        toolResult: { type: 'ReadFile', FileContent: { content, content_concise: content, absolute_path: '/w/a.ts', offset: null, raw_output: 'x', total_lines: 80 } }, ...extra }, env)
      const note = reply ? JSON.parse(reply).hookSpecificOutput.updatedToolOutput as string : undefined
      rows.push({ type: 'tool_result', tool_call_id: id, content: note ?? content })
      return note
    }
    const prompt = (i: number) => rows.push({ type: 'user', content: [{ type: 'text', text: 'next' }], prompt_index: i })
    expect(read()).toBeUndefined()
    expect(read()).toMatch(/^\[TokenWise: \/w\/a\.ts is unchanged/u)
    expect(read()).toBeUndefined()
    prompt(1); prompt(2)
    expect(read()).toBeDefined() // two prompts since: Grok has not trimmed it
    expect(read()).toBeUndefined()
    prompt(3); prompt(4); prompt(5)
    expect(read()).toBeUndefined() // three prompts since: Grok may have trimmed it
    rows.splice(0, rows.length, { type: 'user', content: [{ type: 'text', text: 'summary' }], prompt_index: 6 }) // a compaction rewrote the history
    expect(read()).toBeUndefined()
    expect(read({ subagentType: 'explore' })).toBeUndefined()
    expect(read({ subagentType: 'explore' })).toBeUndefined()
  })

  it('Copilot: a repeat view of one still in the session events is a note; old, compacted or a subagent\'s get the text', () => {
    const home = temp()
    const copilotHome = temp()
    const env = { TOKENWISE_HOME: home, COPILOT_HOME: copilotHome }
    mkdirSync(join(copilotHome, 'session-state', 'cp-3'), { recursive: true })
    const events: unknown[] = []
    let n = 0, clock = Date.now()
    const view = (extra: { parent?: string; age?: number; sessionId?: string } = {}) => {
      const id = `call_v${++n}`
      events.push({ type: 'assistant.message', timestamp: new Date(clock).toISOString(), data: { toolRequests: [{ toolCallId: id, name: 'view' }] } })
      writeFileSync(join(copilotHome, 'session-state', 'cp-3', 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
      const reply = copilotHook({ sessionId: extra.sessionId ?? 'cp-3', timestamp: clock, cwd: '/w', toolName: 'view', toolArgs: { path: '/w/a.ts' }, toolCallId: id,
        toolResult: { resultType: 'success', textResultForLlm: content } }, env)
      const note = reply ? JSON.parse(reply).modifiedResult.textResultForLlm as string : undefined
      events.push({ type: 'tool.execution_complete', timestamp: new Date(clock - (extra.age ?? 0)).toISOString(),
        data: { toolCallId: id, success: true, result: { content: note ?? content }, ...extra.parent ? { parentToolCallId: extra.parent } : {} } })
      return note
    }
    expect(view()).toBeUndefined()
    expect(view()).toMatch(/^\[TokenWise: \/w\/a\.ts is unchanged/u)
    expect(view({ age: 10 * 60_000 })).toBeUndefined() // the note's next read: whole, and recorded as ten minutes old
    expect(view()).toBeUndefined() // its earlier copy is too old to count on
    events.push({ type: 'session.compaction_complete', timestamp: new Date(clock).toISOString(), data: {} })
    expect(view()).toBeUndefined()
    expect(view()).toBeDefined() // nothing taken away since the one before
    // An earlier copy a subagent made (its events carry the parent's call) is not in this conversation's context.
    expect(view({ parent: 'call_task' })).toBeUndefined()
    expect(view()).toBeUndefined()
    // A subagent's own session has no events of its own: never a repeat.
    expect(view({ sessionId: 'cp-sub' })).toBeUndefined()
    expect(view({ sessionId: 'cp-sub' })).toBeUndefined()
  })
})

describe('Every tool through TokenWise: other tools journaled', () => {
  it('Copilot journals any other tool\'s text, and Grok its list_dir listing, unchanged', () => {
    const home = temp()
    const env = { TOKENWISE_HOME: home }
    expect(copilotHook({ sessionId: 'cp-4', timestamp: 1, cwd: '/w', toolName: 'web_fetch', toolArgs: { url: 'https://example.com' }, toolCallId: 'f1',
      toolResult: { resultType: 'success', textResultForLlm: 'page text' } }, env)).toBeUndefined()
    expect(grokHook({ hook_event_name: 'PostToolUse', hookEventName: 'post_tool_use', session_id: 'gk-4', tool_name: 'list_dir', tool_use_id: 'l1', tool_input: { target_directory: '.' },
      toolResult: { type: 'ListDir', Content: { content: '- /w/\n  - a.ts', absolute_root_path: '/w' } } }, env)).toBeUndefined()
    expect([...records(home, 'copilot'), ...records(home, 'grok')].map(record => [record.host, record.tool, record.outcome]))
      .toEqual([['copilot', 'web_fetch', 'passed'], ['grok', 'list_dir', 'passed']])
  })
})
