import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { StopGuard, Limit, Reading, StopSettings, Snapshot } from '../types'

// The figures arrive pushed by session.measure; this tick keeps the clocks
// (countdowns, a reset while stopped) and other sessions' readings current.
const EVERY_MS = 5000
const THRESHOLDS = [50, 60, 70, 75, 80, 85, 90, 95] as const

const DEFAULT_MESSAGE =
  'The usage limit is about to run out. Finish only the operation you are doing now, without starting new tasks.'
// Always sent after the person's message: where the checkpoint goes.
const CHECKPOINT_RULE =
  'Then save a checkpoint of where you stop. If the work is driven by a skill or an MCP that tracks progress in its own file (for example the superpowers plan or task list), update that file in the format it uses. Otherwise write CHECKPOINT.md in the project folder with: what was done, where you stopped, the next steps and the files touched. After the checkpoint, stop and do not start anything else.'
const DEFAULTS: StopSettings = { enabled: true, threshold: 90, watchWeekly: true, message: DEFAULT_MESSAGE }

// Change a tag when its type's fields change: it declines what an earlier
// version stored, which outlives a reload.
const snapshot = atom({ plugin: 'limit-guard', key: 'snapshot' } as const, null, {
  shape: 'snapshot-2',
})
// This session's own reading: tells a new response from an old one after a reload.
const own = atom({ plugin: 'limit-guard', key: 'own' } as const, null, { shape: 'reading-1' })
// Settings live in $.store across sessions; mirrored here so a change redraws.
const settings = atom({ plugin: 'limit-guard', key: 'settings' } as const, DEFAULTS, {
  shape: 'settings-2',
})
// What the settings card edits until Save.
const draft = atom({ plugin: 'limit-guard', key: 'draft' } as const, DEFAULTS, {
  shape: 'settings-2',
})
const guard = atom({ plugin: 'limit-guard', key: 'guard' } as const, 'off')
// True while the settings card is open in the band above the prompt.
const isEditing = atom({ plugin: 'limit-guard', key: 'isEditing' } as const, false)

// $.store is a JSON file on disk: take only well-formed fields.
const asSettings = (v: unknown): StopSettings => {
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  const t = o.threshold

  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : DEFAULTS.enabled,
    threshold: typeof t === 'number' && t >= 1 && t <= 100 ? t : DEFAULTS.threshold,
    watchWeekly: typeof o.watchWeekly === 'boolean' ? o.watchWeekly : DEFAULTS.watchWeekly,
    message: typeof o.message === 'string' ? o.message : DEFAULTS.message,
  }
}

// Another session's reading, from the same JSON file: whole or nothing.
const asReading = (v: unknown): Reading | null => {
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  const isLimits =
    Array.isArray(o.limits) &&
    o.limits.every(
      l =>
        typeof l?.kind === 'string' &&
        typeof l.percentUsed === 'number' &&
        (l.resetsAt === undefined || typeof l.resetsAt === 'string'),
    )

  return isLimits && typeof o.at === 'number' ? (o as Reading) : null
}

const USAGE = 'Usage: /limits settings | unlock.'

const STATUS: Record<Exclude<StopGuard, 'off'>, string> = {
  stopping: 'Threshold reached: Claude is wrapping up and saving a checkpoint',
  locked: 'Claude is stopped: new messages are blocked',
  paused: 'Unlocked by hand: the stop comes back after the limit resets',
}

const DROP =
  'Limit Guard: threshold reached, Claude is stopped. Unlock from Settings in the limits row, or with /limits unlock.'

const WINDOWS = [
  { kind: 'five_hour', label: 'Session · 5 hours', short: '5 hours' },
  { kind: 'seven_day', label: 'Week', short: 'Week' },
] as const

// A window past its reset reads 0: while Claude is stopped no response comes to say so.
const liveLimits = (snap: Snapshot | null): Limit[] => {
  if (!snap) return []

  return snap.limits.map(l =>
    l.resetsAt && Date.parse(l.resetsAt) <= snap.readAt ? { ...l, percentUsed: 0 } : l,
  )
}

const rowsOf = (snap: Snapshot | null) => {
  const limits = liveLimits(snap)

  return WINDOWS.map(w => ({ ...w, limit: limits.find(l => l.kind === w.kind) }))
}

