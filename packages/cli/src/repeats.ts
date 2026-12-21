import type { JournalRecord } from '@tokenwise/protocol'

/** Only expose built-in categories. Commands, paths, session IDs, output and
 * digests are never part of the report, including its JSON form. */
function category(tool: string, command: string): string {
  const name = tool.toLowerCase()
  if (/^(?:bash|shell|exec_command)$/u.test(name)) {
    const program = command.trim().split(/\s+/u, 1)[0]!
    return /^(?:cat|ls|find|rg|grep|git|npm|pnpm|yarn|pytest|cargo|go|make|docker|kubectl)$/u.test(program)
      ? program : 'other shell'
  }
  return /^(?:read|read_file|glob|grep|search|webfetch)$/u.test(name) ? name : 'other tool'
}

/** Measure repeated, unfiltered results only. Each distinct result counts once
 * before repeats accrue. Repetition alone does not imply a call was avoidable. */
export function repeatReport(records: readonly JournalRecord[]) {
  const seen = new Set<string>(), calls = new Set<string>()
  const groups = new Map<string, { category: string; repeats: number; repeatedTokens: number }>()
  let repeats = 0, repeatedTokens = 0
  for (const row of records) {
    if (row.type !== 'economy/decision' || row.outcome !== 'passed' || !row.sessionId || !row.host ||
        !row.tool || !row.command || row.baseline || row.layout?.interrupted || row.layout?.truncated ||
        !row.raw || !/^[a-f0-9]{64}$/u.test(row.raw.sha256) || !Number.isSafeInteger(row.raw.tokens) || row.raw.tokens <= 0) continue
    const key = JSON.stringify([row.host, row.sessionId, row.tool, row.command, row.exitCode, row.raw.sha256])
    if (row.callId) {
      const call = JSON.stringify([row.host, row.sessionId, row.callId])
      if (calls.has(call)) continue
      calls.add(call)
    }
    if (!seen.has(key)) { seen.add(key); continue }
    const label = category(row.tool, row.command)
    const group = groups.get(label) ?? { category: label, repeats: 0, repeatedTokens: 0 }
    group.repeats++
    group.repeatedTokens += row.raw.tokens
    groups.set(label, group)
    repeats++
    repeatedTokens += row.raw.tokens
  }
  return { repeats, repeatedTokens, byCategory: [...groups.values()].sort((a, b) => b.repeatedTokens - a.repeatedTokens || a.category.localeCompare(b.category)) }
}

export function formatRepeats(report: ReturnType<typeof repeatReport>): string {
  const lines = ['Repeated unfiltered outputs within sessions (estimated tokens, not savings)',
    `Total: ${report.repeats} repeats, ~${report.repeatedTokens} tokens`]
  for (const item of report.byCategory) lines.push(`  ${item.category}  ${item.repeats} repeats  ~${item.repeatedTokens} tokens`)
  return lines.join('\n') + '\n'
}
