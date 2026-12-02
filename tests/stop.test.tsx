import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const NOW = Date.parse('2026-11-26T12:00:00Z')

const RUN = {
  command: 'limits',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const TYPED = { wait: false, origin: { kind: 'composer' } } as const

const DONE = {
  answer: 'done',
  durationMs: 1,
  isAborted: false,
  turnId: 't1',
  reason: 'answer',
} as const

const BAND = {
  plugin: 'limit-guard',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const

// Stands in for the engine beneath the plugin; `usage` is read at each tick,
// null for a session no response has reached yet.
function engine(
  on: On,
  usage: { five: number; week: number; resetsAt?: string } | null,
  store = {},
) {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, store)
  const session = mock.session(on)
  const sent: string[] = []
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { window: 200000 },
      rateLimits: usage
        ? [
            { kind: 'five_hour', percentUsed: usage.five, resetsAt: usage.resetsAt },
            { kind: 'seven_day', percentUsed: usage.week },
          ]
        : [],
    },
  }))
  on('command.register', () => ({ value: { command: 'limits' } }))
  on('prompt.submit', (_, e) => (sent.push(e.text), { text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))

  return { clock, session, sent }
}

test('a pushed measurement shows and stops at once, with no tick', async ($, on) => {
  // The tick would still read 50%: only the push carries the new figures.
  const { session } = engine(on, { five: 50, week: 10 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: 'work', turnId: 't1' })

  await $.session.measure({
    context: { window: 200000 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 90 },
      { kind: 'seven_day', percentUsed: 10 },
    ],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^90%$/ }))?.text).toBe('90%')
  await ui.unmount()
  expect(JSON.stringify(session.appended()[0]?.message)).toContain('CHECKPOINT.md')
})

test('idle at the threshold: a wrap-up turn, then prompts dropped until unlock', async ($, on) => {
  const usage = { five: 50, week: 10 }
  const { clock, sent } = engine(on, usage)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(sent).toEqual([])

  usage.five = 91
  await clock.advance(5000)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Finish only')
  expect(sent[0]).toContain('CHECKPOINT.md')

  // A second tick over the threshold sends nothing more.
  await clock.advance(5000)
  expect(sent).toHaveLength(1)

  await $.turn.complete(DONE)
  const dropped = await $.prompt.submit({ ...TYPED, text: 'do more' })
  expect(dropped.drop).toContain('threshold reached')

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Stopped$/ }))?.text).toBe('Stopped')
  await ui.unmount()

  // Typed while locked, the mod's own command still goes through.
  expect((await $.prompt.submit({ ...TYPED, text: '/limits unlock' })).drop).toBeUndefined()
  await $.command.run({ ...RUN, args: 'unlock' })
  const passed = await $.prompt.submit({ ...TYPED, text: 'resume' })
  expect(passed.text).toBe('resume')
})

test('mid-turn the wrap-up rides the running turn', async ($, on) => {
  const usage = { five: 50, week: 10 }
  const { clock, session, sent } = engine(on, usage)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: 'work', turnId: 't1' })

  usage.five = 95
  await clock.advance(5000)
  expect(sent).toEqual([])
  const rows = session.appended()
  expect(rows).toHaveLength(1)
  expect(JSON.stringify(rows[0]?.message)).toContain('CHECKPOINT.md')

  await $.turn.complete(DONE)
  expect((await $.prompt.submit({ ...TYPED, text: 'again' })).drop).toBeDefined()
})

