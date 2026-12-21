import { estimateTokens as defaultEstimate, vitestRecallWindow } from '@tokenwise/core'
import type { TokenEstimator } from '@tokenwise/core'
import type { ArtifactPort, EconomyRecord, ShadowCheckpointRecord, ShadowReference } from '@tokenwise/protocol'

/**
 * LightShadow: recoverable history compaction. When the host compacts an
 * older segment of the conversation, tool results in it are saved privately
 * and the host's summarizer reads the segment, tool results in full, asked to
 * keep their findings rather than their bodies (summarizing references
 * instead made agents re-run commands: docs/architecture.md). The checkpoint
 * is that summary, the user's own messages word for word, and the references
 * with a short excerpt, so the model can read any result again with the
 * `recall` tool. A checkpoint that is not smaller than the segment is not
 * used: the host's standard compaction runs instead.
 */

/** One message of the segment being compacted, as the model read it. */
export interface ShadowMessage {
  readonly role: 'user' | 'assistant' | 'tool' | 'summary' | 'other'
  readonly text: string
  /** Tool results: the tool's name and call ID, and the call's arguments as `callLabel` renders them. */
  readonly toolName?: string
  readonly callId?: string
  readonly call?: string
}

export interface ShadowOptions {
  readonly artifacts: ArtifactPort
  readonly estimateTokens?: TokenEstimator
  /** Excerpt kept in place of each externalized result. */
  readonly excerptBytes?: number
  /** A result is externalized only if that saves at least this many tokens. */
  readonly minimumSavedTokens?: number
  /** At most this many references per checkpoint, newest kept. */
  readonly maxReferences?: number
  /** Token budget of the catalog; by default 8% of the segment, between 4k and 40k. Oldest references are left out past it. */
  readonly catalogTokens?: number
  /** Bound on the exact user messages carried in the checkpoint. */
  readonly maxContractBytes?: number
  /** References of earlier checkpoints, by ID, to carry forward when their catalog is in the segment. */
  readonly knownReference?: (id: string) => ShadowReference | undefined
  /** The previous checkpoint's text, when the host passes it apart from the segment (pi). */
  readonly prior?: string
  /** The original of a result Economy projected, by tool call ID. */
  readonly originalOf?: (callId: string) => { readonly sha256: string; readonly bytes: number } | undefined
}

export interface ShadowPlan {
  /** The segment with externalized results replaced by reference markers (an earlier checkpoint by its summary part alone). */
  readonly residual: readonly ShadowMessage[]
  readonly references: readonly ShadowReference[]
  /** The user's messages, word for word, oldest first. */
  readonly contract: readonly string[]
  /** User messages left out of the contract by `maxContractBytes` (still in the residual). */
  readonly contractOmitted: number
  readonly segmentTokens: number
  /** The summary part of `options.prior`, without its user messages and catalog (they are carried here). */
  readonly residualPrior?: string
}

export const SHADOW_EXCERPT_BYTES = 320
/** The newest references are listed in full (tool, call, size, excerpt); older ones by the call that produced them. */
export const CATALOG_EXCERPTS = 40
const CALL_LABEL_CHARS = 80
/**
 * Tokens of a catalog added after the host's own summary (the assisted tier).
 * Replayed over 137 real catalogs, this with 80-character calls listed every
 * result the agents then recalled that the earlier 2,000-token catalogs
 * (Codex: 4,800) listed, at 839 tokens on average instead of 1,397.
 */
export const ASSISTED_CATALOG_TOKENS = 1_200
export const SHADOW_RECALL_WINDOW_BYTES = 8192
export const RECALL_TOOL_NAME = 'tokenwise_recall'

/** Appended to the host's own compaction instruction for the residual segment. */
export const SHADOW_SUMMARY_INSTRUCTION = [
  'After this compaction every tool result in this span stays recoverable: TokenWise appends a catalog of them,',
  'and the agent can read any of them again with the recall tool. So write the summary the agent needs to carry on',
  'without re-running anything: the findings from the tool results (facts, file paths with line numbers, values,',
  'errors, what passed and what failed) and the decisions made. Do not paste whole files, logs or test output;',
  'say what they showed. Do not list observation IDs. The user\'s messages are kept word for word after the summary.',
  'Keep it concise: a short line per finding, so the summary fits well within your output limit.',
].join(' ')

/**
 * Added to the host's own summary instruction when the host writes the
 * summary itself (the assisted tier): the catalog follows the summary, but the
 * user's messages are kept however the host keeps them.
 */
