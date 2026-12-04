import { describe, expect, it } from 'vitest'
import { asNodeId } from '../../shared/ids'
import {
  ageWords, Backlog, cacheNote, COLD_SOON_MS, jevBacklogJudge, jevBacklogRequest, MAX_BACKLOG, MAX_ITEM_CHARS, pickNext, readBacklogJudgement,
  type BacklogContext, type BacklogState,
} from './backlog'

function memoryStore(initial?: string) {
  const store = { json: initial, load: () => store.json, save: (json: string) => { store.json = json } }
  return store
}

const ctx: BacklogContext = {
  conversation: 'THE USER SAYS: Yeah.\nYOU: {"say":[{"from":"control","text":"Sending those answers to Dean."}]}',
  items: [
    { text: '{Leon:fern-hippo} finished the go-quiet follow-up; the user talked over its report.', age: '4 minutes ago' },
    { text: '{Dean:stormy-glove} asked two questions the user has not answered.', age: '1 minute ago' },
  ],
}

describe('Backlog', () => {
  const texts = (backlog: Backlog) => backlog.all().map(item => `${item.id} ${item.text}${item.status ? ` ${item.status}` : ''}`)

  it('gives each item an id, never reused, across a restart', () => {
    const store = memoryStore()
    const backlog = new Backlog({ store })
    expect(backlog.add('first', 1).item.id).toBe('b1')
    expect(backlog.add('second', 2).item.id).toBe('b2')
    backlog.close(['b2'])
    const reloaded = new Backlog({ store })
    expect(reloaded.add('third', 3).item.id).toBe('b3')
    expect(texts(reloaded)).toEqual(['b1 first', 'b3 third'])
  })

  it('takes items for a reply by id, raises them once said, and keeps them on the list as the topic in hand', () => {
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('first', 1)
    backlog.add('second', 2)
    const taken = backlog.take(['b2', 'b9'])
    expect(taken.map(item => item.id)).toEqual(['b2'])
    expect(texts(backlog)).toEqual(['b1 first', 'b2 second pulled'])
    // Only a waiting item can be taken.
    expect(backlog.take(['b2'])).toEqual([])
    backlog.settle(taken)
    expect(texts(backlog)).toEqual(['b1 first', 'b2 second raised'])
    expect(backlog.size).toBe(1)
    // Not done with until the user has answered it.
    expect(backlog.finishAnswered()).toEqual([])
    backlog.heard()
    expect(texts(backlog)).toEqual(['b1 first', 'b2 second answered'])
    expect(backlog.answered).toBe(1)
    expect(backlog.finishAnswered().map(item => item.id)).toEqual(['b2'])
    expect(texts(backlog)).toEqual(['b1 first'])
  })

  it('puts back, to wait for the user, what a reply took but said nothing of', () => {
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('Ivy is waiting', 1)
    backlog.restore(backlog.take(['b1']), true)
    expect(backlog.all()).toEqual([{ id: 'b1', text: 'Ivy is waiting', addedAt: 1, waitsForUser: true }])
    expect(backlog.ready).toBe(0)
  })

  it('puts back an item a reply never said, in its place, and back to waiting after a restart mid-turn', () => {
    const store = memoryStore()
    const backlog = new Backlog({ store })
    backlog.add('old', 1)
    backlog.add('middle', 2)
    backlog.add('new', 3)
    const taken = backlog.take(['b2'])
    expect(texts(new Backlog({ store }))).toEqual(['b1 old', 'b2 middle', 'b3 new'])
    backlog.restore(taken)
    expect(texts(backlog)).toEqual(['b1 old', 'b2 middle', 'b3 new'])
  })

  it('rewrites an item in place, to be told again, but not one being said', () => {
    const kevin = asNodeId('kevin-surface')
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('Kevin is blocked', 1)
    backlog.add('Leon finished', 2)
    backlog.settle(backlog.take(['b1']))
    expect(backlog.rewrite('b1', 'Kevin is blocked again', [kevin])).toEqual({ id: 'b1', text: 'Kevin is blocked again', addedAt: 1, agents: [kevin] })
    expect(texts(backlog)).toEqual(['b1 Kevin is blocked again', 'b2 Leon finished'])
    backlog.take(['b2'])
    expect(backlog.rewrite('b2', 'Leon finished twice')).toBeUndefined()
    expect(backlog.rewrite('b7', 'gone')).toBeUndefined()
  })

  it('closes items for good, whatever their status', () => {
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('waiting', 1)
    backlog.add('raised', 2)
    backlog.settle(backlog.take(['b2']))
    expect(backlog.close(['b1', 'b2', 'b5']).map(item => item.id)).toEqual(['b1', 'b2'])
    expect(backlog.all()).toEqual([])
  })

  it('puts off a raised item: waiting again, in its place, until the user is heard', () => {
    const store = memoryStore()
    const backlog = new Backlog({ store })
    backlog.add('Ivy is waiting', 1)
    backlog.add('Leon finished', 2)
    backlog.settle(backlog.take(['b1']))
    expect(backlog.later(['b1']).map(item => item.id)).toEqual(['b1'])
    expect(backlog.all()[0]).toEqual({ id: 'b1', text: 'Ivy is waiting', addedAt: 1, waitsForUser: true })
    expect(backlog.ready).toBe(1)
    const reloaded = new Backlog({ store })
    expect(reloaded.ready).toBe(1)
    reloaded.heard()
    expect(reloaded.ready).toBe(2)
  })

  it('tells clients only what is still to be told, and announces it whenever that changes', () => {
    const store = memoryStore()
    new Backlog({ store }).add('already there', 1)
    const sizes: number[] = []
    const backlog = new Backlog({ store, onChange: ({ count }) => sizes.push(count) })
    backlog.add('second', 2)
    const taken = backlog.take(['b1', 'b2'])
    backlog.settle(taken.slice(0, 1))
    backlog.restore(taken.slice(1))
    backlog.heard()
    backlog.finishAnswered()
    backlog.close(['b2'])
    expect(sizes).toEqual([2, 1, 0])
  })

  it('announces what is on it when that changes but its size does not', () => {
    const announced: string[][] = []
    const watched = new Backlog({ store: memoryStore(), onChange: ({ items }) => announced.push(items.map(item => item.text)) })
    for (let i = 0; i < MAX_BACKLOG; i++) watched.add(`item ${i}`, i)
    announced.length = 0
    watched.add('newest', MAX_BACKLOG)
    expect(announced).toHaveLength(1)
    expect(announced[0][0]).toBe('item 1')
    expect(announced[0].at(-1)).toBe('newest')
  })

  it('lists its items for the user with agents by name', () => {
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('{Leon:fern-hippo} finished; {stormy-glove} has questions.', 5)
    expect(backlog.state.items).toEqual([{ text: 'Leon finished; stormy-glove has questions.', addedAt: 5 }])
    expect(backlog.all()[0].text).toBe('{Leon:fern-hippo} finished; {stormy-glove} has questions.')
  })

  it('announces being held or let go, and remembers it across a restart', () => {
    const store = memoryStore()
    const states: BacklogState[] = []
    const backlog = new Backlog({ store, onChange: (state) => states.push(state) })
    backlog.hold(true)
    backlog.hold(true)
    backlog.add('Leon finished', 1)
    expect(new Backlog({ store }).held).toBe(true)
    backlog.hold(false)
    const items = [{ text: 'Leon finished', addedAt: 1 }]
    expect(states).toEqual([{ count: 0, held: true, items: [] }, { count: 1, held: true, items }, { count: 1, held: false, items }])
    expect(new Backlog({ store }).held).toBe(false)
  })

  it('keeps the agents an item is about, and raised items, across a restart', () => {
    const store = memoryStore()
    const kevin = asNodeId('kevin-surface')
    const backlog = new Backlog({ store })
    backlog.add('{Kevin:amber-otter} finished', 7, [kevin])
    backlog.settle(backlog.take(['b1']))
    expect(new Backlog({ store }).all()).toEqual([{ id: 'b1', text: '{Kevin:amber-otter} finished', addedAt: 7, agents: [kevin], status: 'raised' }])
  })

  it('reads a file from before ids, with what a turn had taken back in its place', () => {
    const store = memoryStore(JSON.stringify({ items: [{ text: 'first', addedAt: 1 }, { text: 'third', addedAt: 3 }], out: [{ text: 'second', addedAt: 2 }] }))
    const backlog = new Backlog({ store })
    expect(texts(backlog)).toEqual(['b1 first', 'b3 second', 'b2 third'])
    expect(backlog.add('fourth', 4).item.id).toBe('b4')
    expect(JSON.parse(store.json!).out).toBeUndefined()
  })

  it('starts empty from a corrupt file', () => {
    expect(new Backlog({ store: memoryStore('{not json') }).size).toBe(0)
  })

  it('drops past the cap what has been told first, then the oldest waiting, and says which', () => {
    const backlog = new Backlog({ store: memoryStore() })
    for (let i = 0; i < MAX_BACKLOG; i++) expect(backlog.add(`item ${i}`, i).dropped).toEqual([])
    backlog.settle(backlog.take(['b5']))
    backlog.settle(backlog.take(['b8']))
    backlog.heard()
    backlog.settle(backlog.take(['b3']))
    expect(backlog.add('one too many', MAX_BACKLOG).dropped.map(item => item.text)).toEqual(['item 4'])
    expect(backlog.add('two too many', MAX_BACKLOG + 1).dropped.map(item => item.text)).toEqual(['item 7'])
    expect(backlog.add('three too many', MAX_BACKLOG + 2).dropped.map(item => item.text)).toEqual(['item 2'])
    expect(backlog.add('four too many', MAX_BACKLOG + 3).dropped.map(item => item.text)).toEqual(['item 0'])
    expect(backlog.all()).toHaveLength(MAX_BACKLOG)
  })

  it('trims an overlong item', () => {
    const backlog = new Backlog({ store: memoryStore() })
    backlog.add('x'.repeat(MAX_ITEM_CHARS * 2))
    expect(backlog.all()[0].text).toHaveLength(MAX_ITEM_CHARS)
  })
})

