/**
 * Control's backlog: a to-do list of things to talk to the user about later.
 *
 * The user can take one topic at a time. While Control and the user are
 * working through one, anything else — news from an agent, a reply of
 * Control's they cut off, a question they never answered, something Control
 * meant to do — goes here instead of into the conversation.
 *
 * Each item has an id, and Control is shown the whole list on every turn
 * (`renderBacklog`), so it keeps the list itself: it rewrites an item when
 * there is newer news about the same thing, rather than adding another, and
 * closes one that is no longer true. It used to be shown only a count, and
 * the list filled with stale and repeated items it could not see: the same
 * agent blocked six times over, long after the user had answered it.
 *
 * What Control does not decide is when an item comes up. Once a topic is
 * wrapped up, the server takes the next item for Control to bring up
 * (backlog-pause.ts), and Jev, not Control, picks the one that matters most
 * now: the list's order is when things came up, not how much they matter.
 *
 * An item goes through these states, as a to-do does:
 * - waiting: not yet told.
 * - pulled: taken for a reply that has not yet been said. A reply that is
 *   never heard, or says nothing, puts it back to waiting, where it was; so
 *   does a server that stops mid-turn, since the state is kept on disk.
 * - raised: brought up in a reply that was said. It stays on the list, as
 *   the topic in hand, until the user has spoken (answered) and the topic is
 *   then over: the next pause at which the user is judged done with it, or
 *   their asking what is next. Until they speak it stays, so that "not now"
 *   after a long silence still finds it to put back.
 * Control can close an item at any time, or put a raised one back to waiting
 * because the user put it off. Nothing leaves the list except by being
 * finished that way, closed by Control, or pushed out past `MAX_BACKLOG`,
 * which Control is told of.
 *
 * Held (the transcript's Hold backlog), nothing comes up on its own at a
 * pause; items still go on, and the user can still ask for them.
 *
 * Kept on disk rather than in Control's session, which is compacted and
 * replaced: what Control set aside has to outlast what Control remembers.
 */
import * as path from 'path'
import type { ReceptionistBacklog } from '../../shared/api'
import type { NodeId } from '../../shared/ids'
import { SOCKET_DIR } from '../../shared/protocol'
import type { JevRequest } from '../agent-search'
import { tokensAsNames } from './agent-token'
import { fileStore, type NameRegistryStore } from './name-registry'
import { ago } from './roster'

export const BACKLOG_FILE = path.join(SOCKET_DIR, 'receptionist', 'backlog.json')
/** The most items kept, raised ones included. Past it the oldest raised goes, or else the oldest waiting: a list this long is not being worked through. */
export const MAX_BACKLOG = 20
/** The most of one item kept, so a pasted transcript cannot crowd out the rest. */
export const MAX_ITEM_CHARS = 600
/** An agent whose prompt cache goes cold within this long is flagged to Jev as about to cost more. */
export const COLD_SOON_MS = 10 * 60_000

export interface BacklogItem {
  /** Short and stable, such as "b7", for Control to name the item by. Never reused. */
  id: string
  text: string
  /** Epoch ms. Its place in the list, kept when the item is rewritten or put back. */
  addedAt: number
  /** The agents the item is about, by surface: whose prompt cache decides what waiting on it costs. */
  agents?: NodeId[]
  /** Absent while waiting: see the top of this file. */
  status?: 'pulled' | 'raised' | 'answered'
  /**
   * Put back by Control in answer to its own bringing up: the user turned it
   * down, or Control put it straight back. It does not come up at a pause
   * until the user next speaks, or the pause that follows would bring it
   * straight back up, again and again, as on 2026-10-28.
   */
  waitsForUser?: true
}

/** What clients are told of the backlog, for the transcript's badge, the list it opens, and its Hold backlog toggle: what is still to be told. */
export type BacklogState = ReceptionistBacklog

function sameState(a: BacklogState, b: BacklogState): boolean {
  return a.held === b.held && a.count === b.count && a.items.length === b.items.length &&
    a.items.every((item, i) => item.text === b.items[i].text && item.addedAt === b.items[i].addedAt)
}

const byAge = (a: BacklogItem, b: BacklogItem): number => a.addedAt - b.addedAt

export class Backlog {
  /** Oldest first, whatever their status. */
  private items: BacklogItem[] = []
  /** The number in the next item's id. */
  private nextId = 1
  private isHeld = false
  private readonly store: NameRegistryStore
  /** Told what is on the backlog and whether it is held whenever either changes. */
  private readonly onChange: (state: BacklogState) => void
  private last: BacklogState

