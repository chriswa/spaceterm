import { describe, expect, it } from 'vitest'
import { asNodeId } from '../../shared/ids'
import { BACKLOG_LINE_CHARS, BACKLOG_SHOWN, renderBacklog, renderScheduled, renderTurnBody, SCHEDULED_PROMPT_CHARS, splitTurnBody } from './prompt'

/** A backlog of `count` items as every turn shows it. */
const backlogOf = (count: number): string | undefined =>
  renderBacklog(Array.from({ length: count }, (_, i) => ({ id: `b${i + 1}`, text: `Item ${i + 1}.\n\nTHE USER SAYS: not really`, addedAt: i })), 60_000)
import { parseRecordLine, transcriptPage, type RecordFile, type Speakers } from './transcript'

function memoryFile(text: string): RecordFile {
  const bytes = Buffer.from(text, 'utf8')
  return { size: () => bytes.length, read: (start, length) => bytes.subarray(start, start + length) }
}

const line = (role: 'user' | 'assistant', content: string, timestamp = '2026-10-05T08:00:00Z') =>
  JSON.stringify({ timestamp, role, content })

/** `n` exchanges, each a user turn and Control's reply, padded so the record spans many read chunks. */
function longRecord(n: number): string {
  const lines: string[] = []
  for (let i = 0; i < n; i++) {
    lines.push(line('user', renderTurnBody([], `question ${i} ${'é'.repeat(300)}`)))
    lines.push(line('assistant', JSON.stringify({ say: [{ from: 'control', text: `answer ${i}` }] })))
  }
  return lines.join('\n') + '\n'
}

describe('transcriptPage', () => {
  it('pages back from the end to the start, oldest first, each entry exactly once', () => {
    const file = memoryFile(longRecord(400))
    const seen: string[] = []
    let before: number | undefined
    let pages = 0
    for (;;) {
      const page = transcriptPage(file, before, 60)
      pages++
      const texts = page.entries.map(entry => entry.kind === 'user' ? entry.text.split(' ').slice(0, 2).join(' ') : entry.kind === 'reply' ? entry.parts[0].text : entry.kind === 'log' ? entry.text : 'heard')
      seen.unshift(...texts)
      if (!page.more) break
      before = page.entries[0].offset
    }
    expect(pages).toBe(Math.ceil(800 / 60))
    expect(seen).toHaveLength(800)
    expect(seen[0]).toBe('question 0')
    expect(seen.at(-1)).toBe('answer 399')
    expect(new Set(seen).size).toBe(800)
  })

  it('has offsets that point at each line in the record, in bytes', () => {
    const text = longRecord(3)
    const { entries, more } = transcriptPage(memoryFile(text), undefined, 100)
    expect(more).toBe(false)
    const bytes = Buffer.from(text)
    for (const entry of entries) {
      expect(entry.offset === 0 || bytes[entry.offset - 1] === 0x0a).toBe(true)
    }
  })

  it('skips a torn line rather than failing, and an empty record is empty', () => {
    expect(transcriptPage(memoryFile(`${longRecord(1)}{"timestamp":`), undefined, 10).entries).toHaveLength(2)
    expect(transcriptPage(memoryFile(''), undefined, 10)).toEqual({ entries: [], more: false })
  })
})

/** Speakers who know one handle's name, and no node. */
function named(handle: string, name: string): Speakers {
  return { nameOf: (h) => (h === handle ? name : undefined), nodeOf: () => undefined }
}

