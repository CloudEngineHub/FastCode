import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveFilterOptions } from '@tokenwise/core'
import type { MechanismMode } from '@tokenwise/protocol'

export interface EconomyConfig {
  /** Ceiling for negotiation: the host decides whether `apply` is possible. */
  readonly mode: MechanismMode
  /** A projection must save at least this many estimated tokens (minimum 1). */
  readonly minimumSavedTokens: number
  /** Bounded filter parameters; see `resolveFilterOptions`. */
  readonly filterOptions?: unknown
  readonly commandNormalization: boolean
  /** Keep the original of every shell output (not only projected ones) as evidence for `tokenwise evolve`. */
  readonly evidence: boolean
  /** Try the learned rules `tokenwise evolve` adopted before the built-in filters. */
  readonly learnedRules: boolean
}

export interface LightShadowConfig {
  /** Ceiling for negotiation, like the output filter's. */
  readonly mode: MechanismMode
}

/** Lean: the rules for writing the least code and the codebase map, given to the model at the start of a conversation. */
export interface LeanConfig {
  /** `apply` gives them; `off` does not (`observe` means the same as `off`: there is nothing to observe). */
  readonly mode: MechanismMode
  /** The map of what the codebase already has, after the rules. */
  readonly map: boolean
}

export interface TokenWiseConfig {
  readonly economy: EconomyConfig
  readonly lightshadow: LightShadowConfig
  readonly lean: LeanConfig
  readonly artifacts: { readonly retentionDays: number }
}

export const DEFAULT_CONFIG: TokenWiseConfig = Object.freeze({
  economy: Object.freeze({ mode: 'apply' as const, minimumSavedTokens: 16, commandNormalization: true, evidence: true, learnedRules: true }),
  lightshadow: Object.freeze({ mode: 'apply' as const }),
  lean: Object.freeze({ mode: 'apply' as const, map: true }),
  artifacts: Object.freeze({ retentionDays: 14 }),
})

export interface LoadedConfig {
  readonly config: TokenWiseConfig
  /** Files and variables that contributed, in precedence order. */
  readonly sources: readonly string[]
  /** Any problem turns output filtering and compaction off: a broken configuration must not silently filter. */
  readonly problems: readonly string[]
}

const MODES = new Set(['off', 'observe', 'apply'])
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function readJson(path: string): unknown {
  try { statSync(path) } catch { return undefined }
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

const RANK: Record<MechanismMode, number> = { off: 0, observe: 1, apply: 2 }

/**
 * `lowerOnly` (a project's file): the mode may only go down, and command
 * rewriting, evidence and learned rules may only be switched off.
 */
function mergeEconomy(base: EconomyConfig, input: unknown, where: string, problems: string[], lowerOnly = false): EconomyConfig {
  if (input === undefined) return base
  if (!record(input)) { problems.push(`${where}: output must be an object`); return base }
  let next = { ...base }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode' && typeof value === 'string' && MODES.has(value)) {
      const mode = value as MechanismMode
      if (!lowerOnly || RANK[mode] <= RANK[next.mode]) next = { ...next, mode }
    } else if (key === 'commandNormalization' && typeof value === 'boolean' && lowerOnly) next = { ...next, commandNormalization: next.commandNormalization && value }
    else if ((key === 'evidence' || key === 'learnedRules') && typeof value === 'boolean') next = { ...next, [key]: lowerOnly ? next[key] && value : value }
    else if (key === 'minimumSavedTokens' && Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 1_000_000) next = { ...next, minimumSavedTokens: value as number }
    else if (key === 'filterOptions' && resolveFilterOptions(value) !== undefined) next = { ...next, filterOptions: value }
    else if (key === 'commandNormalization' && typeof value === 'boolean') next = { ...next, commandNormalization: value }
    else problems.push(`${where}: invalid output.${key}`)
  }
  return next
}

function mergeShadow(base: LightShadowConfig, input: unknown, where: string, problems: string[], lowerOnly = false): LightShadowConfig {
  if (input === undefined) return base
  if (!record(input)) { problems.push(`${where}: compaction must be an object`); return base }
  let next = { ...base }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode' && typeof value === 'string' && MODES.has(value)) {
      const mode = value as MechanismMode
      if (!lowerOnly || RANK[mode] <= RANK[next.mode]) next = { ...next, mode }
    } else problems.push(`${where}: invalid compaction.${key}`)
  }
  return next
}

function mergeLean(base: LeanConfig, input: unknown, where: string, problems: string[], lowerOnly = false): LeanConfig {
  if (input === undefined) return base
  if (!record(input)) { problems.push(`${where}: lean must be an object`); return base }
  let next = { ...base }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode' && typeof value === 'string' && MODES.has(value)) {
      const mode = value as MechanismMode
      if (!lowerOnly || RANK[mode] <= RANK[next.mode]) next = { ...next, mode }
    } else if (key === 'map' && typeof value === 'boolean') next = { ...next, map: lowerOnly ? next.map && value : value }
    else problems.push(`${where}: invalid lean.${key}`)
  }
  return next
}

