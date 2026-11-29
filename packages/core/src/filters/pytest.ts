import { toolArgv } from '../command.ts'
import { ProjectionBuilder, sourceLines } from '../projection-map.ts'
import type { MappedProjection, SourceLine } from '../projection-map.ts'
import type { EconomyFilter, FilterInput } from '../types.ts'

/** The summary's counts; pytest 9 also counts subtests (`22 failed, 1712 passed, 26171 subtests passed`). */
const COUNTS = /^(?:\d+ (?:subtests )?(?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?))(?:, \d+ (?:subtests )?(?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?))*$/

/** A final `| tail`/`| head` line window (or `| sed -n '1,80p'`): the output is a slice of the run, and the exit status is the window's. */
const WINDOW = /\s*\|\s*(?:(?:tail|head)\s+(?:-n\s*)?-?\d+|sed\s+-n\s+(?:'1,\d+p'|"1,\d+p"|1,\d+p))\s*$/u
/** A verbose pytest row of a passing test (`-v`), and a progress row with nothing but passes and skips. */
const PASSED_ROW = /^\S+\.py::\S.*\s+PASSED\s+\[\s*\d+%\]$/u
const PASS_PROGRESS = /^(?:\S+\.py\s+)?[.s]+\s*(?:\[\s*\d+%\])?$/u
/**
 * The session header's environment lines (interpreter and pytest versions,
 * cache and root paths, config file, plugins, asyncio mode): the same in every
 * run of a project. `collected N items` and anything a plugin adds (a random
 * seed, a hypothesis profile) stay.
 */
const ENV_HEADER = /^(?:platform \S+ -- Python |cachedir: |rootdir: |configfile: |testpaths: |plugins: |asyncio: mode=)/u
/** Section rules (`=== FAILURES ===`, `--- Captured stdout ---`): what follows is diagnostics, kept verbatim. */
const SECTION = /^[-=]{3,}.*[-=]{3,}$/u
/** The run stopped because test modules failed to import or parse: pytest exits with status 2. */
const INTERRUPTED = /^!+ Interrupted: \d+ errors? during collection !+$/u
/** The header of one module's collection error, `____ ERROR collecting tests/test_x.py ____`. */
const COLLECTING = /^_+ ERROR collecting \S+ _+$/u

/**
 * Lines of the second and later blocks of one kind that are identical to the
 * line at the same position in the first one, in runs of two or more: the
 * index each run starts at, and its length. Collection errors share the import
 * hint, `Traceback:` and the importlib frames every module goes through;
 * failures of one test function (subtests, parametrized cases) share its
 * source and arguments. Block headers and `E` lines never fold.
 */
function repeatedBlockLines(lines: readonly SourceLine[], starts: readonly number[], runs: Map<number, number>): void {
  const end = (start: number) => {
    let i = start + 1
    while (i < lines.length && !starts.includes(i) && !SECTION.test(lines[i]!.text.trim()) && !INTERRUPTED.test(lines[i]!.text.trim())) i++
    return i
  }
  const first = starts[0]
  if (first === undefined) return
  const firstLength = end(first) - first
  for (const start of starts.slice(1)) {
    const length = Math.min(end(start) - start, firstLength)
    for (let offset = 1; offset < length;) {
      const same = (k: number) => k < length && lines[start + k]!.text === lines[first + k]!.text && !/^E {3}/u.test(lines[start + k]!.text)
      let k = offset
      while (same(k)) k++
      if (k - offset >= 2) runs.set(start + offset, k - offset)
      offset = Math.max(k, offset + 1)
    }
  }
}

/** A failure's header in the FAILURES section, `____ test_x ____` or `_ TestA.test_b [case] _`. */
const FAILURE = /^_+ \S.* _+$/u

