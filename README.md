<img src=".claude-plugin/icon.png" width="96" alt="">

# limit-guard

A Claude Code mod for people on the **Pro plan** who don't want to burn through their usage limits by accident. Run out of your limit and you either wait for the reset or, with extra usage turned on, keep going at API prices. limit-guard keeps both limits in view above the prompt and stops Claude in an orderly way before you get there: it lets Claude finish only the work in progress, save a checkpoint, and then holds new messages until the limit resets. It works on the Max plan too.

## What it does

- **Live percentages.** A row above the prompt shows the 5-hour session limit and the weekly limit. The bars update as soon as Claude Code gets new figures: after each response, and every time a limit goes up a whole point. Each bar shows the time left until its reset; the countdowns and readings from other sessions refresh every 5 seconds.
- **Colours.** Green below 50%, yellow turning orange from 50%, red from 10 points before the stop. A tick on the bar marks the threshold.
- **Automatic stop.** At the threshold (90% by default, on both the 5-hour and the weekly limit) Claude gets your wrap-up message, finishes only the current operation and saves a checkpoint: it updates the progress file of the skill or MCP driving the work, or writes `CHECKPOINT.md` in the project folder. New messages then stay blocked until the limit resets or you unlock by hand.
- **On/off.** The **Turn stop off** button in the row turns the stop and the block off and keeps only the bars; **Turn stop on** brings them back. Off releases a lock in place; back on past the threshold, the stop acts within 5 seconds. The choice holds across sessions.
- **Several sessions.** The latest reading and an unlock apply to every open session.

## Commands

| Command | What it does |
| --- | --- |
| `/limits settings` | Opens the stop settings |
| `/limits unlock` | Unlocks Claude; the stop comes back after the limit resets |

In the settings you pick the threshold (50% to 95%), whether the stop watches only the 5-hour limit or the weekly one too, and the message Claude gets to wrap up its work. The **Settings** button at the end of the row opens them too.

## Install

At the prompt of a Claude Code session in the terminal:

```
/plugin install limit-guard --marketplace I3arbi-17/limit-guard
```

Answer `y` to add the marketplace, then pick a scope (user is the first).

From a shell:

```bash
claude plugin install limit-guard --marketplace I3arbi-17/limit-guard
```

In the desktop app, where `/plugin` is not available: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `I3arbi-17/limit-guard`, then **Add plugin**.

## Requirements

A Claude Code version that loads mods (plugins with a `hooks` module). Tested with Claude Code 2.1.331. Usage limits are reported only on the Pro and Max plans. The figures arrive with the model's responses, so the first reading shows after the first response of the session.

## Development

```bash
claude plugin validate .
claude plugin test .
npx -p typescript tsc -p .
```

The type-check uses the types Claude Code writes to `.claude-plugin/types/` when it loads the mod; that folder stays out of git. `assets/icon-source.svg` is the icon's source.

## License

[MIT](LICENSE)
