import { create } from 'zustand'
import { Dictation, whenHearing } from './dictation'
import { playCue } from './cues'
import { nativeHaptic } from './native-microphone'

/**
 * The phone's one dictation, which outlives the composer that started it.
 *
 * Start talking in one surface's composer, leave it, open another's — the
 * microphone is still on, and whichever composer is open when it stops takes
 * the words, at its caret. Meanwhile a mark at the bottom of the screen says
 * it is listening (MobileApp). Felt, not heard (native-microphone.ts): a tap
 * once sound is really arriving, two when it stops; a failure is the error
 * tone, where replies are aloud.
 *
 * What was said is the composer's to place, not this store's: it hands the
 * transcript back from `finish` and the composer inserts it.
 */

export type MicState =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'listening'; dictation: Dictation }
  | { kind: 'transcribing' }

interface DictationSession {
  mic: MicState
  /** Why the last start or finish failed, until the next attempt. */
  error: string | null
  /**
   * Listen, with a dictation begun inside the tap that asked for it (iOS
   * allows nothing else). Ignored, and the extra dictation dropped, while one
   * is already under way.
   */
  start(pending: Promise<Dictation>): Promise<void>
  /** Stop listening; resolves to what was said, or null when it failed. */
  finish(): Promise<string | null>
}

const message = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Said the moment a dictate button is pressed while Voice Operator is not running. */
export const DICTATION_UNAVAILABLE = 'Voice Operator is not running on the Mac, so nothing can be dictated.'

/**
 * Whether dictation can work — Voice Operator running on the Mac — as the
 * server says (`voice-operator-status`). The dictate buttons look unavailable
 * while it is not, and a press says so at once instead of listening to words
 * that cannot be transcribed (December 2026: two minutes of them).
 */
export const useDictationAvailable = create<{ available: boolean }>(() => ({ available: true }))
let watchingAvailability = false

/** Start following the server's word on it; once, from any dictate button. */
export function watchDictationAvailability(): void {
  if (watchingAvailability || typeof window === 'undefined' || !window.api?.dictation?.onAvailable) return
  watchingAvailability = true
  window.api.dictation.onAvailable((available) => useDictationAvailable.setState({ available }))
}

/**
 * Before a dictation is begun: false, with the error tone and the reason, when
 * it cannot work. `say` shows the reason where the caller shows errors.
 */
export function mayDictate(say: (reason: string) => void): boolean {
  if (useDictationAvailable.getState().available) return true
  say(DICTATION_UNAVAILABLE)
  playCue('error')
  return false
}

export const useDictationSession = create<DictationSession>((set, get) => ({
  mic: { kind: 'idle' },
  error: null,

  async start(pending) {
    if (get().mic.kind !== 'idle') {
      void pending.then((extra) => extra.cancel(), () => undefined)
      return
    }
    set({ mic: { kind: 'starting' }, error: null })
    try {
      // As on the desktop, the start cue means "safe to talk".
      const dictation = await whenHearing(pending)
      set({ mic: { kind: 'listening', dictation } })
      nativeHaptic('tap')
      // Refused after sound came (a slow answer): stopped now, not after the user has said it all.
      void dictation.refused.then((err) => {
        const mic = get().mic
        if (mic.kind !== 'listening' || mic.dictation !== dictation) return
        dictation.cancel()
        set({ mic: { kind: 'idle' }, error: err.message })
        playCue('error')
      })
    } catch (err) {
      set({ mic: { kind: 'idle' }, error: message(err) })
      playCue('error')
    }
  },

  async finish() {
    const mic = get().mic
    if (mic.kind !== 'listening') return null
    nativeHaptic('double')
    set({ mic: { kind: 'transcribing' }, error: null })
    try {
      const transcript = await mic.dictation.finish()
      set({ mic: { kind: 'idle' } })
      return transcript
    } catch (err) {
      set({ mic: { kind: 'idle' }, error: message(err) })
      playCue('error')
      return null
    }
  }
}))
