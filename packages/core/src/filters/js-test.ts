import { developerCommand } from '../command.ts'
import { ProjectionBuilder, sourceLines } from '../projection-map.ts'
import type { MappedProjection } from '../projection-map.ts'
import type { EconomyFilter, FilterInput } from '../types.ts'
import { jsToolArgv } from './js-tool.ts'
import { NOT_PLAIN, PROBLEM } from './noise.ts'

/** Vitest's closing summary: ` Test Files  1 failed | 6 passed (7)` and `      Tests  2 failed | 19 passed (21)`. */
const VITEST_FILES = /^ Test Files {2}.*\(\d+\)$/u
const VITEST_TESTS = /^ {6}Tests {2}.*\(\d+\)$/u
/** Jest's closing summary: `Test Suites: 1 failed, 5 passed, 6 total` and `Tests:       1 failed, 17 passed, 18 total`. */
const JEST_SUITES = /^Test Suites: .*\b\d+ total$/u
const JEST_TESTS = /^Tests: +.*\b\d+ total$/u

/** A passing test row: Vitest ` ✓ src/a.test.ts > suite > name 1ms`, Jest `    ✓ name (2 ms)` (`√` on Windows). */
const PASSED_TEST = /^ +[✓✔√] \S/u
/** A passing file row: Vitest ` ✓ src/a.test.ts (5 tests) 3ms`, Jest `PASS src/a.test.js` or `PASS src/a.test.js (5.1 s)`. */
const PASSED_FILE = /^(?: [✓✔] \S.* \(\d+ tests?\)(?: \d+(?:\.\d+)?m?s)?|PASS \S.*)$/u

/** Vitest's rules: `⎯⎯⎯⎯ Failed Tests 35 ⎯⎯⎯⎯`, `⎯⎯⎯…⎯[3/35]⎯` between failure blocks (each `⎯` costs about three tokens). */
const VITEST_RULE = /^⎯{3,}(?: [^⎯]+ ⎯+|\[\d+\/\d+\]⎯*|⎯*)$/u
const VITEST_FAILED_TESTS = /^⎯+ Failed Tests \d+ ⎯+$/u
/** A failure block's header: ` FAIL  |runtime| src/a.test.ts > suite > name`. */
const VITEST_FAIL = /^ FAIL {2}(.+)$/u
/** A failing row in the tree above: `     × name 3ms`. */
const VITEST_FAILED_ROW = /^( +)× (.+?)(?: \d+(?:\.\d+)?m?s)?$/u
/** A suite row in that tree: `   ❯ array with single item (3)` (a file row starts with one space). */
const VITEST_SUITE_ROW = /^( {3,})❯ .+ \(\d+\)$/u

/** Trim a recall by test name only inside its original window. Keep the first hit
 * (possibly in the tree) and every matching failure through its numbered rule. */
export function vitestRecallWindow(lines: readonly string[], query: string, hit: number, start: number, end: number): [number, number] {
  const suffix = ` > ${query}`
  const header = VITEST_FAIL.test(lines[hit]!) && lines[hit]!.endsWith(suffix)
  if (!header && VITEST_FAILED_ROW.exec(lines[hit]!)?.[2] !== query) return [start, end]
  let matching = false
  let stop: number | undefined
  for (let i = hit; i < end; i++) {
    const text = lines[i]!
    if (text.includes(query)) stop = undefined // Never cut off a later hit, even in a partial block.
    if (VITEST_FAIL.test(text)) matching = text.endsWith(suffix)
    if (matching && /^⎯{2,}\[\d+\/\d+\]⎯*$/u.test(text)) {
      stop = i + 1
      matching = false
    }
  }
  return stop === undefined ? [start, end] : [header ? hit : start, stop]
}

const indent = (text: string): number => text.length - text.trimStart().length

/**
 * The tree rows that the Failed Tests section repeats: each `×` row whose name ends a FAIL header there (each header
 * matched once), and each suite row all of whose rows are such. Vitest's default reporter prints them above the section.
 */
