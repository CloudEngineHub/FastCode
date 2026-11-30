import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createPolicy, decideShellProjection, expandVariables, instrumentScript, mayProject, projectStaticFilter, scriptSteps, splitMarks, stepPrint, stepVariables } from '../src/index.ts'
import type { ScriptStep, StepOutput } from '../src/index.ts'

const corpus = JSON.parse(readFileSync(new URL('../../../conformance/economy/corpus.json', import.meta.url), 'utf8')) as {
  cases: { id: string; command: string; stdout: string; exitCode: number }[]
}
const sample = (id: string) => corpus.cases.find(item => item.id === id)!
const status = sample('captured/07-git-status')
const make = sample('captured/make/w-nothing-to-do')
const pytest = sample('captured/11-pytest')
const listing = sample('captured/05-ls-listing')
const alone = (item: { command: string; stdout: string; exitCode: number }) =>
  projectStaticFilter({ command: item.command, stdout: item.stdout, exitCode: item.exitCode })!.text
const policy = createPolicy()
const decide = (command: string, text: string, exitCode: number, extra: { steps?: StepOutput[]; stderr?: true } = {}) =>
  decideShellProjection({ command, exitCode, rendered: text, stdout: { start: 0, text },
    ...extra.steps ? { steps: extra.steps } : {}, ...extra.stderr ? { stderr: { start: text.length, text: '' } } : {} }, { policy })
const steps = (script: string) => scriptSteps(script)!.map(step => ({ text: step.stages.map(stage => stage.text), next: step.next }))
const print = (script: string, merged = true) => stepPrint(scriptSteps(script)![0] as ScriptStep, merged)

describe('script steps', () => {
  it('splits at &&, ||, ; and newlines outside quotes and substitutions', () => {
    expect(steps('cd /a && git log -5 || echo "a; b && c"; git status\nls $(echo x; echo y) | head -3')).toEqual([
      { text: ['cd /a'], next: '&&' }, { text: ['git log -5'], next: '||' }, { text: ['echo "a; b && c"'], next: ';' },
      { text: ['git status'], next: ';' }, { text: ['ls $(echo x; echo y)', 'head -3'] },
    ])
    expect(steps('git status # what changed\n\n# then\nmake &&\n  make test;')).toEqual([
      { text: ['git status'], next: ';' }, { text: ['make'], next: '&&' }, { text: ['make test'] },
    ])
  })

  it('reads nothing it cannot split by its text alone', () => {
    for (const script of ['cat <<EOF\nx\nEOF', '(cd a && make)', '{ make; }', 'for f in *; do cat $f; done', 'if true; then make; fi',
      'sleep 1 &', 'make |& tee log', 'echo $((1+2))', 'f() { make; }', '! make', 'make &&', 'echo "open']) {
      expect(scriptSteps(script), script).toBeUndefined()
    }
  })

  it('knows the steps that print nothing when they succeed, and the literal lines', () => {
    for (const quiet of ['cd packages/core', 'export A=1 B', 'set -euo pipefail', 'mkdir -p out/x', 'A=1', 'make >/dev/null 2>&1', 'make &>/dev/null', 'test -f x']) {
      expect(print(quiet).kind, quiet).toBe('quiet')
    }
    expect(print('make 2>/dev/null').kind).toBe('output')
    expect(print('make > log', false).kind).toBe('quiet')
    expect(print('make > log', true).kind).toBe('output')
    expect(print('echo "=== git log ==="')).toEqual({ kind: 'literal', text: '=== git log ===\n' })
    expect(print("printf '\\n--- %s ---\\n' status")).toEqual({ kind: 'literal', text: '\n--- status ---\n' })
    // Shells disagree on these, or expand them: no literal.
    for (const other of ['echo -n x', 'echo -e "a"', 'echo -', 'echo "a\\nb"', 'echo ===', 'echo $HOME', 'echo *', 'echo ~']) {
      expect(print(other).kind, other).toBe('output')
    }
  })

  it('reads an echo of exit statuses, and pwd, as one line it can find', () => {
    expect(print('echo "EXIT_CODE=${PIPESTATUS[0]:-${pipestatus[1]}}"')).toEqual({ kind: 'line', pattern: 'EXIT_CODE=\\d*' })
    expect(print('echo exit $?')).toEqual({ kind: 'line', pattern: 'exit \\d*' })
    expect(print('echo "rc: $? (${PIPESTATUS[1]})"')).toEqual({ kind: 'line', pattern: 'rc: \\d* \\(\\d*\\)' })
    expect(print('pwd')).toEqual({ kind: 'line', pattern: '/[^\\n]*' })
    // Other expansions, options and redirections: unknown output.
    for (const other of ['echo "EXIT=$(date)"', 'echo "$HOME $?"', 'echo -n $?', 'echo $? > status', 'echo `x` $?']) {
      expect(print(other).kind, other).toBe('output')
    }
  })

  it('reads a pipeline as its first stage only when the rest shows the start unchanged', () => {
    expect(print('git log | head -n 20')).toEqual({ kind: 'output', commands: ['git log | head -n 20', 'git log'] })
    expect(print('git log | cat')).toEqual({ kind: 'output', commands: ['git log | cat', 'git log'] })
    expect(print('pytest 2>&1 | tail -n 5')).toEqual({ kind: 'output', commands: ['pytest 2>&1 | tail -n 5'] })
    expect(print('git log | grep fix')).toEqual({ kind: 'output', commands: ['git log | grep fix'] })
  })
})