describe('pickNext', () => {
  it('takes the item Jev rates highest', async () => {
    expect(await pickNext(ctx, async () => [0.2, 0.8])).toEqual({ index: 1, reason: 'judged', probabilities: [0.2, 0.8] })
  })

  it('does not ask about a single item', async () => {
    let asked = false
    const one = { ...ctx, items: ctx.items.slice(0, 1) }
    expect(await pickNext(one, async () => { asked = true; return [1] })).toEqual({ index: 0, reason: 'only-one' })
    expect(asked).toBe(false)
  })

  it('falls back to the oldest when Jev cannot say', async () => {
    expect(await pickNext(ctx, async () => { throw new Error('jev exited with code 1') }))
      .toEqual({ index: 0, reason: 'judge-failed', error: 'jev exited with code 1' })
  })
})

describe('Jev request', () => {
  it('offers each item, with its age, as one option, against the recent conversation', () => {
    const request = jevBacklogRequest(ctx)
    expect(request.state).toEqual({ recent_conversation: ctx.conversation })
    const next = (request.questions as Record<string, { type: string; criteria: Record<string, string> }>).next
    expect(next.type).toBe('choice')
    expect(Object.keys(next.criteria)).toEqual(['b0', 'b1'])
    expect(next.criteria.b0).toContain('Leon')
    expect(next.criteria.b0).toContain('4 minutes ago')
  })

  it('tells Jev what waiting on an item costs, and to weigh it', () => {
    const cache = "WARNING: {Leon:fern-hippo}'s prompt cache goes cold in 4 minutes, and continuing it after that costs much more"
    const request = jevBacklogRequest({ ...ctx, items: [{ ...ctx.items[0], cache }, ctx.items[1]] })
    const next = (request.questions as Record<string, { instructions: string; criteria: Record<string, string> }>).next
    expect(next.criteria.b0).toContain(`4 minutes ago; ${cache}`)
    expect(next.criteria.b1).not.toContain('cache')
    expect(next.instructions).toContain('goes cold soonest')
  })

  it('reads the probabilities back in item order, an item Jev left out counting as zero', () => {
    const three = { ...ctx, items: [...ctx.items, ctx.items[0]] }
    expect(readBacklogJudgement({ answers: { next: { probabilities: { b1: 0.6, b0: 0.3 } } } }, three)).toEqual([0.3, 0.6, 0])
    expect(readBacklogJudgement({ answers: {} }, ctx)).toBeUndefined()
  })

  it('judges through the jev runner, and fails without an answer', async () => {
    const judge = jevBacklogJudge(async () => ({ answers: { next: { probabilities: { b0: 0.1, b1: 0.9 } } } }))
    expect(await judge(ctx)).toEqual([0.1, 0.9])
    await expect(jevBacklogJudge(async () => ({}))(ctx)).rejects.toThrow('no probabilities')
  })
})

describe('cacheNote', () => {
  const agent = '{Kevin:amber-otter}'

  it('warns when the cache goes cold soon', () => {
    expect(cacheNote(agent, 4 * 60_000, 0)).toMatch(/^WARNING: .*goes cold in 4 minutes.*costs much more/)
    expect(cacheNote(agent, COLD_SOON_MS, 0)).toMatch(/^WARNING/)
  })

  it('says how long a cache stays warm when it is not about to go cold', () => {
    expect(cacheNote(agent, 45 * 60_000, 0)).toBe(`${agent}'s prompt cache stays warm for 45 minutes more`)
  })

  it('says nothing once the cache is cold, since waiting longer costs nothing more', () => {
    expect(cacheNote(agent, 0, 1)).toBeUndefined()
  })
})

describe('ageWords', () => {
  it('says how long ago in round units', () => {
    expect(ageWords(10_000)).toBe('just now')
    expect(ageWords(60_000)).toBe('1 minute ago')
    expect(ageWords(3 * 3_600_000)).toBe('3 hours ago')
    expect(ageWords(2 * 86_400_000)).toBe('2 days ago')
  })
})
