/** The quiet phrase the phone shows as a reminder (MicIndicator.tsx). */
export const LET_ME_TURN_THIS_OFF = ['let', 'me', 'turn', 'this', 'off']

/**
 * The phrases that quiet Control at once, without asking the model — for when
 * someone in the room needs the user: Control's voice stops, its replies go
 * Off and wait as unread text, and the user's attention goes to split
 * attention, so Control hears nothing more until they say "Control". Nothing
 * is shut down: hands-free stays on.
 *
 * Said hands-free, Voice Operator recognises these itself
 * (`HandsFreePhrases.quietPhrases` in ~/voiceop — the same list) and says so
 * with the transcript; this is for a message typed to Control, or dictated
 * with the microphone button. "The conversation" counts as "conversation".
 */
const QUIET_PHRASES: readonly (readonly string[])[] = [
  ['stop', 'talking'], ['stop', 'conversation'], ['stop', 'the', 'conversation'],
  ['end', 'conversation'], ['end', 'the', 'conversation'],
  // "End conversation" as dictation often writes it (2026-12-07).
  ['and', 'conversation'], ['and', 'the', 'conversation'],
  // "shutdown", "shut down" and "shut-down" are how dictation writes it.
  ['shutdown'], ['shut', 'down'],
  LET_ME_TURN_THIS_OFF, ['let', 'me', 'turn', 'this', 'thing', 'off'],
]

/**
 * Whether `text` — the whole of a message — is a quiet phrase, with or without
 * "Control" first. Only the phrase on its own counts, never the words inside a
 * longer request.
 */
export function isControlQuiet(text: string): boolean {
  const words = phraseWords(text)
  if (words[0] === 'control') words.shift()
  return QUIET_PHRASES.some((phrase) => sameWords(words, phrase))
}

/** Lowercased words, punctuation dropped, "lemme" as dictation sometimes writes "let me". */
function phraseWords(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean).flatMap((w) => w === 'lemme' ? ['let', 'me'] : [w])
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((w, i) => w === b[i])
}