test('the weekly window counts by default', async ($, on) => {
  // A fresh install: nothing stored yet.
  const { clock, sent } = engine(on, { five: 20, week: 92 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(sent).toHaveLength(1)
})

test('the weekly window is ignored with its toggle off', async ($, on) => {
  const { clock, sent } = engine(on, { five: 20, week: 92 }, {
    settings: { threshold: 90, watchWeekly: false, message: 'Close the open file.' },
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(5000)
  expect(sent).toEqual([])
})

test('the settings card opens above the prompt and saves', async ($, on) => {
  const usage = { five: 20, week: 30 }
  engine(on, usage)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    // The band's button turns the row into the card, in the same band.
    const band = await $.ui.mount({ ...BAND, surface })
    // Drawn as Ponytail's Details: a plain Button.
    expect((await band.find({ type: 'Button', key: 'settings' }))?.props.plain).toBe(true)
    await band.press({ key: 'settings' })
    expect((await band.find({ type: 'Text', text: /^Limit settings$/ }))?.text).toBe(
      'Limit settings',
    )
    // The second round reads what the first saved (80%, weekly on: 30%).
    expect((await band.find({ type: 'Text', text: /^Now / }))?.text).toMatch(/^Now (20|30)% · stop at (90|80)%$/)
    await band.select({ key: 'threshold', value: '80' })
    expect((await band.find({ type: 'Text', text: /^Now / }))?.text).toContain('stop at 80%')
    await band.select({ key: 'windows', value: 'both' })
    await band.input({ key: 'message', text: 'Save and stop.', kind: 'change' })
    await band.press({ key: 'save' })
    expect((await band.find({ type: 'Text', text: /Stop at/ }))?.text).toBe('Stop at 80%')
    await band.unmount()
  }
})

test('the reset unlocks the stop with no new response', async ($, on) => {
  const resetsAt = new Date(NOW + 60000).toISOString()
  const { clock, sent } = engine(on, { five: 95, week: 10, resetsAt })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(sent).toHaveLength(1)
  await $.turn.complete(DONE)
  expect((await $.prompt.submit({ ...TYPED, text: 'before' })).drop).toBeDefined()

  // The reading stays at 95%: no response comes while prompts are dropped.
  await clock.advance(60000)
  expect((await $.prompt.submit({ ...TYPED, text: 'after the reset' })).text).toBe('after the reset')
})

test('the band says how old an unchanged reading is', async ($, on) => {
  const { clock } = engine(on, { five: 20, week: 30 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const fresh = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await fresh.find({ type: 'Text', text: /^updated/ })).toBeUndefined()
  await fresh.unmount()

  await clock.advance(12 * 60000)
  const stale = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await stale.find({ type: 'Text', text: /^updated/ }))?.text).toBe('updated 12 min ago')
  await stale.unmount()
})

test('a session with no response yet shows the reading another session shared', async ($, on) => {
  const latest = { limits: [{ kind: 'five_hour', percentUsed: 70 }], at: NOW - 3 * 60000 }
  engine(on, null, { latest })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^70%$/ }))?.text).toBe('70%')
  await band.unmount()
})

test('a fresher reading of its own wins over the shared one', async ($, on) => {
  const latest = { limits: [{ kind: 'five_hour', percentUsed: 70 }], at: NOW - 3 * 60000 }
  engine(on, { five: 40, week: 10 }, { latest })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^40%$/ }))?.text).toBe('40%')
  expect(await band.find({ type: 'Text', text: /^70%$/ })).toBeUndefined()
  await band.unmount()
})

test('an unlock in another session holds here until the reset', async ($, on) => {
  const resetsAt = new Date(NOW + 3600000).toISOString()
  const { clock, sent } = engine(on, { five: 95, week: 10, resetsAt }, { pausedUntil: NOW + 3600000 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(sent).toEqual([])
  expect((await $.prompt.submit({ ...TYPED, text: 'go on' })).text).toBe('go on')
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^Unlocked$/ }))?.text).toBe('Unlocked')
  await band.unmount()
})

test('with the stop off the bars stay and nothing stops; back on it acts at the next tick', async ($, on) => {
  const usage = { five: 50, week: 10 }
  const { clock, sent } = engine(on, usage)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'toggle' })
  expect((await band.find({ type: 'Text', text: /^Stop off$/ }))?.text).toBe('Stop off')
  // The bars stay, with no tick for a stop.
  const bars = (await band.findAll({ type: 'Svg' })).map(b => String(b.props.source))
  expect(bars).toHaveLength(2)
  expect(bars[0]).not.toContain('height="10"')
  await band.unmount()

  usage.five = 95
  await clock.advance(5000)
  expect(sent).toEqual([])
  expect((await $.prompt.submit({ ...TYPED, text: 'go on' })).text).toBe('go on')

  const again = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await again.press({ key: 'toggle' })
  await again.unmount()
  await clock.advance(5000)
  // sent also holds the typed "go on".
  expect(sent).toHaveLength(2)
  expect(sent[1]).toContain("CHECKPOINT.md")
})

test('turning the stop off releases a lock', async ($, on) => {
  const { clock, sent } = engine(on, { five: 95, week: 10 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(sent).toHaveLength(1)
  await $.turn.complete(DONE)
  expect((await $.prompt.submit({ ...TYPED, text: 'blocked' })).drop).toBeDefined()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'toggle' })
  await band.unmount()
  expect((await $.prompt.submit({ ...TYPED, text: 'free' })).text).toBe('free')
})

test('a stop stored off sends nothing over the threshold', async ($, on) => {
  const { clock, sent } = engine(on, { five: 95, week: 95 }, {
    settings: { enabled: false, threshold: 90, watchWeekly: true, message: '' },
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(5000)
  expect(sent).toEqual([])
})