export const SHADOW_ASSISTED_INSTRUCTION = [
  'After this compaction every tool result in this span stays recoverable: TokenWise adds a catalog of them after your summary,',
  'and the agent can read any of them again with its recall tool. So write the summary the agent needs to carry on',
  'without re-running anything: the findings from the tool results (facts, file paths with line numbers, values,',
  'errors, what passed and what failed) and the decisions made. Do not paste whole files, logs or test output;',
  'say what they showed. Do not list observation IDs.',
].join(' ')

/**
 * The recall tool's description. It is in every request the model gets, so it
 * says only what a call needs; the parameters say the rest.
 */
export const RECALL_TOOL_DESCRIPTION = 'Read again a tool result TokenWise kept, by the observation_id in the observation catalog, '
  + 'or a command\'s full output, by the command. Results over 8 KB come back a window at a time.'

const CATALOG_OPEN = '<tokenwise-observation-catalog>'
const CATALOG_CLOSE = '</tokenwise-observation-catalog>'
// Catalogs written before 0.3.1 began each line with `observation_id: `.
const CATALOG_ID = /^(?:observation_id: )?(o-[a-f0-9]{12})\b/gmu
const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

/** The ID of a stored result: derived from its content, so the same text always has the same ID. */
export const referenceId = (hash: string) => `o-${hash.slice(0, 12)}`

/** First two and last two non-empty lines, at most `maxBytes` UTF-8 bytes. */
export function boundedExcerpt(text: string, maxBytes = SHADOW_EXCERPT_BYTES): string {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const picked = [...lines.slice(0, 2), ...lines.slice(-2)]
  const unique = picked.filter((line, i) => picked.indexOf(line) === i).join('\n')
  if (bytes(unique) <= maxBytes) return unique
  const half = Math.floor((maxBytes - 3) / 2)
  const points = [...unique]
  return `${fit(points, half).join('')}...${fit(points.toReversed(), half).toReversed().join('')}`
}

function fit(points: readonly string[], maxBytes: number): string[] {
  const out: string[] = []
  let size = 0
  for (const point of points) {
    size += bytes(point)
    if (size > maxBytes) break
    out.push(point)
  }
  return out
}

/**
 * A shell command's leading `cd DIR &&` and `cd DIR;` steps. They say where a
 * command ran, not what it did, and a long directory filled most of the line:
 * in real catalogs a third of the calls began with one.
 */
const LEADING_CD = /^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|'"]+)\s*(?:&&|;)\s*)+/u

/** A shell command as it is named in a catalog: its leading `cd` steps left out, when a command follows them. */
export function commandLabel(command: string): string {
  const rest = command.replace(LEADING_CD, '')
  return rest.trim() === '' ? command : rest
}

/**
 * One line naming what produced a tool result: the shell command (without
 * its leading `cd` steps), else the path read or written, else the arguments
 * as JSON, at most 120 characters.
 */
export function callLabel(args: unknown): string | undefined {
  let value = args
  if (typeof value === 'string') { try { value = JSON.parse(value) } catch { /* Plain text arguments. */ } }
  let label: string | undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const fields = value as Record<string, unknown>
    const command = ['command', 'cmd'].map(key => fields[key]).find((item): item is string => typeof item === 'string' && item.trim() !== '')
    const named = command === undefined ? ['path', 'file_path', 'filePath', 'target_file', 'file', 'pattern', 'query', 'url']
      .map(key => fields[key]).find((item): item is string => typeof item === 'string' && item.trim() !== '') : commandLabel(command.trim())
    label = named ?? JSON.stringify(value)
  } else if (typeof value === 'string') label = commandLabel(value.trim())
  if (!label) return undefined
  const line = label.replace(/\s+/gu, ' ').trim()
  if (!line || line === '{}') return undefined
  const points = [...line]
  return points.length <= CALL_LABEL_CHARS ? line : `${points.slice(0, CALL_LABEL_CHARS - 1).join('')}…`
}

/**
 * A catalog line: the observation_id and the call. A recent reference also
 * gets its tool, size and excerpt; an older one is named by its call alone
 * (or its tool, when the call is unknown), so long sessions fit.
 */
function catalogLine(ref: ShadowReference, recent: boolean): string {
  const name = ref.call ? quote(ref.call) : `(${ref.tool})`
  if (!recent) return `${ref.id} ${name}${ref.original ? ' | original' : ''}`
  return `${ref.id} ${name} | tool: ${ref.tool} | bytes: ${ref.bytes}`
    + `${ref.original ? ` | original: ${ref.original.bytes} bytes` : ''}${ref.excerpt ? ` | excerpt: ${quote(ref.excerpt)}` : ''}`
}

