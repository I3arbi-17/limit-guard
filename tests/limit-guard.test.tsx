import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'limit-guard',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const

const RUN = {
  command: 'limits',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const NOW = Date.parse('2026-11-26T12:00:00Z')

test('shows both windows and refreshes every 5 seconds', async ($, on) => {
  // Nothing sits beneath the plugin: each hook here stands for the engine.
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  let fiveHour = 42
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { window: 200000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-11-26T14:30:00Z' },
        { kind: 'seven_day', percentUsed: 75.5, resetsAt: '2026-11-29T15:00:00Z' },
      ],
    },
  }))
  on('command.register', () => ({ value: { command: 'limits' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^42%$/ }))?.text).toBe('42%')
    expect((await ui.find({ type: 'Text', text: /^75\.5%$/ }))?.text).toBe('75.5%')
    expect((await ui.find({ type: 'Text', text: /Resets in 2h/ }))?.text).toBe('Resets in 2h 30m')
    expect((await ui.find({ type: 'Text', text: /Resets in 3d/ }))?.text).toBe('Resets in 3d 3h')
    await ui.unmount()
  }

  // Desktop draws the pill bars as Svg; the terminal, which has none, Boxes.
  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const bars = await desktop.findAll({ type: 'Svg' })
  expect(bars).toHaveLength(2)
  expect(String(bars[0]?.props.source)).toContain('rx="3"')
  // 75.5% of a week watched by default, stop at 90% (red from 80%): yellow nearly orange.
  expect(String(bars[1]?.props.source)).toContain('#e88b3a')
  await desktop.unmount()

  fiveHour = 43
  await clock.advance(5000)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^43%$/ }))?.text).toBe('43%')
  await ui.unmount()
})

test('says there is no reading before the first response', async ($, on) => {
  mock.store(on)
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 200000 }, rateLimits: [] },
  }))
  on('command.register', () => ({ value: { command: 'limits' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ type: 'Text', text: /waiting/ })).toBeDefined()
  await ui.unmount()
})

test('/limits with no or an unknown argument answers usage', async ($, on) => {
  mock.store(on)
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 200000 }, rateLimits: [] },
  }))
  on('command.register', () => ({ value: { command: 'limits' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const args of ['', 'boh']) {
    expect((await $.command.run({ ...RUN, args })).text).toContain('Usage:')
  }
})

// The band's first bar (5 hours) at each reading, with the stop at `threshold`.
async function bandBars(
  $: Engine,
  on: On,
  fiveHour: number,
  week: number,
  threshold: number,
) {
  mock.clock(on, { now: NOW })
  mock.store(on, { settings: { threshold, watchWeekly: false, message: '' } })
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { window: 200000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-11-26T14:30:00Z' },
        { kind: 'seven_day', percentUsed: week, resetsAt: '2026-11-29T15:00:00Z' },
      ],
    },
  }))
  on('command.register', () => ({ value: { command: 'limits' } }))
  // A reading past the stop sends the wrap-up.
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const bars = (await ui.findAll({ type: 'Svg' })).map(b => String(b.props.source))
  await ui.unmount()

  return bars
}

test('green below 50%, with the stop as a tick on the 5-hour bar only', async ($, on) => {
  const [five, week] = await bandBars($, on, 40, 40, 90)
  expect(five).toContain('#46A758')
  // 96 wide, a 2-wide tick centred on 90%.
  expect(five).toContain('<rect x="85" width="2" height="10"')
  expect(week).toContain('#46A758')
  expect(week).toContain('height="6"')
  expect(week).not.toContain('height="10"')
})

test('yellow from 50%', async ($, on) => {
  const [five] = await bandBars($, on, 50, 0, 90)
  expect(five).toContain('#e5b83b')
})

test('red from 10 points short of the stop', async ($, on) => {
  const [five, week] = await bandBars($, on, 65, 65, 75)
  expect(five).toContain('#E5534B')
  // The week is not watched: it runs to 100%, still on the way.
  expect(week).not.toContain('#E5534B')
  expect(week).not.toContain('#46A758')
})

test('red past the stop', async ($, on) => {
  const [five] = await bandBars($, on, 97, 0, 90)
  expect(five).toContain('#E5534B')
})
