import { describe, expect, it } from 'vitest'
import { isControlQuiet } from './control-shutdown'

describe('isControlQuiet', () => {
  it('matches every quiet phrase, however dictation writes it, with or without "Control"', () => {
    for (const text of [
      'Control, shutdown.', 'Control shut down', 'control. Shut down!', 'Control — shut-down', 'CONTROL, SHUTDOWN', 'Shutdown.', 'shut down',
      'Let me turn this off.', 'let me turn this off', 'Lemme turn this off.', 'Control, let me turn this off.', 'Let me turn this thing off!',
      'Stop talking.', 'Control, stop talking.', 'STOP TALKING!', 'Stop conversation.', 'Stop the conversation.',
      'End conversation.', 'Control, end conversation!', 'End the conversation.',
      'And conversation.', 'Control, and conversation.', 'And the conversation.',
    ]) {
      expect(isControlQuiet(text), text).toBe(true)
    }
  })

  it('never matches inside a longer request, nor the wake word alone, nor "stop listening"', () => {
    for (const text of [
      'Control, shut down the server.', 'Did Kevin shut down the build?', 'shutdown now', 'Control, shutdown, then tell Kevin', '',
      'Let me turn this off and on again.', 'let me turn this off for you', 'So let me turn this off.', 'Let me turn it off.',
      'Tell Kevin to stop talking.', 'Stop talking to Kevin.', 'End conversation with Ruth.', 'Stop.', 'Control.', 'Control, control.',
      'Stop listening.', 'Conversation ended.', 'And conversation with Ruth.', 'Tea and conversation.',
    ]) {
      expect(isControlQuiet(text), text).toBe(false)
    }
  })
})