function marker(reference: ShadowReference): string {
  return ['[recoverable observation]', `observation_id: ${reference.id}`, `tool: ${reference.tool}`, ...reference.call ? [`call: ${reference.call}`] : [], `bytes: ${reference.bytes}`,
    reference.excerpt ? `excerpt:\n${reference.excerpt}` : ''].filter(Boolean).join('\n')
}

/** IDs in the observation catalogs of earlier checkpoints quoted in `text`. */
export function catalogIds(text: string): string[] {
  // LightShadow appends its catalog last; quoted text never contains the tag (see `quote`).
  const start = text.lastIndexOf(CATALOG_OPEN)
  if (start < 0) return []
  const end = text.indexOf(CATALOG_CLOSE, start)
  return [...text.slice(start, end < 0 ? undefined : end).matchAll(CATALOG_ID)].map(match => match[1]!)
}

/** JSON string literal on one line that cannot contain a tag: `<`, U+2028 and U+2029 are escaped. */
function quote(text: string): string {
  return JSON.stringify(text).replace(/</gu, '\\u003c').replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029')
}

/**
 * Externalize: save each tool result of the segment and replace it by a
 * reference when the marker is smaller; carry references whose catalog an
 * earlier checkpoint in the segment lists; collect the user's messages.
 */
export function planShadow(segment: readonly ShadowMessage[], options: ShadowOptions): ShadowPlan {
  const estimate = options.estimateTokens ?? defaultEstimate
  const minimumSaved = Math.max(1, options.minimumSavedTokens ?? 16)
  const maxReferences = options.maxReferences ?? 2000
  const byId = new Map<string, ShadowReference>()
  const residual: ShadowMessage[] = []
  const users: string[] = []
  let segmentTokens = 0
  const carry = (text: string) => {
    const earlier = parseCheckpoint(text)
    for (const id of earlier.ids) {
      const known = options.knownReference?.(id)
      if (known) byId.set(id, known)
    }
    users.push(...earlier.contract)
    return earlier.summary
  }
  let residualPrior: string | undefined
  if (options.prior !== undefined) {
    // The checkpoint replaces the previous one too.
    segmentTokens += estimate(options.prior)
    residualPrior = carry(options.prior)
  }
  for (const message of segment) {
    segmentTokens += estimate(message.text)
    if (message.role === 'summary') {
      residual.push({ ...message, text: carry(message.text) })
      continue
    }
    if (message.role === 'user') users.push(message.text)
    if (message.role === 'tool' && message.text !== '') {
      // A result the host cut earlier, whose complete text TokenWise kept: the reference is that text,
      // so a recall reads it whole (with its own line numbers), not the head and tail the model saw.
      const cutId = CUT_NOTE_ID.exec(message.text)?.[1]
      const cut = cutId ? options.knownReference?.(cutId) : undefined
      if (cut && options.artifacts.read(cut.sha256) !== undefined) {
        const reference: ShadowReference = { ...cut, tool: message.toolName ?? cut.tool, callId: message.callId ?? cut.callId, ...message.call ? { call: message.call } : {} }
        const replacement = marker(reference)
        if (estimate(message.text) - estimate(replacement) >= minimumSaved) {
          byId.delete(reference.id)
          byId.set(reference.id, reference)
          residual.push({ ...message, text: replacement })
          continue
        }
      }
      const ref = options.artifacts.save(message.text)
      // The stored text must read back as what the model read; otherwise the result stays in place.
      if (options.artifacts.read(ref.sha256) === message.text) {
        const original = message.callId ? options.originalOf?.(message.callId) : undefined
        const reference: ShadowReference = {
          id: referenceId(ref.sha256), sha256: ref.sha256, bytes: ref.bytes, tool: message.toolName ?? 'tool', callId: message.callId ?? null,
          excerpt: boundedExcerpt(message.text, options.excerptBytes),
          ...message.call ? { call: message.call } : {},
          ...original && original.sha256 !== ref.sha256 ? { original } : {},
        }
        const replacement = marker(reference)
        if (bytes(replacement) < ref.bytes && estimate(message.text) - estimate(replacement) >= minimumSaved) {
          byId.delete(reference.id)
          byId.set(reference.id, reference)
          residual.push({ ...message, text: replacement })
          continue
        }
      }
    }
    residual.push(message)
  }
  const references = withinCatalogBudget([...byId.values()].slice(-maxReferences),
    options.catalogTokens ?? Math.min(40_000, Math.max(4_000, Math.floor(segmentTokens * 0.08))), estimate)
  const { contract, omitted } = boundContract(users, options.maxContractBytes ?? 32_768)
  return { residual, references, contract, contractOmitted: omitted, segmentTokens, ...residualPrior === undefined ? {} : { residualPrior } }
}

