import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useDictationSession } from './dictation-session'
import { DictationRefusedError, whenHearing, type Dictation } from './dictation'

/** What the session uses of a dictation: sound arriving, finishing, cancelling. */
function fakeDictation(
  finish: () => Promise<string> = async () => 'hello there',
  { refused = new Promise<Error>(() => {}), audioArrived = Promise.resolve() }: { refused?: Promise<Error>; audioArrived?: Promise<void> } = {},
) {
  return { audioArrived, refused, finish: vi.fn(finish), cancel: vi.fn(), describe: () => '' } as unknown as Dictation & { cancel: ReturnType<typeof vi.fn> }
}

beforeEach(() => useDictationSession.setState({ mic: { kind: 'idle' }, error: null }))

describe('dictation session', () => {
  it('listens once sound arrives, and hands back what was said when stopped', async () => {
    const session = useDictationSession.getState()
    await session.start(Promise.resolve(fakeDictation()))
    expect(useDictationSession.getState().mic.kind).toBe('listening')
    await expect(useDictationSession.getState().finish()).resolves.toBe('hello there')
    expect(useDictationSession.getState().mic.kind).toBe('idle')
  })

  it('one at a time: a second start while listening is dropped, not stacked', async () => {
    await useDictationSession.getState().start(Promise.resolve(fakeDictation()))
    const extra = fakeDictation()
    await useDictationSession.getState().start(Promise.resolve(extra))
    await Promise.resolve()
    expect(extra.cancel).toHaveBeenCalled()
  })

  it('a failed transcription says why and leaves the microphone free', async () => {
    await useDictationSession.getState().start(Promise.resolve(fakeDictation(async () => { throw new Error('Voice Operator is not running') })))
    await expect(useDictationSession.getState().finish()).resolves.toBeNull()
    expect(useDictationSession.getState()).toMatchObject({ mic: { kind: 'idle' }, error: 'Voice Operator is not running' })
  })

  it('a start the Mac refuses fails at once, never listening, before anything is said', async () => {
    // December 2026: two minutes were dictated into a start refused at once.
    const refused = new DictationRefusedError('Voice Operator is not running, so there is nothing to start transcribing with')
    const dictation = fakeDictation(undefined, { refused: Promise.resolve(refused), audioArrived: new Promise(() => {}) })
    await useDictationSession.getState().start(Promise.resolve(dictation))
    expect(useDictationSession.getState()).toMatchObject({ mic: { kind: 'idle' }, error: refused.message })
    expect(dictation.cancel).toHaveBeenCalled()
  })

  it('a refusal that comes after sound stops the listening there and then', async () => {
    let refuse: (err: Error) => void = () => {}
    const dictation = fakeDictation(undefined, { refused: new Promise((resolve) => { refuse = resolve }) })
    await useDictationSession.getState().start(Promise.resolve(dictation))
    expect(useDictationSession.getState().mic.kind).toBe('listening')
    refuse(new DictationRefusedError('Voice Operator is not running'))
    await Promise.resolve()
    await Promise.resolve()
    expect(useDictationSession.getState()).toMatchObject({ mic: { kind: 'idle' }, error: 'Voice Operator is not running' })
    expect(dictation.cancel).toHaveBeenCalled()
  })

  it('whenHearing: a refusal wins over waiting for sound, and the microphone is let go', async () => {
    const refused = new DictationRefusedError('Voice Operator is not running')
    const dictation = fakeDictation(undefined, { refused: Promise.resolve(refused), audioArrived: new Promise(() => {}) })
    await expect(whenHearing(Promise.resolve(dictation))).rejects.toBe(refused)
    expect(dictation.cancel).toHaveBeenCalled()
  })

  it('stopping when nothing is listening does nothing', async () => {
    await expect(useDictationSession.getState().finish()).resolves.toBeNull()
  })
})