// With the stop off no window is watched: no tick, colours run to 100%.
const watches = (kind: string, s: StopSettings) =>
  s.enabled && (kind === 'five_hour' || (s.watchWeekly && kind === 'seven_day'))

// The highest reading among the windows the stop watches; null with none.
const watched = (snap: Snapshot | null, s: StopSettings) => {
  const pcts = liveLimits(snap).filter(l => watches(l.kind, s)).map(l => l.percentUsed)

  return pcts.length ? Math.max(...pcts) : null
}

// What a window's colour runs up to: the stop where it watches, else the limit itself.
const stopOf = (kind: string, s: StopSettings) => (watches(kind, s) ? s.threshold : 100)

// Green up to 50%, warning on the way to the stop, red from 10 points short of it.
const zone = (pct: number, stop: number) =>
  pct >= stop - 10 ? 'error' : pct >= 50 ? 'warning' : 'success'

// An SVG cannot read theme keys: mid tones that read on light and dark.
const GREEN = '#46A758'
const YELLOW = '#E5B83B'
const ORANGE = '#E8833A'
const RED = '#E5534B'

// Two #rrggbb colours mixed, t from 0 (a) to 1 (b).
const mix = (a: string, b: string, t: number) =>
  `#${[1, 3, 5]
    .map(i => {
      const c = parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t
      return Math.round(c).toString(16).padStart(2, '0')
    })
    .join('')}`

// The bar's fill: in the warning zone yellow turns orange as the red point nears.
const fillOf = (pct: number, stop: number) => {
  const z = zone(pct, stop)
  if (z !== 'warning') return z === 'error' ? RED : GREEN
  // Here 50 <= pct < stop - 10, so the span is above zero.
  return mix(YELLOW, ORANGE, (pct - 50) / (stop - 60))
}

// A pill bar of w by h with round ends; with a stop, a tick where the stop is,
// standing out above and below the bar. Scaled uniformly the ends stay round.
const pill = (pct: number, w: number, h: number, color: string, stop?: number) => {
  const r = h / 2
  const pad = stop === undefined ? 0 : Math.round(h / 3)
  const full = h + 2 * pad
  const f = pct <= 0 ? 0 : Math.max(h, Math.round((w * Math.min(100, pct)) / 100))
  const fill = f ? `<rect y="${pad}" width="${f}" height="${h}" rx="${r}" fill="${color}"/>` : ''
  const tw = Math.max(2, Math.round(w / 150))
  const x = stop === undefined ? 0 : Math.max(0, Math.min(w - tw, Math.round((w * stop) / 100 - tw / 2)))
  const tick =
    stop === undefined ? '' : `<rect x="${x}" width="${tw}" height="${full}" rx="${tw / 2}" fill="#888"/>`

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${full}" viewBox="0 0 ${w} ${full}"><rect y="${pad}" width="${w}" height="${h}" rx="${r}" fill="#888" fill-opacity="0.25"/>${fill}${tick}</svg>`
}

// Text keeps the theme's colours so it reads on light and dark; none while green.
const textTone = (pct: number, stop: number) => {
  const z = zone(pct, stop)
  return z === 'success' ? undefined : z
}

// A hairline: box-drawing glyphs break up in the desktop's proportional font.
const HAIRLINE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1" preserveAspectRatio="none"><rect width="2000" height="1" fill="#888" fill-opacity="0.3"/></svg>'

const percent = (pct: number) => `${pct}%`

// How old a reading is: "just now", "12 min ago", "2h 5m ago".
const ageOf = (ms: number) => {
  const min = Math.floor(ms / 60000)

  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)}h ${min % 60}m ago`
}

// From this age the band says how old its numbers are.
const STALE_MS = 5 * 60000

function untilReset(resetsAt: string | undefined, now: number): string {
  const ms = resetsAt ? Date.parse(resetsAt) - now : NaN
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return 'Resetting'
  const min = Math.ceil(ms / 60000)
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60

  return `Resets in ${d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`}`
}

// Whether the main loop's turn runs: a wrap-up then rides it, else it is a
// turn of its own. shortcut: starts false after a reload mid-turn, so that
// wrap-up queues behind the turn instead of riding it; fine for a rare reload.
let running = false

// Sends the wrap-up: the person's message and the checkpoint rule.
async function stop($: EngineInterface, message: string) {
  const text = `${message.trim() || DEFAULT_MESSAGE}\n\n${CHECKPOINT_RULE}`
  await update($, guard, () => 'stopping')
  $.ui.toast('Limit Guard: Claude is wrapping up and saving a checkpoint.')
  if (running) {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } else {
    void $.prompt.submit({ text })
  }
}