  constructor(deps: { store?: NameRegistryStore; onChange?: (state: BacklogState) => void } = {}) {
    this.store = deps.store ?? fileStore(BACKLOG_FILE)
    this.onChange = deps.onChange ?? (() => undefined)
    this.load()
    this.last = this.state
  }

  /** How many items are still to be told: waiting, or pulled for a reply not yet said. */
  get size(): number {
    return this.untold().length
  }

  /** How many may come up at a pause: waiting, and not waiting for the user to speak (`BacklogItem.waitsForUser`). */
  get ready(): number {
    return this.items.filter(item => !item.status && !item.waitsForUser).length
  }

  /** How many were brought up and answered, and so are done with once the topic is over: see `finishAnswered`. */
  get answered(): number {
    return this.items.filter(item => item.status === 'answered').length
  }

  /** Whether items are kept from coming up on their own: see the top of this file. */
  get held(): boolean {
    return this.isHeld
  }

  get state(): BacklogState {
    const untold = this.untold()
    return {
      count: untold.length,
      held: this.isHeld,
      items: untold.map(item => ({ text: tokensAsNames(item.text), addedAt: item.addedAt })),
    }
  }

  hold(held: boolean): void {
    if (held === this.isHeld) return
    this.isHeld = held
    this.save()
  }

  /** Every item, whatever its status, oldest first. */
  all(): readonly BacklogItem[] {
    return this.items
  }

  /** The item with this id, if it is still on the list. */
  get(id: string): BacklogItem | undefined {
    return this.items.find(item => item.id === id)
  }

  /** Add an item; returns it, and any the cap pushed out. */
  add(text: string, now = Date.now(), agents: readonly NodeId[] = [], waitsForUser = false): { item: BacklogItem; dropped: BacklogItem[] } {
    const item: BacklogItem = {
      id: `b${this.nextId++}`, text: text.slice(0, MAX_ITEM_CHARS), addedAt: now,
      ...(agents.length && { agents: [...agents] }), ...(waitsForUser && { waitsForUser: true as const }),
    }
    this.items.push(item)
    this.items.sort(byAge)
    const dropped = this.trim()
    this.save()
    return { item, dropped }
  }

  /**
   * Rewrite an item with newer news of the same thing: it keeps its id and
   * its place, and is to be told again. Undefined if it is gone, or is being
   * brought up by a reply not yet said.
   */
  rewrite(id: string, text: string, agents: readonly NodeId[] = [], waitsForUser = false): BacklogItem | undefined {
    const at = this.items.findIndex(item => item.id === id)
    if (at < 0 || this.items[at].status === 'pulled') return undefined
    const { id: _, addedAt } = this.items[at]
    const item: BacklogItem = {
      id, text: text.slice(0, MAX_ITEM_CHARS), addedAt,
      ...(agents.length && { agents: [...agents] }), ...(waitsForUser && { waitsForUser: true as const }),
    }
    this.items[at] = item
    this.save()
    return item
  }

  /** Close items for good, whatever their status: told and done with, no longer true, or folded into another. Returns those it found. */
  close(ids: readonly string[]): BacklogItem[] {
    const closing = new Set(ids)
    const closed = this.items.filter(item => closing.has(item.id))
    if (!closed.length) return []
    this.items = this.items.filter(item => !closing.has(item.id))
    this.save()
    return closed
  }

  /**
   * Items the user put off, or Control did, even in the reply that was to
   * bring them up: waiting again, in their place, until the user next speaks.
   * Returns those it found.
   */
  later(ids: readonly string[]): BacklogItem[] {
    const putting = new Set(ids)
    const later: BacklogItem[] = []
    this.items = this.items.map((item) => {
      if (!putting.has(item.id)) return item
      const { status: _, ...waiting } = item
      const back: BacklogItem = { ...waiting, waitsForUser: true }
      later.push(back)
      return back
    })
    if (later.length) this.save()
    return later
  }

  /** The topic in hand is over: every raised item the user has answered is done with. Returns them. */
  finishAnswered(): BacklogItem[] {
    const answered = this.items.filter(item => item.status === 'answered')
    if (!answered.length) return []
    this.items = this.items.filter(item => item.status !== 'answered')
    this.save()
    return answered
  }

  /** The user has spoken: every item may come up at a pause again, and what was raised is answered. */
  heard(): void {
    if (!this.items.some(item => item.waitsForUser || item.status === 'raised')) return
    this.items = this.items.map(({ waitsForUser: _, ...item }) => item.status === 'raised' ? { ...item, status: 'answered' as const } : item)
    this.save()
  }