/** Repeated lines of collection errors, then of failures: where each run starts, its length, and which. */
function repeatedLines(lines: readonly SourceLine[], slice = false): Map<number, { length: number; of: 'collection error' | 'failure' }> {
  const collecting = lines.flatMap((line, index) => COLLECTING.test(line.text) ? [index] : [])
  const failures: number[] = []
  // A slice cut after the FAILURES rule starts inside it; the part before its first header is a cut block, never compared.
  let inFailures = slice && !lines.some(line => /^=+ (?:FAILURES|test session starts) =+$/u.test(line.text.trim()))
  for (const [index, line] of lines.entries()) {
    const value = line.text.trim()
    if (/^=+ FAILURES =+$/u.test(value)) { inFailures = true; continue }
    if (/^=+ .* =+$/u.test(value)) inFailures = false
    if (inFailures && FAILURE.test(value) && !COLLECTING.test(line.text)) failures.push(index)
  }
  const found = new Map<number, { length: number; of: 'collection error' | 'failure' }>()
  for (const [starts, of] of [[collecting, 'collection error'], [failures, 'failure']] as const) {
    const runs = new Map<number, number>()
    repeatedBlockLines(lines, starts, runs)
    for (const [start, length] of runs) found.set(start, { length, of })
  }
  return found
}

/** Options that make pytest print the tests' own output as they run (`-s`, `-vs`, `--capture=no`). */
function liveOutput(args: readonly string[]): boolean {
  return args.some((arg, index) => /^-[^-]*s/.test(arg)
    || /^--capture=(?:no|tee-sys)$/.test(arg)
    || (arg === '--capture' && ['no', 'tee-sys'].includes(args[index + 1] ?? '')))
}

/**
 * The options a command sets in `PYTEST_ADDOPTS`, as words: `-p no:cacheprovider`
 * from `PYTEST_ADDOPTS='-p no:cacheprovider' pytest`. Undefined when a value is
 * not written out (`"$OPTS"`, a quote inside it, `"PYTEST_ADDOPTS=…"`).
 */