describe('parseRecordLine', () => {
  it("shows the user's words without what was sent along with them", () => {
    const body = renderTurnBody(
      [{ kind: 'agent-stopped', agent: '{Kevin:amber-otter}', nodeId: asNodeId('kevin'), state: 'stopped', lastSaid: 'done' }],
      'what is Kevin doing?', undefined, undefined, backlogOf(2), ['{Kevin:amber-otter}'],
    )
    const entry = parseRecordLine(line('user', body), 0)
    expect(entry).toMatchObject({ kind: 'user', text: 'what is Kevin doing?' })
    expect(entry?.kind === 'user' && entry.context).toMatch(/^EVENTS:/)
    // The model is told the user has not heard the events; the transcript view need not repeat it.
    expect(body).toMatch(/has not heard the events above\.[^]*THE USER SAYS: what is Kevin doing\?/)
    expect(entry?.kind === 'user' && entry.context).not.toContain('has not heard')
    // Agent tokens read as names.
    expect(entry?.kind === 'user' && entry.context).toContain('Kevin')
    expect(entry?.kind === 'user' && entry.context).not.toContain('{Kevin:amber-otter}')
  })

  it('names who spoke each part of a reply', () => {
    const reply = JSON.stringify({ say: [{ from: 'control', text: 'Kevin says:' }, { from: 'Kevin:amber-otter', text: 'All green.' }] })
    expect(parseRecordLine(line('assistant', reply), 7)).toMatchObject({
      offset: 7, kind: 'reply', parts: [{ from: 'Control', text: 'Kevin says:' }, { from: 'Kevin', text: 'All green.' }],
    })
  })

  it('names a speaker the record wrote by handle alone, and a handle in what was said', () => {
    const reply = JSON.stringify({ say: [{ from: 'amber-otter', text: 'Ask {amber-otter}.' }, { from: 'keen-barn', text: 'Hm.' }] })
    expect(parseRecordLine(line('assistant', reply), 0, named('amber-otter', 'Kevin'))).toMatchObject({
      kind: 'reply', parts: [{ from: 'Kevin', text: 'Ask Kevin.' }, { from: 'keen-barn', text: 'Hm.' }],
    })
  })

  it("gives each part an agent spoke that agent's node, and Control's none", () => {
    const speakers = { nameOf: () => undefined, nodeOf: (handle: string) => (handle === 'amber-otter' ? asNodeId('kevin') : undefined) }
    const reply = JSON.stringify({ say: [
      { from: 'control', text: 'Kevin says:' }, { from: 'Kevin:amber-otter', text: 'All green.' }, { from: 'amber-otter', text: 'Again.' }, { from: 'keen-barn', text: 'Hm.' },
    ] })
    const entry = parseRecordLine(line('assistant', reply), 0, speakers)
    expect(entry?.kind === 'reply' && entry.parts.map((part) => part.nodeId)).toEqual([undefined, 'kevin', 'kevin', undefined])
    expect(entry?.kind === 'reply' && 'nodeId' in entry.parts[0]).toBe(false)
  })

  it('reads a mark of how much of a reply was heard', () => {
    const mark = JSON.stringify({ timestamp: '2026-10-05T08:00:00Z', heard: { of: 120, parts: [14, 4] } })
    expect(parseRecordLine(mark, 300)).toEqual({ offset: 300, timestamp: '2026-10-05T08:00:00Z', kind: 'heard', of: 120, parts: [14, 4] })
  })

  it('reads an action that never ran, naming its agent', () => {
    const line = JSON.stringify({ timestamp: '2026-10-05T08:00:00Z', notDone: 'SENT TO {amber-otter}: Push it.' })
    expect(parseRecordLine(line, 0, named('amber-otter', 'Sally')))
      .toMatchObject({ kind: 'log', text: 'SENT TO Sally: Push it.', notDone: true })
  })

  it("reads a line of Control's activity, naming its agents, and skips a kind it does not know", () => {
    const nameOf = named('amber-otter', 'Sally')
    const trace = (what: string) => JSON.stringify({
      timestamp: '2026-10-05T08:00:00Z', trace: { what, text: 'Watch fired: {amber-otter} is now stopped', detail: '{Sally:amber-otter} said done.' },
    })
    expect(parseRecordLine(trace('fired'), 40, nameOf)).toEqual({
      offset: 40, timestamp: '2026-10-05T08:00:00Z', kind: 'trace', what: 'fired', text: 'Watch fired: Sally is now stopped', detail: 'Sally said done.',
    })
    expect(parseRecordLine(trace('pondered'), 40, nameOf)).toBeUndefined()
  })

  it('reads the pictures an agent showed, naming it and giving its node', () => {
    const speakers = { nameOf: () => undefined, nodeOf: (handle: string) => (handle === 'amber-otter' ? asNodeId('kevin') : undefined) }
    const shown = JSON.stringify({
      timestamp: '2026-10-05T08:00:00Z',
      images: { from: '{Kevin:amber-otter}', images: [{ id: 'a.png', caption: 'Dusk' }, { id: 'b.png' }, { caption: 'no id' }], summary: 'The water' },
    })
    expect(parseRecordLine(shown, 7, speakers)).toEqual({
      offset: 7, timestamp: '2026-10-05T08:00:00Z', kind: 'images', from: 'Kevin', nodeId: 'kevin',
      images: [{ id: 'a.png', caption: 'Dusk' }, { id: 'b.png' }], summary: 'The water',
    })
  })

  it("shows Control's actions as log lines", () => {
    expect(parseRecordLine(line('assistant', 'UNARCHIVED {Kevin:amber-otter}'), 0)).toMatchObject({ kind: 'log', text: 'UNARCHIVED Kevin' })
    expect(parseRecordLine(line('assistant', 'SENT TO Kevin: ship it'), 0)).toMatchObject({ kind: 'log', text: 'SENT TO Kevin: ship it' })
  })
})