/** The newest references whose catalog lines fit `budget` tokens (the newest `CATALOG_EXCERPTS` in full, older ones by their call). */
function withinCatalogBudget(references: readonly ShadowReference[], budget: number, estimate: TokenEstimator, excerpts = CATALOG_EXCERPTS): ShadowReference[] {
  let total = 0
  let first = references.length
  for (let i = references.length - 1; i >= 0; i--) {
    const cost = estimate(catalogLine(references[i]!, references.length - i <= excerpts)) + 1
    if (total + cost > budget && first < references.length) break
    total += cost
    first = i
  }
  return references.slice(first)
}

/** The first message (usually the task) and as many of the latest as fit. */
function boundContract(users: readonly string[], maxBytes: number): { contract: string[]; omitted: number } {
  let size = 0
  const kept = new Set<number>()
  const order = users.length ? [0, ...Array.from(users.keys()).slice(1).reverse()] : []
  for (const index of order) {
    const length = bytes(users[index]!)
    if (size + length > maxBytes) continue
    size += length
    kept.add(index)
  }
  return { contract: users.filter((_, i) => kept.has(i)), omitted: users.length - kept.size }
}

const CONTRACT_HEADING = '## User messages (verbatim)'
const CONTRACT_LINE = /^- ("[^\n]*")$/u

/**
 * Split a checkpoint LightShadow wrote (possibly inside the host's own
 * framing) into the summary, the exact user messages and the catalog IDs.
 * Text that is no LightShadow checkpoint comes back as the summary.
 */
export function parseCheckpoint(text: string): { summary: string; contract: string[]; ids: string[] } {
  const ids = catalogIds(text)
  let rest = text
  const open = rest.lastIndexOf(CATALOG_OPEN)
  if (open >= 0) {
    const close = rest.indexOf(CATALOG_CLOSE, open)
    rest = rest.slice(0, open) + (close < 0 ? '' : rest.slice(close + CATALOG_CLOSE.length))
  }
  const contract: string[] = []
  const heading = rest.lastIndexOf(`${CONTRACT_HEADING}\n`)
  if (heading >= 0) {
    const lines = rest.slice(heading + CONTRACT_HEADING.length + 1).split('\n')
    let taken = 0
    for (const line of lines) {
      const match = CONTRACT_LINE.exec(line)
      if (match) {
        try {
          const value = JSON.parse(match[1]!) as unknown
          if (typeof value === 'string') { contract.push(value); taken++; continue }
        } catch { /* Not one of ours: the section ends here. */ }
      }
      if (/^\(\d+ earlier user messages? summarized above\)$/u.test(line)) { taken++; continue }
      break
    }
    const consumed = lines.slice(0, taken).join('\n').length + (taken ? 1 : 0)
    rest = rest.slice(0, heading) + rest.slice(heading + CONTRACT_HEADING.length + 1 + consumed)
  }
  return { summary: rest.replace(/\n{3,}/gu, '\n\n').trim(), contract, ids }
}

/**
 * The checkpoint text: the summary, the user's exact messages, and the catalog of references.
 * `excerpts` is how many of the newest references are listed in full (`CATALOG_EXCERPTS` by default);
 * the others are listed by their call alone.
 */
export function renderCheckpoint(summary: string, plan: Pick<ShadowPlan, 'contract' | 'contractOmitted' | 'references'>,
  options: { readonly excerpts?: number } = {}): string {
  const excerpts = options.excerpts ?? CATALOG_EXCERPTS
  const catalog = plan.references.length ? [
    CATALOG_OPEN,
    'Tool results removed from this conversation, oldest first: each line is an observation_id and the call that produced it. Read one again with the recall tool.',
    ...plan.references.map((ref, i) => catalogLine(ref, plan.references.length - i <= excerpts)),
    CATALOG_CLOSE,
  ].join('\n') : ''
  const contract = plan.contract.length ? [CONTRACT_HEADING, ...plan.contract.map(text => `- ${quote(text)}`),
    plan.contractOmitted ? `(${plan.contractOmitted} earlier user message${plan.contractOmitted === 1 ? '' : 's'} summarized above)` : ''].filter(Boolean).join('\n') : ''
  return [summary.trim(), contract, catalog].filter(Boolean).join('\n\n')
}

/**
 * The checkpoint text with the most catalog detail that `fits`: the newest
 * references with their excerpts, else every reference by its call alone.
 * The second form keeps every observation_id when an earlier checkpoint's
 * catalog makes up most of a small span (a compaction right after another),
 * where a full catalog leaves no room for a summary. Undefined when neither fits.
 */