// Settings live in $.store: a change saved in another session holds here at the next tick.
async function syncSettings($: EngineInterface) {
  const s = asSettings(await $.store.get('settings'))
  if (JSON.stringify(s) !== JSON.stringify(await read($, settings))) {
    await update($, settings, () => s)
  }

  return s
}

// After each reading: stop at the threshold, unlock once the limit is below it.
async function check($: EngineInterface, snap: Snapshot) {
  const s = await syncSettings($)
  const g = await read($, guard)
  // Stop off: nothing is sent and nothing is blocked; a lock in place is released.
  if (!s.enabled) {
    if (g !== 'off') await update($, guard, () => 'off')

    return
  }
  const pct = watched(snap, s)
  if (pct === null) return
  if (pct < s.threshold) {
    if (g === 'locked' || g === 'paused') await update($, guard, () => 'off')

    return
  }
  // An unlock in any session holds in every session until the window resets.
  const until = await $.store.get('pausedUntil')
  if (typeof until === 'number' && until > snap.readAt) {
    if (g !== 'paused') await update($, guard, () => 'paused')
  } else if (g === 'off') {
    await stop($, s.message)
  }
}

// The freshest reading of any session: the limits are the account's, but each
// session hears only its own responses. pushed: the figures session.measure brought.
async function refresh($: EngineInterface, pushed?: readonly Limit[]) {
  const rateLimits = pushed ?? (await $.session.usage()).rateLimits
  const now = await $.clock.now()
  const limits: Limit[] = rateLimits.map(({ kind, percentUsed, resetsAt }) => ({
    kind,
    percentUsed,
    resetsAt,
  }))
  const prev = await read($, own)
  // shortcut: a response that moves no window by 0.1 point keeps the older time;
  // count responses at turn.complete if the age must be exact.
  const isNew = limits.length > 0 && JSON.stringify(limits) !== JSON.stringify(prev?.limits)
  const mine: Reading | null = isNew ? { limits, at: now } : prev
  if (isNew) {
    await update($, own, () => mine)
    await $.store.set('latest', mine)
  }
  const shared = asReading(await $.store.get('latest'))
  const best = mine && (!shared || mine.at >= shared.at) ? mine : shared
  const snap: Snapshot = { limits: best?.limits ?? [], dataAt: best?.at ?? now, readAt: now }
  await update($, snapshot, () => snap)
  await check($, snap)
}

// A mod has no free-floating popup: the card opens in the band above the
// prompt, in place of the limits row.
async function openSettings($: EngineInterface) {
  const s = await read($, settings)
  await update($, draft, () => s)
  await update($, isEditing, () => true)
}

const closeSettings = ($: EngineInterface) => update($, isEditing, () => false)

async function save($: EngineInterface) {
  const s = asSettings(await read($, draft))
  await update($, settings, () => s)
  await $.store.set('settings', s)
  await closeSettings($)
  $.ui.toast('Limit settings saved.')

  return s
}

// The row's on/off button: off keeps only the bars.
async function setEnabled($: EngineInterface, enabled: boolean) {
  const s = { ...(await read($, settings)), enabled }
  await update($, settings, () => s)
  await $.store.set('settings', s)
  if (!enabled) await update($, guard, () => 'off')
  $.ui.toast(enabled ? 'Limit Guard: automatic stop on.' : 'Limit Guard: automatic stop off, only the bars stay.')
}

