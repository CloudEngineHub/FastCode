import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileArtifactStore, FileJournal } from '@tokenwise/store'
import type { RequestContext } from '../src/v2.ts'
import { createTokenWise } from '../src/plugin.ts'
import { collapseRepeatReads } from '../src/repeat.ts'
import type { OpenCodeMessage } from '../src/shadow.ts'

const dirs: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'tokenwise-opencode-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// OpenCode 1.19's read output: the path, then numbered lines, then a footer.
const body = (extra = '') => `<path>/w/a.ts</path>\n<type>file</type>\n<content>\n${Array.from({ length: 60 }, (_, i) => `${i + 1}: export const v${i} = ${i}`).join('\n')}${extra}\n(End of file - total 60 lines)\n</content>`
let calls = 0
const read = (output = body(), extra: Record<string, unknown> = {}): OpenCodeMessage => ({ info: { id: `m${++calls}`, sessionID: 'ses_1', role: 'assistant' },
  parts: [{ type: 'tool', tool: 'read', callID: `call_${calls}`, state: { status: 'completed', input: { filePath: '/w/a.ts' }, output, ...extra } }] })
const outputs = (messages: readonly OpenCodeMessage[]) => messages.map(message => (message.parts[0]!.state!.output as string).slice(0, 12))

describe('OpenCode: a read repeated in what is about to be sent', () => {
  it('equates omitted and explicit first lines only in the same session and above the savings threshold', () => {
    const first = () => read(body(), { input: { filePath: '/w/a.ts', offset: 1 } })
    const other = { ...read(), info: { sessionID: 'ses_2' } }
    expect(collapseRepeatReads([first(), read()]).map(r => r.collapsed)).toEqual([false, true])
    expect(collapseRepeatReads([read(), other]).map(r => r.collapsed)).toEqual([false, false])
    expect(collapseRepeatReads([{ ...read(), info: {} }, { ...read(), info: {} }]).map(r => r.collapsed)).toEqual([false, false])
    expect(collapseRepeatReads([read(), read()], 1000).map(r => r.collapsed)).toEqual([false, false])
  })

  it('goes as a note while the earlier read is in the list, alternating with the text, and never edits what OpenCode keeps', () => {
    const kept = [read(), read(), read(), read()]
    const sent = [...kept]
    const result = collapseRepeatReads(sent)
    expect(outputs(sent)).toEqual(['<path>/w/a.t', '[TokenWise: ', '<path>/w/a.t', '[TokenWise: '])
    expect(result.map(item => item.collapsed)).toEqual([false, true, false, true])
    expect(outputs(kept)).toEqual(['<path>/w/a.t', '<path>/w/a.t', '<path>/w/a.t', '<path>/w/a.t'])
    // Once the earlier read is gone from the list (a compaction), the repeat is sent whole again.
    const later = [read(), read(), read()].slice(1)
    collapseRepeatReads(later)
    expect(outputs(later)).toEqual(['<path>/w/a.t', '[TokenWise: '])
  })

  it('leaves a changed file, a pruned earlier read, another range or a short file whole', () => {
    const changed = [read(), read(body('\n61: export const extra = 1'))]
    const pruned = [read(body(), { time: { compacted: 1 } }), read()]
    const range = [read(), { ...read(), parts: [{ ...read().parts[0]!, state: { status: 'completed', input: { filePath: '/w/a.ts', offset: 10 }, output: body() } }] }]
    const short = [read('x'), read('x')]
    for (const list of [changed, pruned, range, short]) {
      collapseRepeatReads(list)
      expect(outputs(list).some(text => text.startsWith('[TokenWise'))).toBe(false)
    }
  })

  it('in the plugin: notes in the request, each read journaled once, other tools journaled as they are', async () => {
    const home = temp()
    const hooks = await createTokenWise({ env: { TOKENWISE_HOME: home } })({ directory: temp() })
    const conversation = [read(), read()]
    for (let request = 0; request < 2; request++) {
      const output = { messages: [...conversation] }
      await hooks['experimental.chat.messages.transform']!({}, output)
      expect(outputs(output.messages)).toEqual(['<path>/w/a.t', '[TokenWise: '])
    }
    await hooks['tool.execute.after']!({ tool: 'webfetch', sessionID: 'ses_1', callID: 'w1', args: { url: 'https://example.com' } }, { output: 'page text' })
    const records = readdirSync(join(home, 'journal', 'opencode')).flatMap(file => readFileSync(join(home, 'journal', 'opencode', file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    expect(records.map(record => [record.tool, record.outcome, record.filter ?? record.reason])).toEqual([
      ['read', 'passed', 'no-filter-match'], ['read', 'projected', 'repeat-read'], ['webfetch', 'passed', 'no-filter-match']])
  })
})

describe('OpenCode 2: read results in the model request', () => {
  const text = 'Read file a.ts, lines 1-60\n' + Array.from({ length: 60 }, (_, i) => `${i + 1}: export const v${i} = ${i}`).join('\n')
  function pair(id: string, value = text, range = {}, type = 'text'): RequestContext['messages'] {
    const tool = { id, name: 'read', providerExecuted: false }
    return [
      { role: 'assistant', content: [{ ...tool, type: 'tool-call', input: { path: 'a.ts', ...range } }] },
      { role: 'tool', content: [{ ...tool, type: 'tool-result', result: { type, value } }] },
    ]
  }
  async function setup(home: string, mode = 'apply', hook = 'context', compaction = 'apply') {
    let transform: ((event: RequestContext) => void) | undefined
    await createTokenWise({ env: { TOKENWISE_HOME: home, TOKENWISE_OUTPUT: mode, TOKENWISE_COMPACTION: compaction } })({
      directory: temp(), v2Session: { async hook(name, callback) { if (name === hook) transform = callback } },
    })
    return transform
  }
  const values = ({ messages }: RequestContext) => messages.filter(m => m.role === 'tool').map(m => m.content[0]!.result!.value)

  it('shortens only the outgoing copy, preserves the next reread, and saves a repeat once across restarts', async () => {
    const home = temp()
    const messages = [...pair('a'), ...pair('b', text, { offset: 1 }), ...pair('c')]
    for (const transform of [await setup(home), await setup(home)]) {
      const event = { sessionID: 's', messages }
      transform!(event)
      expect(values(event)).toEqual([text, expect.stringContaining('[TokenWise: a.ts'), text])
      expect(values({ sessionID: 's', messages })).toEqual([text, text, text])
      const pruned = { sessionID: 's', messages: messages.slice(2, 4) }
      transform!(pruned)
      expect(values(pruned)).toEqual([text])
    }
    const rows = new FileJournal(home).read({ host: 'opencode', sessionId: 's' })
    expect(rows).toMatchObject([{ callId: 'b', outcome: 'projected', filter: 'repeat-read' }])
    const row = rows[0]!
    if (row.type !== 'economy/decision' || row.outcome !== 'projected' || !row.raw?.stored) throw Error('Missing original')
    expect(new FileArtifactStore(home).read(row.raw.sha256)).toBe(text)
  })

  it('checks the compaction span independently and leaves the host summary in control', async () => {
    const home = temp()
    const compact = (await setup(home, 'apply', 'compaction'))!
    const messages = [...pair('a'), ...pair('b')]
    const event = { sessionID: 's', messages }
    compact(event)
    expect(values(event)).toEqual([text, expect.stringContaining('[TokenWise: a.ts')])
    expect(event).not.toHaveProperty('result')
    const recent = { sessionID: 's', messages: messages.slice(2) }
    compact(recent)
    expect(values(recent)).toEqual([text])
    expect(await setup(home, 'apply', 'compaction', 'off')).toBeUndefined()
    expect(await setup(home, 'off', 'compaction')).toBeUndefined()
  })

  it('matches the explicit V2 default limit in either order, preserving other limits and changed content', async () => {
    const transform = (await setup(temp()))!
    const explicit = pair('a', text, { limit: 2000 })
    for (const messages of [[...explicit, ...pair('b')], [...pair('b'), ...explicit]]) {
      const event = { sessionID: 's', messages }
      transform(event)
      expect(values(event)).toEqual([text, expect.stringContaining('[TokenWise: a.ts')])
    }
    for (const other of [pair('c', text, { limit: 1999 }), pair('c', text + '!'), pair('c', text, { offset: 2 })]) {
      const messages = [...explicit, ...other]
      const event = { sessionID: 's', messages }
      transform(event)
      expect(event.messages).toBe(messages)
    }
  })

  it('requires a matching call, range and successful text in the same request', async () => {
    const transform = (await setup(temp()))!
    transform({ sessionID: 'other', messages: pair('a') })
    for (const messages of [
      pair('b'), [...pair('a'), ...pair('b', text + '!')], [...pair('a'), ...pair('b', text, { limit: 60 })],
      [...pair('a'), ...pair('b').slice(1)], [...pair('a', text, {}, 'error'), ...pair('b')],
      [...pair('a'), ...pair('b', text, {}, 'content')], [...pair('a', 'tiny'), ...pair('b', 'tiny')],
    ]) {
      const event = { sessionID: 's', messages }
      transform(event)
      expect(event.messages).toBe(messages)
    }
  })

  it('leaves both reads whole on a failed save and skips registration outside apply mode', async () => {
    const home = temp()
    const transform = (await setup(home))!
    writeFileSync(join(home, 'artifacts'), 'not a directory')
    const event = { sessionID: 's', messages: [...pair('a'), ...pair('b')] }
    transform(event)
    expect(values(event)).toEqual([text, text])
    for (const mode of ['off', 'observe']) expect(await setup(temp(), mode)).toBeUndefined()
  })
})