function environmentOptions(command: string): readonly string[] | undefined {
  const options: string[] = []
  for (const match of command.matchAll(/(?:^|[\s"'])PYTEST_ADDOPTS=/gu)) {
    const value = /^(?:'([^']*)'|"([^"$`\\]*)"|([^\s'"$`\\;|&<>(){}]*))(?=\s|$)/u.exec(command.slice(match.index + match[0].length))
    if (value === null || /^["']/u.test(match[0])) return undefined
    options.push(...(value[1] ?? value[2] ?? value[3] ?? '').split(/\s+/u).filter(Boolean))
  }
  return options
}

/** Remove only recognized progress; diagnostics and failure bodies remain verbatim. */
function projectMapped(input: FilterInput): MappedProjection | undefined {
  const window = WINDOW.test(input.command)
  const argv = toolArgv(window ? input.command.replace(WINDOW, '') : input.command)
  if (argv === undefined) return undefined
  const pytest = argv[0] === 'pytest'
    || (/^python\d*(?:\.\d+)*$/.test(argv[0] ?? '') && argv[1] === '-m' && argv[2] === 'pytest')
  if (!pytest || /[\u001b\0]/.test(input.stdout)) return undefined
  const lines = sourceLines(input.stdout)
  const interrupted = lines.some(line => INTERRUPTED.test(line.text.trim()))
  if (!window && ![0, 1].includes(input.exitCode) && !(input.exitCode === 2 && interrupted)) return undefined
  // Live test output can look exactly like pytest progress; do not classify it. Options set through
  // the environment (`PYTEST_ADDOPTS=-s pytest`, `export PYTEST_ADDOPTS=…`) count too, and one not written out stops it.
  const environment = environmentOptions(input.command)
  if (environment === undefined || liveOutput(argv) || liveOutput(environment)) return undefined
  const last = lines.findLast(line => line.text.trim() !== '')
  if (last === undefined) return undefined
  const summary = last.text.trim().replace(/^=+\s*/, '').replace(/\s*=+$/, '')
  const match = /^(.*?) in \d+(?:\.\d+)?s(?: \([^)]*\))?$/.exec(summary)
  const counted = match?.[1] !== undefined && COUNTS.test(match[1])
  // A window that starts with the session banner and ends with the summary holds the whole run
  // (`pytest -v | tail -40` of a short run): read it as the run itself.
  if (window && !(counted && /^=+ test session starts =+$/.test(lines.find(line => line.text.trim() !== '')?.text.trim() ?? ''))) {
    return projectWindow(input.stdout, lines)
  }
  if (!counted) return undefined
  const hasFailure = /\b[1-9]\d* (?:failed|errors?)\b/.test(match![1]!)
  // Behind `| tee` or a window, the exit status is that command's: the summary line alone tells the outcome.
  const teed = window || /\|\s*tee(?:\s+-a)?\s+\S+\s*$/u.test(input.command)
  if (!teed && ((input.exitCode === 0 && hasFailure) || (input.exitCode === 1 && !hasFailure))) return undefined
  // A log prefix from an unrelated command is not a pytest session.
  const first = lines.find(line => line.text.trim() !== '')
  // `-q` collection errors start at the ERRORS section rule.
  if (first !== last && !/^=+ test session starts =+$/.test(first?.text.trim() ?? '')
    && !/^[.sFxXE]+\s*(?:\[\s*\d+%\])?$/.test(first?.text.trim() ?? '')
    && !(interrupted && /^=+ ERRORS =+$/.test(first?.text.trim() ?? ''))) return undefined
  const builder = new ProjectionBuilder(input.stdout)
  const repeated = repeatedLines(lines)
  let skip = 0
  let diagnostics = false
  // Right after the session banner, up to the first line that is not an environment line.
  let header = false
  for (const [index, line] of lines.entries()) {
    // Keep the original summary, including elapsed time and every status count.
    if (line === last) {
      builder.keep(line.start, line.end)
      continue
    }
    if (skip > 0) { skip--; continue }
    const run = repeated.get(index)
    if (run !== undefined) {
      builder.generate(`[${run.length} lines identical to the first ${run.of} omitted]\n`,
        run.of === 'failure' ? 'pytest-repeated-failure-lines' : 'pytest-repeated-collection-lines')
      skip = run.length - 1
      continue
    }
    const value = line.text.trim()
    const banner = /^=+ test session starts =+$/.test(value)
    header = banner || (header && ENV_HEADER.test(line.text))
    if (header && !banner) continue
    // PASSES and captured-output sections can also contain progress-looking text.
    if (/^[-=]{3,}.*[-=]{3,}$/.test(value) && !banner) diagnostics = true
    if (!diagnostics && (banner
      || /^(?:\S+\.py\s+)?[.s]+\s*(?:\[\s*\d+%\])?$/.test(value)
      || /^\S+\.py::\S+\s+PASSED\s+\[\s*\d+%\]$/.test(value)
      // A test's name alone (`-v` with subtests): printed as it starts, no outcome on it.
      || /^\S+\.py::\S+ $/u.test(line.text)
      || value === '')) continue
    builder.keep(line.start, line.end)
  }
  return builder.finish()
}

/**
 * A `| tail` or `| head` slice of a run: no header or summary to check, so
 * only rows that are unambiguous passes (verbose `PASSED [ NN%]` rows, all-pass
 * progress rows) before the first section rule other than the session banner
 * go, when there are at least five or failures fold; and lines later failures
 * share with the first whole one in the slice fold. Everything from a section rule on is diagnostics, kept verbatim.
 */
function projectWindow(raw: string, lines: readonly SourceLine[]): MappedProjection | undefined {
  const builder = new ProjectionBuilder(raw)
  const repeated = repeatedLines(lines, true)
  let removed = 0, folded = 0, skip = 0
  let diagnostics = false
  for (const [index, line] of lines.entries()) {
    if (skip > 0) { skip--; continue }
    const run = repeated.get(index)
    if (run !== undefined) {
      builder.generate(`[${run.length} lines identical to the first ${run.of} omitted]\n`,
        run.of === 'failure' ? 'pytest-repeated-failure-lines' : 'pytest-repeated-collection-lines')
      skip = run.length - 1
      folded++
      continue
    }
    const value = line.text.trim()
    // The session banner opens the run, not a diagnostics section.
    if (SECTION.test(value) && !/^=+ test session starts =+$/u.test(value)) diagnostics = true
    if (!diagnostics && (PASSED_ROW.test(value) || (PASS_PROGRESS.test(value) && value !== ''))) { removed++; continue }
    builder.keep(line.start, line.end)
  }
  if (removed < 5 && folded === 0) return undefined
  if (removed > 0) {
    // On a line of its own, also after output whose last line has no newline (Claude Code strips it).
    builder.newline()
    builder.generate(`[${removed} passing test rows omitted]\n`, 'pytest-passing-rows')
  }
  return builder.finish()
}

export const pytestFilter: EconomyFilter = {
  name: 'pytest',
  transformation: 'noise-removal',
  project: input => projectMapped(input)?.text,
  projectMapped,
}
