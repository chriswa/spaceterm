/**
 * Whether Voice Operator is running, for the phone's dictate buttons: without
 * it nothing can be transcribed, so the buttons say so before anyone talks
 * (December 2026: two minutes were dictated into a start refused at once,
 * and the refusal only shown at the end). Read from its discovery document
 * and whether that process is alive, every few seconds; each change is told.
 */

export interface VoiceOperatorPresenceDeps {
  /** Voice Operator's discovery document, or undefined when it has none. */
  readDiscovery(): { pid?: unknown } | undefined
  /** Whether a process with this pid is alive. */
  isAlive(pid: number): boolean
}

export function voiceOperatorRunning(deps: VoiceOperatorPresenceDeps): boolean {
  const pid = deps.readDiscovery()?.pid
  return typeof pid === 'number' && deps.isAlive(pid)
}

export class VoiceOperatorPresence {
  private known: boolean

  constructor(private readonly deps: VoiceOperatorPresenceDeps, private readonly onChange: (running: boolean) => void) {
    this.known = voiceOperatorRunning(deps)
  }

  get running(): boolean { return this.known }

  /** Look again; tell `onChange` if it changed. Called on a timer. */
  check(): void {
    const now = voiceOperatorRunning(this.deps)
    if (now === this.known) return
    this.known = now
    this.onChange(now)
  }
}

export const REAL_IS_ALIVE = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: alive, someone else's.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