describe('variables earlier steps set', () => {
  const known = (script: string) => stepVariables(scriptSteps(script)!).map(map => Object.fromEntries(map))

  it('knows plain values a step can rely on', () => {
    expect(known("S=/tmp/run; export M=src/module-2 && ls $S; grep x $M")).toEqual([{}, { S: '/tmp/run' }, { S: '/tmp/run', M: 'src/module-2' },
      { S: '/tmp/run', M: 'src/module-2' }])
    expect(known("S='/tmp/a'\nls $S | head -3\ngrep x $S")[2]).toEqual({ S: '/tmp/a' })
  })

  it('forgets what a step may not have set, or may have changed', () => {
    // After `||` or `&&` and then `;`, the setting may not have run.
    expect(known('make || S=/a; ls $S')[2]).toEqual({})
    expect(known('cd x && S=/a; ls $S')[2]).toEqual({})
    expect(known('cd x && S=/a && ls $S')[2]).toEqual({ S: '/a' })
    // Values that are not one plain word, or set some other way.
    for (const script of ['S="/a b"; ls $S', 'S=$(pwd); ls $S', 'S=~/x; ls $S', 'S=/a*; ls $S', 'S=/a; S=$(pwd); ls $S',
      'S=/a; read S; ls $S', 'S=/a; source env.sh; ls $S', 'S=/a; echo x | read S; ls $S', 'S=/a; export S="$B"; ls $S']) {
      expect(known(script).at(-1), script).toEqual({})
    }
  })

  it('expands only what it knows, outside single quotes and escapes', () => {
    const vars = new Map([['S', '/tmp/run']])
    expect(expandVariables(`grep -rn x $S "\${S}/a" '$S' \\$S $SS $T`, vars)).toBe(`grep -rn x /tmp/run "/tmp/run/a" '$S' \\$S $SS $T`)
  })

  it('filters a step that reads a variable an earlier step set', () => {
    const dir = listing.command.split(' ').at(-1)!
    const script = `D=${dir}; ${listing.command.replace(dir, '$D')}`
    expect(mayProject(script)).toBe(true)
    const decision = decide(script, listing.stdout, 0)
    expect(decision).toMatchObject({ kind: 'project', parts: 1 })
    expect(decision.kind === 'project' && decision.text).toBe(alone(listing))
    // `cd $D` prints nothing either: the listing after it is found and filtered.
    const listed = decide(`D=${dir}; cd $D && echo "== files" && ${listing.command}`, `== files\n${listing.stdout}`, 0)
    expect(listed.kind === 'project' && listed.text).toBe(`== files\n${alone(listing)}`)
    // A value it does not know leaves the step as it is.
    expect(decide(`D=$(pwd); ${listing.command.replace(dir, '$D')}`, listing.stdout, 0).kind).toBe('pass')
  })
})