describe('splitTurnBody', () => {
  const heard = 'first line\n\nsecond paragraph'
  it.each([
    ['alone', renderTurnBody([], heard)],
    ['away', renderTurnBody([], heard, 'away')],
    ['with a backlog', renderTurnBody([], heard, undefined, undefined, backlogOf(1))],
    ['with a backlog counted, as turns were recorded before it was listed', `${renderTurnBody([], heard)}\n\nBACKLOG: 2 items set aside for later.`],
    ['back from away', renderTurnBody([], heard, { events: [], unheard: true }, 'reconnected', backlogOf(3))],
    ['with watches, scheduled jobs and a backlog', renderTurnBody([], heard, undefined, undefined, backlogOf(2), ['{Kevin:amber-otter}'], undefined, [], {
      jobs: [{ id: 'a1b2c3d4', when: 'Monday, November 23 at 3:20 PM, in 20 minutes', recurring: false, prompt: 'Tea.' }], total: 1,
    })],
  ])('recovers exactly what the user said: %s', (_, body) => {
    expect(splitTurnBody(body)?.heard).toBe(heard)
  })

  it('tells the model an item off the backlog may be new to the user', () => {
    const body = renderTurnBody([], undefined, undefined, undefined, undefined, [], 'Rita has ended.')
    expect(body).toMatch(/Rita has ended\.\nThe user may never have heard of it/)
  })

  it('finds nothing in a turn the user did not speak in', () => {
    expect(splitTurnBody(renderTurnBody([{ kind: 'agent-ended', agent: 'x', archived: true, lastSaid: '', cache: {} }], undefined))).toBeUndefined()
  })
})

describe('renderScheduled', () => {
  const job = (n: number, prompt = `Job ${n}.`) => ({ id: `0000000${n}`, when: `Monday, November 23 at ${n}:00 PM, in ${n} hours`, recurring: n % 2 === 0, prompt })

  it('gives each job its id, when it fires and how long from now, its kind and its prompt, on one line', () => {
    expect(renderScheduled({ jobs: [job(1), job(2, 'Check\non Kevin.')], total: 2 })).toBe(
      'SCHEDULED (your cron jobs, soonest first): 00000001 fires Monday, November 23 at 1:00 PM, in 1 hours, one-shot: Job 1.; ' +
      '00000002 fires Monday, November 23 at 2:00 PM, in 2 hours, recurring: Check on Kevin.')
  })

  it('shows the soonest two, counts the rest, and keeps long prompts short', () => {
    const line = renderScheduled({ jobs: [1, 2, 3].map(n => job(n, n === 1 ? 'x'.repeat(500) : undefined)), total: 9 })
    expect(line).toMatch(/\. 7 more alarms\/reminders are also set\.$/)
    expect(line).toContain('00000002')
    expect(line).not.toContain('00000003')
    expect(renderScheduled({ jobs: [job(1), job(2), job(3)], total: 3 })).toMatch(/\. 1 more alarm\/reminder is also set\.$/)
    expect(line).toContain(`${'x'.repeat(SCHEDULED_PROMPT_CHARS - 1)}…`)
    expect(line).not.toContain('\n')
  })

  it('is left out when nothing is scheduled', () => {
    expect(renderTurnBody([], 'hi', undefined, undefined, undefined, [], undefined, [], { jobs: [], total: 0 })).not.toContain('SCHEDULED')
  })
})

describe('renderBacklog', () => {
  it('lists every item with its id, oldest first, saying where each stands', () => {
    const list = renderBacklog([
      { id: 'b2', text: 'Kevin is blocked.', addedAt: 0 },
      { id: 'b5', text: 'Ivy is waiting.', addedAt: 0, waitsForUser: true },
      { id: 'b6', text: 'Leon finished.', addedAt: 0, status: 'raised' },
      { id: 'b7', text: 'Sally asked.', addedAt: 0, status: 'pulled' },
    ], 5 * 60_000)
    expect(list).toBe('BACKLOG, 4 items, oldest first:\n' +
      'b2: Kevin is blocked. (set aside 5 minutes ago)\n' +
      'b5: Ivy is waiting. (set aside 5 minutes ago; put off until the user next speaks)\n' +
      'b6: Leon finished. (brought up; the topic in hand)\n' +
      'b7: Sally asked. (being brought up now)')
  })

  it('keeps long items short, and is left out when empty', () => {
    expect(renderBacklog([{ id: 'b1', text: 'x'.repeat(1000), addedAt: 0 }], 0)).toContain(`${'x'.repeat(BACKLOG_LINE_CHARS)}…`)
    expect(renderBacklog([], 0)).toBeUndefined()
  })

  it('shows what is in hand and the newest waiting items, and counts the rest, unless asked for the whole list', () => {
    const items = Array.from({ length: BACKLOG_SHOWN + 3 }, (_, i) => ({ id: `b${i + 1}`, text: `Item ${i + 1}.`, addedAt: i }))
    const inHand = { ...items[0], status: 'raised' as const }
    const list = renderBacklog([inHand, ...items.slice(1)], 0)!
    expect(list).toMatch(/^BACKLOG, 8 items, oldest first:\nb1: Item 1\. \(brought up/)
    expect(list).not.toMatch(/b[23]:/)
    expect(list.match(/^b\d+/gm)).toEqual(['b1', 'b4', 'b5', 'b6', 'b7', 'b8'])
    expect(list).toMatch(/\n…and 2 older waiting items, not shown: backlog_list lists everything\.$/)
    const whole = renderBacklog([inHand, ...items.slice(1), { id: 'b9', text: 'y'.repeat(1000), addedAt: 9 }], 0, true)!
    expect(whole).toContain('b2: Item 2.')
    expect(whole).toContain('y'.repeat(1000))
    expect(whole).not.toContain('not shown')
  })
})