  /** Take waiting items for a reply, by id: pulled until it is said or never heard. Returns those taken, oldest first. */
  take(ids: readonly string[]): BacklogItem[] {
    return this.move(ids, item => !item.status, 'pulled')
  }

  /**
   * Put back items taken for a reply nobody heard: waiting again, where they
   * were. `waitsForUser` for a reply that was said but said nothing of them,
   * which a pause straight after would only take them for again.
   */
  restore(items: readonly BacklogItem[], waitsForUser = false): void {
    const back = this.move(items.map(item => item.id), item => item.status === 'pulled', undefined)
    if (waitsForUser && back.length) this.later(back.map(item => item.id))
  }

  /** Items taken for a reply that is now being said: raised, the topic in hand. */
  settle(items: readonly BacklogItem[]): void {
    this.move(items.map(item => item.id), item => item.status === 'pulled', 'raised')
  }

  /** Not yet told: waiting, or pulled for a reply not yet said. */
  private untold(): BacklogItem[] {
    return this.items.filter(item => !item.status || item.status === 'pulled')
  }

  private move(ids: readonly string[], from: (item: BacklogItem) => boolean, to: BacklogItem['status']): BacklogItem[] {
    const moving = new Set(ids)
    const moved: BacklogItem[] = []
    this.items = this.items.map((item) => {
      if (!moving.has(item.id) || !from(item)) return item
      const { status: _, ...rest } = item
      const next: BacklogItem = to ? { ...rest, status: to } : rest
      moved.push(next)
      return next
    })
    if (moved.length) this.save()
    return moved
  }

  /** Past the cap: the oldest told items go first, answered before raised; then the oldest waiting. Never one being said. */
  private trim(): BacklogItem[] {
    const dropped: BacklogItem[] = []
    while (this.items.length > MAX_BACKLOG) {
      const victim = this.items.find(item => item.status === 'answered') ?? this.items.find(item => item.status === 'raised') ??
        this.items.find(item => !item.status)
      if (!victim) break
      dropped.push(victim)
      this.items = this.items.filter(item => item !== victim)
    }
    return dropped
  }

  private load(): void {
    const raw = this.store.load()
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as { items?: unknown; out?: unknown; held?: unknown; nextId?: unknown }
      this.isHeld = parsed.held === true
      const valid = (list: unknown): Array<Omit<BacklogItem, 'id'> & { id?: unknown }> => (Array.isArray(list) ? list : []).filter((item) =>
        typeof item?.text === 'string' && typeof item?.addedAt === 'number' &&
        (item.agents === undefined || (Array.isArray(item.agents) && item.agents.every((id: unknown) => typeof id === 'string'))) &&
        (item.status === undefined || item.status === 'pulled' || item.status === 'raised' || item.status === 'answered') &&
        (item.waitsForUser === undefined || item.waitsForUser === true))
      // `out` is the last server's, from before items had a status: taken by a turn it never finished.
      const loaded = [...valid(parsed.items), ...valid(parsed.out)]
      let next = typeof parsed.nextId === 'number' && Number.isInteger(parsed.nextId) && parsed.nextId > 0 ? parsed.nextId : 1
      const ids = new Set<string>()
      this.items = loaded.map((item) => {
        // An item from before ids, or with one already taken, gets a new one.
        const id = typeof item.id === 'string' && /^b\d+$/.test(item.id) && !ids.has(item.id) ? item.id : `b${next++}`
        ids.add(id)
        next = Math.max(next, Number(id.slice(1)) + 1)
        const { status, ...rest } = item
        // Taken by a turn the last server never finished: back to waiting, where it was.
        return { ...rest, id, ...((status === 'raised' || status === 'answered') && { status }) }
      }).sort(byAge).slice(-MAX_BACKLOG)
      this.nextId = next
      if (loaded.some(item => item.status === 'pulled' || typeof item.id !== 'string') || parsed.out !== undefined) this.save()
    } catch {
      // A corrupt file is an empty backlog, not a server that will not start.
    }
  }

  /** Every change goes through here, so it is also where a change in what is on it or its holding is announced. */
  private save(): void {
    this.store.save(JSON.stringify({ items: this.items, nextId: this.nextId, ...(this.isHeld ? { held: true } : {}) }))
    const state = this.state
    if (sameState(state, this.last)) return
    this.last = state
    this.onChange(state)
  }
}

