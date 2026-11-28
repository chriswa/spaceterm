import { isControlQuiet } from '../shared/control-shutdown'
import type { HandsFreeCommand } from './voice-operator-hands-free'

/**
 * What the server does with words for Control, before the model sees any:
 *
 * - `nothing` — nothing was caught for Control.
 * - `quiet` — "stop talking", "end conversation", "shutdown", "let me turn
 *   this off" and the rest: Control's voice is cut off and its replies go
 *   Off, at once and without asking the model, and the user's attention goes
 *   to split attention — Control hears nothing more until "Control".
 *   Hands-free stays on.
 * - `attention` — "always listening", "sidebar" or "stop listening", said
 *   hands-free: Voice Operator has moved the user's attention already; no
 *   words for Control.
 * - `dictate` — "dictate …": not for Control at all; the rest is kept on the
 *   device it was said on (`dictatedText`).
 * - `hear` — words for the model.
 *
 * Hands-free, Voice Operator recognises the phrases (`command`) and moves the
 * user's attention itself; typed, or dictated with the microphone button, they
 * are recognised here (control-shutdown.ts).
 */
export type ReceptionistWordsRoute = 'nothing' | 'quiet' | 'attention' | 'dictate' | 'hear'

/** Words dictated hands-free, the wake word off, with the command Voice Operator made of them, if any. */
export function routeHandsFreeWords(words: { text: string; command?: HandsFreeCommand }): ReceptionistWordsRoute {
  if (words.command === 'quiet') return 'quiet'
  if (words.command) return 'attention'
  if (dictatedText(words.text) !== undefined) return 'dictate'
  return words.text ? 'hear' : 'nothing'
}

/**
 * What follows "dictate" at the start of words said hands-free, for the
 * device to keep — the Mac's clipboard, the phone's last dictation for its
 * Action button — or undefined when they do not start with it. "Dictate"
 * is no wake word: it is heard only where any words would be, always
 * listening or after "Control". Its first letter is capitalised
 * ("dictate, haha" is "Haha"), unless the word is cased oddly ("iPhone").
 */
export function dictatedText(text: string): string | undefined {
  const match = /^dictate\b[\s,.!?:;…—–-]*(.*)$/is.exec(text.trim())
  if (!match) return undefined
  const rest = match[1].trim()
  return /^\p{Ll}(?!\p{Lu})/u.test(rest) ? rest[0].toUpperCase() + rest.slice(1) : rest
}

/** A whole message to Control — typed, or a dictation sent from the microphone button. */
export function routeWords(text: string): Extract<ReceptionistWordsRoute, 'nothing' | 'quiet' | 'hear'> {
  if (!text) return 'nothing'
  if (isControlQuiet(text)) return 'quiet'
  return 'hear'
}
