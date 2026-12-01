/**
 * Default token estimate. ASCII text keeps the four-characters-per-token
 * density used by DeepSeek Harness and most agent hosts. Other characters
 * cost more: BPE vocabularies hold most of them (CJK, full-width punctuation,
 * accented letters) as about one token each, astral characters (emoji) as
 * two or more, and Miscellaneous Technical symbols such as vitest's `⎯` rules
 * not at all, so each of those is three byte tokens (counted as two, to stay
 * conservative). A run of four or more of one such character (a `─` table
 * border) is merged by the tokenizer and costs about one token per eight.
 * Adapters pass the host's own meter when one exists; admission compares raw
 * and projected text with the same estimator, so only the relative size matters.
 */
export function estimateTokens(text: string): number {
  let ascii = 0, other = 0
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index)
    if (code < 0x80) {
      ascii++
      index++
      continue
    }
    const point = text.codePointAt(index)!
    const width = point > 0xffff ? 2 : 1
    let run = 1
    while (text.codePointAt(index + run * width) === point) run++
    const cost = characterCost(point)
    other += run >= 4 && cost === 1 ? Math.ceil(run / 8) : run * cost
    index += run * width
  }
  return Math.ceil(ascii / 4 + other)
}

function characterCost(point: number): number {
  if (point >= 0x2300 && point <= 0x23ff) return 2
  if (point > 0xffff) return 2
  return 1
}

export type TokenEstimator = (text: string) => number