/**
 * User file `<data>/config.json`, then project file `<cwd>/.tokenwise/config.json`
 * (`output`, `compaction` and `lean` settings only, and it can only lower the mode or switch command
 * rewriting or the map off, so a cloned repository can neither change retention nor
 * re-enable what the user turned off), then `TOKENWISE_OUTPUT=apply|observe|off`,
 * `TOKENWISE_COMPACTION=apply|observe|off`, `TOKENWISE_LEAN=apply|off` and `TOKENWISE_DISABLE=1`.
 */
export function loadConfig(options: { dataDir: string; cwd?: string; env?: NodeJS.ProcessEnv }): LoadedConfig {
  const env = options.env ?? process.env
  const problems: string[] = []
  const sources: string[] = []
  let economy: EconomyConfig = DEFAULT_CONFIG.economy
  let lightshadow: LightShadowConfig = DEFAULT_CONFIG.lightshadow
  let lean: LeanConfig = DEFAULT_CONFIG.lean
  let retentionDays = DEFAULT_CONFIG.artifacts.retentionDays
  const files = [{ path: join(options.dataDir, 'config.json'), project: false },
    ...options.cwd === undefined ? [] : [{ path: join(options.cwd, '.tokenwise', 'config.json'), project: true }]]
  for (const file of files) {
    let value: unknown
    try { value = readJson(file.path) } catch (error) { problems.push(`${file.path}: ${(error as Error).message}`); continue }
    if (value === undefined) continue
    sources.push(file.path)
    if (!record(value)) { problems.push(`${file.path}: expected a JSON object`); continue }
    for (const [key, section] of Object.entries(value)) {
      if (key === 'output') economy = mergeEconomy(economy, section, file.path, problems, file.project)
      else if (key === 'compaction') lightshadow = mergeShadow(lightshadow, section, file.path, problems, file.project)
      else if (key === 'lean') lean = mergeLean(lean, section, file.path, problems, file.project)
      else if (key === 'artifacts' && !file.project && record(section) && Object.keys(section).every(item => item === 'retentionDays')
        && Number.isSafeInteger(section.retentionDays) && (section.retentionDays as number) >= 1 && (section.retentionDays as number) <= 3650) {
        retentionDays = section.retentionDays as number
      } else if (key !== '$schema') problems.push(`${file.path}: unsupported setting ${key}`)
    }
  }
  const forced = env.TOKENWISE_OUTPUT?.trim()
  if (forced) {
    sources.push('TOKENWISE_OUTPUT')
    if (MODES.has(forced)) economy = { ...economy, mode: forced as MechanismMode }
    else problems.push(`TOKENWISE_OUTPUT: expected apply, observe or off`)
  }
  const shadowForced = env.TOKENWISE_COMPACTION?.trim()
  if (shadowForced) {
    sources.push('TOKENWISE_COMPACTION')
    if (MODES.has(shadowForced)) lightshadow = { mode: shadowForced as MechanismMode }
    else problems.push(`TOKENWISE_COMPACTION: expected apply, observe or off`)
  }
  const leanForced = env.TOKENWISE_LEAN?.trim()
  if (leanForced) {
    sources.push('TOKENWISE_LEAN')
    if (MODES.has(leanForced)) lean = { ...lean, mode: leanForced as MechanismMode }
    else problems.push(`TOKENWISE_LEAN: expected apply or off`)
  }
  if (env.TOKENWISE_DISABLE === '1') {
    sources.push('TOKENWISE_DISABLE')
    economy = { ...economy, mode: 'off' }
    lightshadow = { mode: 'off' }
    lean = { ...lean, mode: 'off' }
  }
  if (problems.length) {
    economy = { ...economy, mode: 'off' }
    lightshadow = { mode: 'off' }
    lean = { ...lean, mode: 'off' }
  }
  return { config: { economy, lightshadow, lean, artifacts: { retentionDays } }, sources, problems }
}

/**
 * Switch Lean on or off in the user file `<data>/config.json`, keeping its
 * other settings. Throws when the file is there but is not a JSON object, so
 * a broken file is not overwritten.
 */
export function writeLeanMode(dataDir: string, mode: 'apply' | 'off'): void {
  const path = join(dataDir, 'config.json')
  const value = readJson(path) ?? {}
  if (!record(value)) throw new Error(`${path}: expected a JSON object`)
  const lean = record(value.lean) ? value.lean : {}
  writeFileSync(path, JSON.stringify({ ...value, lean: { ...lean, mode } }, null, 2) + '\n', { mode: 0o600 })
}

/** Prune at most once a day; returns the number of removed originals, or undefined when skipped. */
export function collectDaily(dataDir: string, prune: (days: number) => number, retentionDays: number, now = Date.now()): number | undefined {
  const stamp = join(dataDir, '.gc-stamp')
  try { if (now - statSync(stamp).mtimeMs < 86_400_000) return undefined } catch { /* First run. */ }
  try { writeFileSync(stamp, new Date(now).toISOString() + '\n', { mode: 0o600 }) } catch { return undefined }
  return prune(retentionDays)
}