describe('compound commands, found in the output', () => {
  it('filters each step between literal separators by its own filter', () => {
    const script = `echo "=== status ==="; ${make.command} && echo "=== next ===" && ${status.command}`
    const text = `=== status ===\n${make.stdout}=== next ===\n${status.stdout}`
    const decision = decide(script, text, 0)
    expect(decision).toMatchObject({ kind: 'project', parts: 2 })
    // The `make` step follows `;`, so its status is not known, but `make -w`'s filter answers the same either way.
    expect(decision.kind === 'project' && decision.text).toBe(`=== status ===\n${alone(make)}=== next ===\n${alone(status)}`)
    expect(mayProject(script)).toBe(true)
  })

  it('keeps a step whose filter needs an exit status the output does not show', () => {
    // `git status` after `;` may have failed; its filter reads only successful runs.
    const script = `${status.command}; echo "=== then ==="; ${make.command}`
    const text = `${status.stdout}=== then ===\n${make.stdout}`
    const decision = decide(script, text, 0)
    expect(decision.kind === 'project' && decision.text).toBe(`${status.stdout}=== then ===\n${alone(make)}`)
    // Joined by `&&`, the separator printed, so git status succeeded.
    const joined = decide(`${status.command} && echo "=== then ===" && ${make.command}`, text, 0)
    expect(joined.kind === 'project' && joined.text).toBe(`${alone(status)}=== then ===\n${alone(make)}`)
  })

  it('passes when a separator also appears in a step, or two steps share a part', () => {
    const copied = `${status.stdout}=== then ===\n${make.stdout}=== then ===\n`
    expect(decide(`${status.command} && echo "=== then ===" && ${make.command}`, copied, 0)).toMatchObject({ kind: 'pass', matchDetail: 'compound-output-unrecognized' })
    expect(decide(`${status.command} && ${make.command}`, status.stdout + make.stdout, 0)).toMatchObject({ kind: 'pass', matchDetail: 'compound-output-unrecognized' })
  })

  it('gives the failing step the script status when the separators after it are missing', () => {
    const script = `echo "=== tests ===" && ${pytest.command} && echo "=== status ===" && ${status.command}`
    const text = `=== tests ===\n${pytest.stdout}`
    const decision = decide(script, text, 1)
    expect(decision.kind === 'project' && decision.text).toBe(`=== tests ===\n${alone(pytest)}`)
    // After a success nothing may be missing.
    expect(decide(script, text, 0).kind).toBe('pass')
  })

  it('finds a final separator whose newline the host trimmed', () => {
    const script = `export CI=1 && mkdir -p out && ${make.command} && echo "---- done ----"`
    const decision = decide(script, `${make.stdout}---- done ----`, 0)
    expect(decision.kind === 'project' && decision.text).toBe(`${alone(make)}---- done ----`)
    // Only at the very end, and only the last separator.
    expect(decide(`${make.command} && echo "-- a" && ${status.command}`, `${make.stdout}-- a${status.stdout}`, 0).kind).toBe('pass')
  })

  it('reads a pytest step of unknown status by the status its summary agrees with', () => {
    // Steps on lines of their own: pytest's status is not the script's, but its summary line says passed or failed.
    const script = `cd /work\n${pytest.command}\necho "== listing"\n${listing.command}`
    const decision = decide(script, `${pytest.stdout}== listing\n${listing.stdout}`, 0)
    expect(decision.kind === 'project' && decision.text).toBe(`${alone(pytest)}== listing\n${alone(listing)}`)
  })

  it('finds a step\'s part before an echo of its status, and after pwd', () => {
    const tests = 'npx vitest run --project runtime'
    const raw = readFileSync(new URL('fixtures/js/vitest-fail-many.txt', import.meta.url), 'utf8')
    const vitest = projectStaticFilter({ command: tests, stdout: raw, exitCode: 1 })!.text
    // Grok's: the status is the pipeline's first, which only PIPESTATUS shows; pwd's line before it.
    const grok = `cd packages/remeda && pwd && ${tests} 2>&1 | tee /tmp/vitest.log; echo "EXIT_CODE=\${PIPESTATUS[0]:-\${pipestatus[1]}}"`
    const decision = decide(grok, `/repo/packages/remeda\n${raw}EXIT_CODE=1\n`, 0)
    expect(decision.kind === 'project' && decision.text).toBe(`/repo/packages/remeda\n${vitest}EXIT_CODE=1\n`)
    // The host trimmed the final newline.
    const trimmed = decide(`${tests}; echo exit $?`, `${raw}exit 1`, 0)
    expect(trimmed.kind === 'project' && trimmed.text).toBe(`${vitest}exit 1`)
    // The line twice, or a line the step itself may print: not found.
    expect(decide(`${tests}; echo "EXIT=$?"`, `${raw}EXIT=1\nEXIT=1\n`, 0).kind).toBe('pass')
    expect(decide(`pwd; ${tests}`, `/repo\n/repo/other\n${raw}`, 0).kind).toBe('pass')
  })

  it('cuts a blank echo off the step next to it', () => {
    const script = `echo "== a"; ${make.command}; echo; echo "== b"`
    const decision = decide(script, `== a\n${make.stdout}\n== b\n`, 0)
    expect(decision.kind === 'project' && decision.text).toBe(`== a\n${alone(make)}\n== b\n`)
  })
})