export function fitCheckpoint(summary: string, plan: Pick<ShadowPlan, 'contract' | 'contractOmitted' | 'references'>,
  fits: (text: string) => boolean): string | undefined {
  const full = renderCheckpoint(summary, plan)
  if (fits(full)) return full
  const compact = renderCheckpoint(summary, plan, { excerpts: 0 })
  return compact !== full && fits(compact) ? compact : undefined
}

/**
 * The catalog alone, for hosts that write their own summary (the assisted
 * tier): the newest references whose lines fit `budgetTokens`, the newest
 * `CATALOG_EXCERPTS` with their excerpts. Empty text when there are none.
 */
export function renderCatalog(references: readonly ShadowReference[], options: { budgetTokens?: number; estimateTokens?: TokenEstimator } = {}): { text: string; references: ShadowReference[] } {
  const budget = options.budgetTokens ?? 8_000, estimate = options.estimateTokens ?? defaultEstimate
  // A tight budget (Claude Code takes 10,000 characters) fits more IDs when fewer lines carry excerpts:
  // list as many references as fit, then keep as many excerpts as still allow that.
  let best = { excerpts: CATALOG_EXCERPTS, kept: withinCatalogBudget(references, budget, estimate) }
  for (const excerpts of [20, 10, 5, 0]) {
    const kept = withinCatalogBudget(references, budget, estimate, excerpts)
    if (kept.length > best.kept.length) best = { excerpts, kept }
  }
  return { text: renderCheckpoint('', { contract: [], contractOmitted: 0, references: best.kept }, { excerpts: best.excerpts }), references: best.kept }
}

/** Whether a checkpoint is used: it must be smaller than the segment it replaces. */
export function checkpointAdmitted(text: string, plan: ShadowPlan, estimate: TokenEstimator = defaultEstimate): boolean {
  return estimate(text) < plan.segmentTokens
}

export function checkpointRecord(base: { host: string; sessionId: string | null; time: string }, fields: {
  kind: ShadowCheckpointRecord['kind']; plan: Pick<ShadowPlan, 'references' | 'contract' | 'segmentTokens'>; checkpointTokens: number
  addedTokens?: number
  reason?: ShadowCheckpointRecord['reason']
  error?: unknown
}): ShadowCheckpointRecord {
  return {
    schemaVersion: 1, type: 'shadow/checkpoint', ...base, kind: fields.kind,
    references: fields.kind === 'standard' ? [] : fields.plan.references,
    userMessages: fields.plan.contract.length, segmentTokens: fields.plan.segmentTokens, checkpointTokens: fields.checkpointTokens,
    ...fields.addedTokens === undefined ? {} : { addedTokens: Math.max(0, fields.addedTokens) },
    ...fields.reason ? { reason: fields.reason } : {},
    ...fields.error === undefined ? {} : { error: describeError(fields.error) },
  }
}

/** An error in one line of at most 300 characters, for the journal. */
function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const line = text.replace(/\s+/gu, ' ').trim()
  return line.length <= 300 ? line : `${line.slice(0, 299)}…`
}

/**
 * A result the host cuts to a head and tail (DSH's tool-result pruner): save
 * the complete text and name it in the cut, so the model can recall the part
 * that was removed. Returns the reference, or undefined when saving failed.
 */
export function externalizeCut(text: string, options: { artifacts: ArtifactPort; tool?: string; callId?: string | null }): ShadowReference | undefined {
  const ref = options.artifacts.save(text)
  if (options.artifacts.read(ref.sha256) !== text) return undefined
  return { id: referenceId(ref.sha256), sha256: ref.sha256, bytes: ref.bytes, tool: options.tool ?? 'tool', callId: options.callId ?? null,
    excerpt: boundedExcerpt(text) }
}

/** The reference a cut note names (see `cutNote`). */
const CUT_NOTE_ID = /TokenWise kept the complete output: call \S+ with observation_id (o-[a-f0-9]{12})\b/u

/** The note that replaces the host's own cut marker. */
export function cutNote(reference: ShadowReference, removedChars: number): string {
  return `\n\n[... ${removedChars} characters removed here to save context; TokenWise kept the complete output: `
    + `call ${RECALL_TOOL_NAME} with observation_id ${reference.id} and a line number or a query (an exact string it contains) to read any part of it ...]\n\n`
}

export interface RecallArguments {
  readonly observation_id?: unknown
  /** Instead of an ID: a command run in this conversation whose output TokenWise kept, as it was run; its latest output. */
  readonly command?: unknown
  readonly query?: unknown
  /** CLI opt-in. Match the final occurrence, still preferring exact case. */
  readonly last?: boolean
  /** 1-based line to centre the window on, instead of a query. */
  readonly line?: unknown
  readonly original?: unknown
}