function repeatedFailureRows(lines: readonly string[]): Set<number> {
  const rows = new Set<number>()
  const section = lines.findIndex(text => VITEST_FAILED_TESTS.test(text))
  if (section < 0) return rows
  const headers = lines.slice(section).flatMap(text => VITEST_FAIL.exec(text)?.[1] ?? [])
  const used = new Set<number>()
  for (let i = 0; i < section; i++) {
    const name = VITEST_FAILED_ROW.exec(lines[i]!)?.[2]
    if (name === undefined) continue
    const header = headers.findIndex((text, index) => !used.has(index) && text.endsWith(` > ${name}`))
    if (header < 0) continue
    used.add(header)
    rows.add(i)
  }
  for (let i = section - 1; i >= 0; i--) {
    const suite = VITEST_SUITE_ROW.exec(lines[i]!)
    if (!suite) continue
    let end = i + 1
    while (end < section && lines[end]!.trim() !== '' && indent(lines[end]!) > suite[1]!.length) end++
    if (end > i + 1 && Array.from({ length: end - i - 1 }, (_, k) => i + 1 + k).every(k => rows.has(k))) rows.add(i)
  }
  return rows
}

function testCommand(command: string): boolean {
  const tool = jsToolArgv(command, ['jest', 'vitest'])
  // A watch session never finishes its report; other reporters fail the summary check below.
  if (tool) return tool[1] !== 'watch' && tool[1] !== 'dev' && !tool.some(arg => /^(?:--watch|--watchAll|-w)(?:=(?!false$)|$)/u.test(arg))
  // A package test script: the output itself must then be Jest's or Vitest's report.
  const argv = developerCommand(command) ?? []
  return ['npm', 'pnpm', 'yarn', 'bun'].includes(argv[0] ?? '') && (argv[1] === 'test' || argv[1] === 'run' && argv[2] === 'test')
}

/**
 * Jest and Vitest default and verbose reporters: runs of three or more
 * passing rows (a test file that passed, or a test that passed) become one
 * counted note. Every failure block, code frame, console output, the summary
 * and the timing stay verbatim; a passing row whose name mentions a problem is
 * kept too. Vitest's tree of failing rows, which its Failed Tests section
 * repeats header by header, becomes a note (two rows or more), and its long
 * `⎯` rules become two `⎯`.
 */
function projectMapped(input: FilterInput): MappedProjection | undefined {
  if (!testCommand(input.command) || ![0, 1].includes(input.exitCode) || NOT_PLAIN.test(input.stdout)) return undefined
  const lines = sourceLines(input.stdout).map(line => line.text)
  // Where streams stay apart Vitest's failure blocks come alone on stderr, its tree and summary on stdout.
  const vitest = lines.some(text => VITEST_FILES.test(text)) && lines.some(text => VITEST_TESTS.test(text))
    || lines.some(text => VITEST_FAILED_TESTS.test(text)) && lines.some(text => VITEST_FAIL.test(text))
  const jest = lines.some(text => JEST_SUITES.test(text)) && lines.some(text => JEST_TESTS.test(text))
  if (vitest === jest) return undefined
  const source = sourceLines(input.stdout)
  const repeated = vitest ? repeatedFailureRows(lines) : new Set<number>()
  const kinds = lines.map((text, index) => repeated.has(index) ? 'failing'
    : PROBLEM.test(text) ? undefined : PASSED_FILE.test(text) ? 'file' : PASSED_TEST.test(text) ? 'test' : undefined)
  const builder = new ProjectionBuilder(input.stdout)
  let changed = false
  for (let i = 0; i < lines.length;) {
    const kind = kinds[i]
    let end = i
    if (kind !== undefined) while (end < lines.length && kinds[end] === kind) end++
    if (kind !== undefined && end - i >= (kind === 'failing' ? 2 : 3)) {
      const count = kind === 'failing' ? lines.slice(i, end).filter(text => VITEST_FAILED_ROW.test(text)).length : end - i
      builder.generate(kind === 'failing' ? `[${count} failing tests omitted: each is under Failed Tests below]\n`
        : `[${count} passing ${kind === 'file' ? 'test files' : 'tests'} omitted]\n`, `js-test-${kind === 'failing' ? 'failing' : 'passing'}`)
      changed = true
      i = end
      continue
    }
    const stop = Math.max(end, i + 1)
    for (; i < stop; i++) {
      const line = source[i]!
      if (vitest && VITEST_RULE.test(line.text) && /⎯{3}/u.test(line.text)) {
        builder.generate(line.text.replace(/⎯{3,}/gu, '⎯⎯') + input.stdout.slice(line.start + line.text.length, line.end), 'js-test-rule')
        changed = true
      } else builder.keep(line.start, line.end)
    }
  }
  return changed ? builder.finish() : undefined
}

export const jsTestFilter: EconomyFilter = {
  name: 'js-test', transformation: 'noise-removal', projectMapped, commands: testCommand, stderr: true,
  project: input => projectMapped(input)?.text,
}