describe('compound commands, marked by tokenwise run', () => {
  it('filters each marked step with its own exit status', () => {
    const script = `${status.command} && ${make.command}; ${pytest.command}`
    const text = status.stdout + make.stdout + pytest.stdout
    const marked: StepOutput[] = [
      { start: 0, end: status.stdout.length, step: 0, exitCode: 0 },
      { start: status.stdout.length, end: status.stdout.length + make.stdout.length, step: 1, exitCode: 0 },
      { start: status.stdout.length + make.stdout.length, end: text.length, step: 2, exitCode: 1 },
    ]
    const decision = decide(script, text, 1, { steps: marked })
    expect(decision).toMatchObject({ kind: 'project', parts: 3 })
    expect(decision.kind === 'project' && decision.text).toBe(alone(status) + alone(make) + alone(pytest))
    // Marks that do not cover the text are not used.
    expect(decide(script, text, 1, { steps: marked.slice(0, 2) }).kind).toBe('pass')
  })

  it('reads a step with the pytest options an earlier step exported', () => {
    const run = (setup: string) => {
      const script = `${setup}; ${status.command}; ${pytest.command}`
      const text = status.stdout + pytest.stdout
      return decide(script, text, 1, { steps: [{ start: 0, end: 0, step: 0, exitCode: 0 },
        { start: 0, end: status.stdout.length, step: 1, exitCode: 0 }, { start: status.stdout.length, end: text.length, step: 2, exitCode: 1 }] })
    }
    expect(run(`export PYTEST_ADDOPTS='-p no:cacheprovider'`)).toMatchObject({ kind: 'project', parts: 2 })
    // `-s` there means live output: only git status is filtered.
    for (const setup of ['export PYTEST_ADDOPTS=-s', 'PYTEST_ADDOPTS="-x -s"', 'export PYTEST_ADDOPTS="$OPTS"']) {
      const decision = run(setup)
      expect(decision, setup).toMatchObject({ kind: 'project', parts: 1 })
      expect(decision.kind === 'project' && decision.text, setup).toBe(alone(status) + pytest.stdout)
    }
  })
})

describe('step marks', () => {
  it('marks each step, keeping the joins', () => {
    const script = 'cd /tmp && git status || echo no\nmake'
    const out = instrumentScript(script, 'nonce1234')!
    expect(out).toContain('__tw_mark 0 "${_-}" ; cd /tmp && __tw_mark 1 "${_-}" && git status || __tw_mark 2 "${_-}" || echo no\n__tw_mark 3 "${_-}" ; make')
  })

  it('leaves alone scripts that would see or change the marks', () => {
    for (const script of ['false | true; echo ${PIPESTATUS[0]}', "trap 'x' ERR; make; make", 'exec >log; make; make', 'set -x; make; make',
      'set; make', 'declare -f; make', 'make', 'cat <<EOF\nx\nEOF']) {
      expect(instrumentScript(script, 'nonce1234'), script).toBeUndefined()
    }
    expect(instrumentScript('set -e; make; find . -exec ls {} +', 'nonce1234')).toBeDefined()
  })

  it('splits a stream at its marks and drops a mark cut short', () => {
    const mark = (step: number, status: number) => `\u001eTWnonce1234 ${step} ${status}\u001e\n`
    expect(splitMarks(`${mark(0, 0)}a\n${mark(2, 1)}b`, 'nonce1234', 3)).toEqual({ text: 'a\nb', steps: [
      { start: 0, end: 2, step: 0, exitCode: 1 }, { start: 2, end: 3, step: 2, exitCode: 3 },
    ] })
    expect(splitMarks(`${mark(0, 0)}a\n\u001eTWnonce1234 1`, 'nonce1234', 0)).toEqual({ text: 'a\n' })
    expect(splitMarks(`x${mark(0, 0)}a`, 'nonce1234', 0)).toEqual({ text: 'xa' })
    expect(splitMarks(`${mark(1, 0)}a${mark(0, 0)}`, 'nonce1234', 0)).toEqual({ text: 'a' })
  })
})