export type RecallResult =
  | { readonly ok: true; readonly text: string; readonly complete: boolean
      /** The observation read (for a recall by command, the one the command found). */
      readonly id?: string
      readonly lines?: readonly [number, number]; readonly totalLines?: number
      /** Asked by line: each line of `text` starts with its number and a tab, the asked one marked with `>`. */
      readonly numbered?: number
      /** A line longer than the window: the characters returned, around the query's match (1-based, inclusive). */
      readonly columns?: readonly [number, number]; readonly lineLength?: number }
  | { readonly ok: false; readonly error: string }

/**
 * The recall tool. Only references in this session's checkpoints are
 * reachable. A stored result up to `windowBytes` comes back whole; a larger
 * one needs a line number or a query, and returns the lines around that line
 * or around the query's first literal match.
 */
export function recallObservation(args: RecallArguments, options: {
  readonly lookup: (id: string) => ShadowReference | undefined
  readonly artifacts: ArtifactPort
  readonly windowBytes?: number
  /** Up to this size a result asked for with neither line nor query comes back whole (default: `windowBytes`). */
  readonly wholeBytes?: number
  /** The keys the lookup knows (`commandKey`s among them): a command not found is answered with the ones there are. */
  readonly keys?: () => Iterable<string>
  /** A command (`commandKey`) that ran here and whose output TokenWise passed on as it was, so the model read all of it. */
  readonly unshortened?: (key: string) => boolean
}): RecallResult {
  const given = typeof args.observation_id === 'string' ? args.observation_id.trim() : ''
  const command = !given && typeof args.command === 'string' ? args.command.trim() : ''
  if (!given && !command) return { ok: false, error: 'pass an observation_id from the observation catalog, or a command run in this conversation' }
  const reference = options.lookup(given || commandKey(command))
  if (!reference) {
    if (given) return { ok: false, error: `unknown observation_id ${given}; use one listed in the observation catalog` }
    if (options.unshortened?.(commandKey(command))) {
      return { ok: false, error: `TokenWise did not shorten the output of ${JSON.stringify(command)}: what you read was all of it. `
        + 'Lines the command itself left out (with | tail, | head or | grep) were never printed, so nothing has them' }
    }
    const known = [...options.keys?.() ?? []].filter(key => key.startsWith('command:')).map(key => key.slice('command:'.length)).slice(-5)
    return { ok: false, error: `TokenWise kept no output of ${JSON.stringify(command)} in this conversation. If it ran exactly like this, TokenWise left its output alone and what you read was all of it; otherwise pass the command exactly as it was run`
      + (known.length ? `. Commands it kept here: ${known.map(item => JSON.stringify(item)).join(', ')}` : '') }
  }
  const id = reference.id
  const result = readReference(reference, args, options)
  return result.ok ? { ...result, id } : result
}

/** A kept output Economy passed unchanged, as a reference read by its command only. */
function storedReference(record: EconomyRecord): ShadowReference | undefined {
  if (record.type !== 'economy/decision' || !record.raw?.stored) return undefined
  const call = callLabel(record.command)
  const original = { sha256: record.raw.sha256, bytes: record.raw.bytes }
  return { id: referenceId(record.raw.sha256), ...original, tool: record.tool, callId: record.callId, excerpt: '', ...call ? { call } : {}, original }
}

/** The lookup key of a command's latest kept output: the command with its spacing evened out. */
export function commandKey(command: string): string {
  return `command:${command.trim().replace(/\s+/gu, ' ')}`
}

