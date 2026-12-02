export type Limit = { kind: string; percentUsed: number; resetsAt?: string }
// One session's last API response, and when it last changed. Shared through
// $.store, since each session hears only its own responses.
export type Reading = { limits: Limit[]; at: number }
// What the limits show: the freshest reading of any session. dataAt: when it
// last changed; readAt: the last check, which the countdowns run from.
export type Snapshot = { limits: Limit[]; dataAt: number; readAt: number }
// The stop at a threshold: the percent, whether the weekly window counts too,
// and the person's message to Claude on how to finish. enabled: false keeps
// the bars and turns the stop and the block off.
export type StopSettings = { enabled: boolean; threshold: number; watchWeekly: boolean; message: string }
// off: watching. stopping: the wrap-up was sent and its turn runs. locked: new
// prompts are dropped. paused: unlocked by hand while still over the threshold.
export type StopGuard = 'off' | 'stopping' | 'locked' | 'paused'

declare module 'claude-code' {
  interface PluginState {
    'limit-guard': {
      snapshot: Shaped<Snapshot | null>
      own: Shaped<Reading | null>
      settings: Shaped<StopSettings>
      draft: Shaped<StopSettings>
      guard: StopGuard
      isEditing: boolean
    }
  }
}
