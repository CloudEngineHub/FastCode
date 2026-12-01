import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createPolicy, decideShellProjection, estimateTokens } from '../src/index.ts'

describe('estimateTokens', () => {
  it('keeps four ASCII characters per token', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('a'.repeat(401))).toBe(101)
  })

  it('counts other characters by what a tokenizer spends on them', () => {
    expect(estimateTokens('中文测试')).toBe(4)
    expect(estimateTokens('é')).toBe(1)
    expect(estimateTokens('😀')).toBe(2)
    expect(estimateTokens('⎯')).toBe(2)
    expect(estimateTokens('⎯'.repeat(40))).toBe(80)
    expect(estimateTokens('─'.repeat(80))).toBe(10)
    expect(estimateTokens('中中中中中中中中')).toBe(1)
  })

  it('shows the saving of a failing vitest run close to what the model is spared', () => {
    const text = readFileSync(new URL('./fixtures/js/vitest-fail-many.txt', import.meta.url), 'utf8')
    const decision = decideShellProjection({ command: 'npx vitest run', exitCode: 1, rendered: text, stdout: { start: 0, text } }, { policy: createPolicy() })
    expect(decision.kind).toBe('project')
    if (decision.kind !== 'project') return
    const share = 1 - decision.projectedTokens / decision.rawTokens
    expect(share).toBeGreaterThan(0.25)
    expect(share).toBeLessThan(0.32)
  })
})