function readReference(reference: ShadowReference, args: RecallArguments, options: { readonly artifacts: ArtifactPort; readonly windowBytes?: number; readonly wholeBytes?: number }): RecallResult {
  const id = reference.id
  const wantOriginal = args.original === true || args.original === 'true'
  if (wantOriginal && !reference.original) return { ok: false, error: `${id} was not shortened by TokenWise; recall it without original` }
  const hash = wantOriginal ? reference.original!.sha256 : reference.sha256
  const text = options.artifacts.read(hash)
  if (text === undefined) return { ok: false, error: `${id} is no longer stored (TokenWise keeps originals for a limited number of days)` }
  const windowBytes = options.windowBytes ?? SHADOW_RECALL_WINDOW_BYTES
  const query = typeof args.query === 'string' ? args.query : ''
  let line = typeof args.line === 'number' ? args.line : typeof args.line === 'string' && /^\s*\d+\s*$/u.test(args.line) ? Number(args.line) : undefined
  // A small result comes back whole, unless a line is asked for: then numbered, so it need not be counted out.
  if (bytes(text) <= (options.wholeBytes ?? windowBytes) && line === undefined && !query) return { ok: true, text, complete: true }
  if (bytes(text) <= windowBytes && line === undefined && !args.last) return { ok: true, text, complete: true }
  const lines = text.split('\n')
  // A line that is no number is a mistake to report, not a request for the start.
  if (line === undefined && args.line !== undefined && args.line !== null && args.line !== '') {
    return { ok: false, error: `${id} has ${lines.length} lines; pass a line from 1 to ${lines.length}` }
  }
  // A large one asked for with neither: its first window, numbered, so the next call can go on by line (agents always asked again).
  if (line === undefined && !query) line = 1
  if (line !== undefined && !(Number.isInteger(line) && line >= 1 && line <= lines.length)) {
    return { ok: false, error: `${id} has ${lines.length} lines; pass a line from 1 to ${lines.length}` }
  }
  // The exact string first; then the same ignoring case (models ask for "archived" where the text says "Archived").
  const folded = query.toLowerCase()
  const find = (matches: (item: string) => boolean) => args.last ? lines.findLastIndex(matches) : lines.findIndex(matches)
  const exact = line !== undefined ? -1 : find(item => item.includes(query))
  const caseless = exact >= 0 || line !== undefined ? exact : find(item => item.toLowerCase().includes(folded))
  const matchAt = (whole: string) => {
    const source = exact >= 0 ? whole : whole.toLowerCase()
    const needle = exact >= 0 ? query : folded
    return args.last ? source.lastIndexOf(needle) : source.indexOf(needle)
  }
  const hit = line !== undefined ? line - 1 : caseless
  if (hit < 0) return { ok: false, error: `${JSON.stringify(query)} does not occur in ${id}; try a shorter exact string, or a line number` }
  if (args.last && line === undefined && bytes(text) <= windowBytes) return { ok: true, text, complete: true }
  // Grow the window around the match one line at a time, alternating sides.
  // Numbered lines carry 8 more bytes each (marker, number, tab).
  const extra = line === undefined ? 0 : 8
  let start = hit, end = hit + 1, size = bytes(lines[hit]!) + extra
  if (size > windowBytes) {
    // One line longer than the window (minified JSON, a JSON-escaped log): the part around the match, not its start.
    const whole = lines[hit]!
    const at = line === undefined ? Math.max(0, matchAt(whole)) : 0
    let from = Math.max(0, at - Math.floor(windowBytes / 2))
    let piece = whole.slice(from, from + windowBytes)
    while (bytes(piece) > windowBytes) piece = piece.slice(0, Math.max(1, Math.floor(piece.length * 0.9)))
    // Keep the match inside what was cut to fit.
    if (at + query.length > from + piece.length) { from = Math.max(0, at + query.length - piece.length); piece = whole.slice(from, from + piece.length) }
    return { ok: true, text: piece, complete: false, lines: [hit + 1, hit + 1], totalLines: lines.length, columns: [from + 1, from + piece.length], lineLength: whole.length }
  }
  for (let grew = true; grew;) {
    grew = false
    if (start > 0 && size + bytes(lines[start - 1]!) + extra + 1 <= windowBytes) { start--; size += bytes(lines[start]!) + extra + 1; grew = true }
    if (end < lines.length && size + bytes(lines[end]!) + extra + 1 <= windowBytes) { size += bytes(lines[end]!) + extra + 1; end++; grew = true }
  }
  if (exact >= 0) [start, end] = vitestRecallWindow(lines, query, hit, start, end)
  if (line === undefined) return { ok: true, text: lines.slice(start, end).join('\n'), complete: false, lines: [start + 1, end], totalLines: lines.length }
  // Asked by line: number the lines, so the one asked for need not be counted out.
  const numberedText = lines.slice(start, end).map((item, i) => `${start + i + 1 === line ? '>' : ' '}${String(start + i + 1).padStart(6)}\t${item}`).join('\n')
  return { ok: true, text: numberedText, complete: false, lines: [start + 1, end], totalLines: lines.length, numbered: line }
}

/** How a recall result reads to the model. */
/**
 * What a recall returns. A window says where it is; read with `tokenwise
 * recall` (`via: 'command'`) it also says how to ask for another, since the
 * tool's parameters are not there to tell.
 */