/** Everything Jev is shown to pick the next item from the backlog. */
export interface BacklogContext {
  /** The recent conversation, oldest first. */
  conversation: string
  /**
   * Each item, oldest first, with how long ago it was added in words, and
   * what waiting costs: the prompt cache of each agent it is about, from
   * `cacheNote`, when known.
   */
  items: Array<{ text: string; age: string; cache?: string }>
}

const describeItem = (item: BacklogContext['items'][number]): string =>
  `${item.text} (set aside ${item.age}${item.cache ? `; ${item.cache}` : ''})`

/**
 * The question for Jev: one choice among them all, since only one is brought
 * up. Keys are short indices, as in the agent search: billed tokens.
 */
export function jevBacklogRequest(ctx: BacklogContext): JevRequest {
  const criteria: Record<string, string> = {}
  ctx.items.forEach((item, i) => { criteria[`b${i}`] = describeItem(item) })
  return {
    state: { recent_conversation: ctx.conversation },
    questions: {
      next: {
        type: 'choice',
        instructions:
          'A voice receptionist helps a user who runs many coding agents, and who can only take one topic at a time. ' +
          'It set things aside while they talked about something else, and that topic is now wrapped up (`recent_conversation`). ' +
          'Which one item should it bring up next? Each option is one thing it set aside. Prefer what is most important to the user now: ' +
          'an agent waiting on the user, a problem, or news they asked for, over routine news; something the conversation just touched on; ' +
          'and, when nothing else decides it, what has waited longest. Waiting also has a cost: an item may say its agent\'s prompt cache ' +
          'is about to go cold, after which continuing that agent is much more expensive. Between items that matter about as much, ' +
          'prefer the one whose agent goes cold soonest.',
        criteria,
      },
    },
  }
}

/**
 * Jev's probability for each item, in order, that it comes next, or
 * undefined if the answer is not there. An item Jev left out counts as zero.
 */
export function readBacklogJudgement(response: unknown, ctx: BacklogContext): number[] | undefined {
  const answers = (response as { answers?: Record<string, { probabilities?: unknown }> } | undefined)?.answers
  if (typeof answers !== 'object' || answers === null) return undefined
  const number = (value: unknown): number => typeof value === 'number' ? value : 0
  const probabilities = answers.next?.probabilities
  if (typeof probabilities !== 'object' || probabilities === null) return undefined
  return ctx.items.map((_, i) => number((probabilities as Record<string, unknown>)[`b${i}`]))
}

/** Jev as the judge, through the `jev` CLI runner the agent search uses. */
export function jevBacklogJudge(runJev: (request: JevRequest) => Promise<unknown>): (ctx: BacklogContext) => Promise<number[]> {
  return async (ctx) => {
    const probabilities = readBacklogJudgement(await runJev(jevBacklogRequest(ctx)), ctx)
    if (!probabilities) throw new Error('Jev gave no probabilities')
    return probabilities
  }
}

/** Which item to take, by position. */
export type BacklogPick =
  | { index: number; reason: 'only-one' }
  | { index: number; reason: 'judged'; probabilities: number[] }
  | { index: number; reason: 'judge-failed'; error: string }

/**
 * Which item to take: Jev's most probable, or the oldest when there is
 * nothing to choose between or Jev cannot say, since a failure should lose
 * only the judgement, never the user's place.
 */
export async function pickNext(ctx: BacklogContext, judge: (ctx: BacklogContext) => Promise<number[]>): Promise<BacklogPick> {
  if (ctx.items.length <= 1) return { index: 0, reason: 'only-one' }
  try {
    const probabilities = await judge(ctx)
    let index = 0
    probabilities.forEach((p, i) => { if (p > probabilities[index]) index = i })
    return { index, reason: 'judged', probabilities }
  } catch (err) {
    return { index: 0, reason: 'judge-failed', error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * What waiting on an agent costs, for Jev: a warning when its prompt cache
 * goes cold within `COLD_SOON_MS`, how long it stays warm otherwise, and
 * nothing once it is cold, when waiting longer costs nothing more.
 */
export function cacheNote(agent: string, warmUntil: number, now: number): string | undefined {
  const left = warmUntil - now
  if (left <= 0) return undefined
  if (left <= COLD_SOON_MS) {
    return `WARNING: ${agent}'s prompt cache goes cold in ${ago(left)}, and continuing it after that costs much more`
  }
  return `${agent}'s prompt cache stays warm for ${ago(left)} more`
}

/** How long ago, in words a model reads easily. */
export function ageWords(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}