async function unlock($: EngineInterface) {
  const s = await read($, settings)
  // The pause lasts until the latest reset among the watched windows past the stop.
  const resets = liveLimits(await read($, snapshot)).flatMap(l =>
    watches(l.kind, s) && l.percentUsed >= s.threshold && l.resetsAt ? [Date.parse(l.resetsAt)] : [],
  )
  // shortcut: a window with no resetsAt pauses this session only.
  if (resets.length) await $.store.set('pausedUntil', Math.max(...resets))
  await update($, guard, () => 'paused')
  $.ui.toast('Limit Guard: unlocked.')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // $.session.usage() without a breakdown is free: it reads what the last
    // API response reported, it sends no request.
    const tick = () =>
      refresh($).catch(() => {
        // Keep the last reading; the next tick tries again.
      })

    await $.command.register({
      name: 'limits',
      description: 'Limit Guard: /limits settings, unlock',
    })
    await syncSettings($)
    await tick()
    $.clock.every(EVERY_MS, () => void tick())

    return next(e)
  })

  // The engine pushes its figures after each turn and as soon as a window moves
  // a whole point: the bars and the stop act on them at once, not at the next tick.
  on('session.measure', async ($, e, next) => {
    await refresh($, e.rateLimits).catch(() => {
      // Keep the last reading; the tick tries again.
    })

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) running = true

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      running = false
      if ((await read($, guard)) === 'stopping') {
        await update($, guard, () => 'locked')
        $.ui.toast('Limit Guard: checkpoint requested, Claude is stopped.')
      }
    }

    return next(e)
  })

  // While locked nothing reaches Claude, but /limits still runs to unlock.
  on('prompt.submit', async ($, e, next) => {
    const isOwnCommand = /^\s*\/limits\b/.test(e.text)
    if (!isOwnCommand && (await read($, guard)) === 'locked') {
      return { drop: DROP }
    }

    return next(e)
  })

  on('command.run', { command: 'limits' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'settings') {
      await openSettings($)

      return { text: 'Limit settings opened.' }
    }
    if (arg === 'unlock') {
      await unlock($)

      return { text: 'Limit Guard: unlocked. The stop comes back after the limit resets.' }
    }

    return { text: USAGE }
  })

  // One row of the band above the prompt; other mods keep their own rows.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const editing = await read($, isEditing)
    if (e.props.hasSurvey) return next(e)

    const ui = $.ui.resolve(e)
    const { Box, Button, Input, Select, Text } = ui
    const g = await read($, guard)

    // bodyColumns counts terminal cells; a graphical surface lays the row out itself.
    const width = e.surface === 'terminal' ? e.props.bodyColumns : undefined

    if (editing) {
      const d = await read($, draft)
      const now = watched(await read($, snapshot), d)
      const Svg = 'Svg' in ui ? ui.Svg : undefined
      const rule = Svg ? (
        <Svg source={HAIRLINE} alt="Separator" height={1} />
      ) : (
        <Text dimColor wrap="truncate-end">
          {'─'.repeat(e.props.bodyColumns)}
        </Text>
      )

      // Laid out as Ponytail's open band: title and actions on one row, rules between.
      return (
        <Box flexDirection="column" gap={1} width={width}>
          <Box flexDirection="row" alignItems="center" gap={2}>
            <Text weight="semibold">Limit settings</Text>
            {g !== 'off' && (
              <Text size="caption" color={g === 'locked' ? 'error' : 'warning'}>
                {STATUS[g]}
              </Text>
            )}
            <Box flexGrow={1} />
            {(g === 'locked' || g === 'stopping') && (
              <Button key="unlock" plain label="Unlock" onPress={() => unlock($)} />
            )}
            <Button key="close" plain label="Close" onPress={() => closeSettings($)} />
          </Box>
          {rule}
          <Box flexDirection="column" gap="xs">
            <Text weight="medium">Automatic stop</Text>
            <Text size="caption" dimColor>
              At the threshold Claude finishes only the work in progress, saves a checkpoint and stops.
              New messages stay blocked until you unlock or the limit resets.
            </Text>
          </Box>
          <Box flexDirection="row" gap={2} flexWrap="wrap">
            <Box flexDirection="column" flexGrow={1}>
              <Select
                key="threshold"
                label="Threshold"
                autoFocus
                value={String(d.threshold)}
                options={THRESHOLDS.map(t => ({ value: String(t), label: `${t}%` }))}
                onSelect={v => void update($, draft, x => ({ ...x, threshold: Number(v) }))}
              />
            </Box>
            <Box flexDirection="column" flexGrow={1}>
              <Select
                key="windows"
                label="Limits watched"
                value={d.watchWeekly ? 'both' : 'five'}
                options={[
                  { value: 'five', label: 'Only 5 hours' },
                  { value: 'both', label: '5 hours and weekly' },
                ]}
                onSelect={v => void update($, draft, x => ({ ...x, watchWeekly: v === 'both' }))}
              />
            </Box>
          </Box>
          {now !== null && (
            <Box flexDirection="row" alignItems="center" gap={1}>
              {Svg && (
                <Svg
                  source={pill(now, 160, 6, fillOf(now, d.threshold), d.threshold)}
                  alt={`Now ${percent(now)}, stop at ${d.threshold}%`}
                  width={160}
                  height={10}
                />
              )}
              <Text size="caption" dimColor tabular>
                Now {percent(now)} · stop at {d.threshold}%
              </Text>
            </Box>
          )}
          <Box flexDirection="column" gap="xs">
            <Text weight="medium">Message for Claude</Text>
            <Input
              key="message"
              label="How to wrap up"
              rows={3}
              value={d.message}
              placeholder={DEFAULT_MESSAGE}
              submitLabel="save"
              onInput={v => void update($, draft, x => ({ ...x, message: v }))}
              onSubmit={() => void save($)}
            />
            <Text size="caption" dimColor>
              Sent on its own at the threshold, followed by the request to save a checkpoint:
              CHECKPOINT.md, or the file of the skill driving the work.
            </Text>
          </Box>
          {rule}
          <Box flexDirection="row" alignItems="center" gap={2}>
            <Box flexGrow={1} />
            <Button
              key="send"
              plain
              label="Save and send now"
              onPress={async () => {
                const saved = await save($)
                await stop($, saved.message)
              }}
            />
            <Button key="save" variant="primary" label="Save" onPress={() => save($)} />
          </Box>
        </Box>
      )
    }
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const snap = await read($, snapshot)
    const rows = rowsOf(snap)
    const s = await read($, settings)
    const hasData = snap !== null && rows.some(row => row.limit)
    const age = snap ? snap.readAt - snap.dataAt : 0

    return (
      <Box flexDirection="row" alignItems="center" gap={2} width={width}>
        <Box columnGap="xl" flexWrap="wrap" alignItems="center" flexShrink={1}>
          {!hasData && (
            <Text size="caption" dimColor>
              Limit Guard: waiting for Claude's next response
            </Text>
          )}
          {hasData &&
            rows.map(({ kind, label, short, limit }) => {
              const pct = limit?.percentUsed ?? 0
              const stop = stopOf(kind, s)
              const mark = watches(kind, s) ? s.threshold : undefined

              return (
                <Box key={kind} gap="sm" alignItems="center">
                  <Text size="footnote" weight="medium" dimColor>
                    {short}
                  </Text>
                  {Svg ? (
                    <Svg
                      source={pill(pct, 96, 6, fillOf(pct, stop), mark)}
                      alt={`${label}: ${percent(pct)} used${mark ? `, stop at ${mark}%` : ''}`}
                      width={96}
                      height={mark === undefined ? 6 : 10}
                    />
                  ) : (
                    // shortcut: the terminal's Box bar has no tick, the stop reads in "Stop at N%"
                    // at the row's end; draw the bar as cells if a tick is wanted there.
                    <Box width={10} height={1} backgroundColor="subtle">
                      <Box
                        width={`${Math.min(100, Math.round(pct))}%`}
                        height={1}
                        backgroundColor={zone(pct, stop)}
                      />
                    </Box>
                  )}
                  <Text
                    size="footnote"
                    weight="semibold"
                    tabular
                    color={textTone(pct, stop)}
                  >
                    {limit ? percent(pct) : 'n/a'}
                  </Text>
                  <Text size="caption" dimColor tabular>
                    {untilReset(limit?.resetsAt, snap.readAt)}
                  </Text>
                </Box>
              )
            })}
        </Box>
        <Box flexGrow={1} />
        <Box gap={2} alignItems="center" flexShrink={0}>
          {hasData && age >= STALE_MS && (
            <Text size="caption" dimColor tabular>
              updated {ageOf(age)}
            </Text>
          )}
          <Text
            size="caption"
            tabular
            dimColor={g === 'off'}
            color={g === 'off' ? undefined : g === 'locked' ? 'error' : 'warning'}
          >
            {g !== 'off'
              ? g === 'locked' ? 'Stopped' : g === 'stopping' ? 'Wrapping up' : 'Unlocked'
              : s.enabled ? `Stop at ${s.threshold}%` : 'Stop off'}
          </Text>
          <Button
            key="toggle"
            plain
            label={s.enabled ? 'Turn stop off' : 'Turn stop on'}
            onPress={() => setEnabled($, !s.enabled)}
          />
          <Button key="settings" plain label="Settings" onPress={() => openSettings($)} />
        </Box>
      </Box>
    )
  })
}