export function renderRecall(id: string, result: RecallResult, via: 'tool' | 'command' = 'tool'): string {
  if (!result.ok) return `recall failed: ${result.error}`
  if (result.complete) return result.text
  const more = via === 'command' ? `; another part: tokenwise recall ${id} --line N, or --query 'exact text'` : ''
  if (result.columns) {
    return `[${id}: line ${result.lines![0]} of ${result.totalLines}, characters ${result.columns[0]}-${result.columns[1]} of ${result.lineLength}${more}]\n${result.text}`
  }
  const numbered = result.numbered === undefined ? '' : `, numbered; line ${result.numbered} is marked >`
  return `[${id}: lines ${result.lines![0]}-${result.lines![1]} of ${result.totalLines}${numbered}${more}]\n${result.text}`
}

/** Fold every checkpoint record into a lookup of reachable references (later records win). */
export function referenceIndex(records: Iterable<{ type: string }>): Map<string, ShadowReference> {
  const index = new Map<string, ShadowReference>()
  for (const record of records) {
    if (record.type !== 'shadow/checkpoint') continue
    for (const reference of (record as ShadowCheckpointRecord).references) index.set(reference.id, reference)
  }
  return index
}

/**
 * A shortened output's original as a reference under its own ID, so the recall
 * tool can read it before any compaction (Economy's hint names this ID). It is
 * its own original: recall returns it with or without `original`.
 */
export function economyReference(record: EconomyRecord): ShadowReference | undefined {
  if (record.type !== 'economy/decision' || record.outcome !== 'projected' || !record.raw?.stored) return undefined
  const call = callLabel(record.command)
  const original = { sha256: record.raw.sha256, bytes: record.raw.bytes }
  return { id: referenceId(record.raw.sha256), ...original, tool: record.tool, callId: record.callId, excerpt: '', ...call ? { call } : {}, original }
}

/** The commands (`commandKey`) whose latest output here TokenWise passed on unchanged (as the agent wrote them, too). */
export function unshortenedCommands(records: Iterable<{ type: string }>): Set<string> {
  const list = [...records]
  const written = new Map<string, string>()
  for (const record of list) {
    const rewrite = record as { type: string; callId?: string | null; original?: unknown }
    if (rewrite.type === 'economy/command-rewrite' && rewrite.callId && typeof rewrite.original === 'string') written.set(rewrite.callId, rewrite.original)
  }
  const latest = new Map<string, { time: string; whole: boolean }>()
  for (const record of list) {
    if (record.type !== 'economy/decision') continue
    const decision = record as EconomyRecord
    const time = decision.time ?? ''
    const original = decision.callId ? written.get(decision.callId) : undefined
    for (const command of original === undefined ? [decision.command] : [decision.command, original]) {
      const key = commandKey(command)
      const seen = latest.get(key)
      if (!seen || time >= seen.time) latest.set(key, { time, whole: decision.outcome !== 'projected' })
    }
  }
  return new Set([...latest].filter(([, value]) => value.whole).map(([key]) => key))
}

/**
 * What the recall tool can reach: every checkpoint's references (they win), then the originals Economy shortened,
 * and under its command (`commandKey`) every output Economy kept, shortened or not, the latest of a command winning.
 */
export function recallIndex(records: Iterable<{ type: string }>): Map<string, ShadowReference> {
  const list = [...records]
  const index = referenceIndex(list)
  const latest = new Map<string, { time: string; reference: ShadowReference }>()
  // A command TokenWise rewrote before it ran (`pytest` → `pytest --color=no`) is also found as the agent wrote it.
  const written = new Map<string, string>()
  for (const record of list) {
    const rewrite = record as { type: string; callId?: string | null; original?: unknown }
    if (rewrite.type === 'economy/command-rewrite' && rewrite.callId && typeof rewrite.original === 'string') written.set(rewrite.callId, rewrite.original)
  }
  for (const record of list) {
    if (record.type !== 'economy/decision') continue
    const shortened = economyReference(record as EconomyRecord)
    if (shortened && !index.has(shortened.id)) index.set(shortened.id, shortened)
    // By its command, any output TokenWise kept: the model cannot tell which ones a filter shortened.
    const reference = shortened ?? storedReference(record as EconomyRecord)
    if (!reference) continue
    const decision = record as EconomyRecord
    const time = decision.time ?? ''
    const original = decision.callId ? written.get(decision.callId) : undefined
    for (const command of original === undefined ? [decision.command] : [decision.command, original]) {
      const key = commandKey(command)
      const seen = latest.get(key)
      if (!seen || time >= seen.time) latest.set(key, { time, reference })
    }
  }
  // The original itself: a checkpoint may list the shortened text the model read under another ID.
  for (const [key, { reference }] of latest) index.set(key, reference)
  return index
}

