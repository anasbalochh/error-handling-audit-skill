# error-handling-audit-skill

An agent skill that finds failures nobody would notice, and proves them. It makes one call fail at a time, in a copy of your project, and shows you what your users would see.

For swallowed errors, empty catch blocks, missing timeouts, and code that says "success" when the payment failed. Works with Claude Code, Codex, Copilot, OpenCode and other agents that read `SKILL.md`. For JavaScript, TypeScript and Python.

[![test](https://github.com/anasbalochh/error-handling-audit-skill/actions/workflows/test.yml/badge.svg)](https://github.com/anasbalochh/error-handling-audit-skill/actions/workflows/test.yml)

## For humans

This code looks careful. It even logs the error:

```js
await payments.refund(order.charge_id, order.total).catch((error) => log.error('refund failed', error))
await db.query('update orders set refunded = true where id = $1', [orderId])
return { ok: true, message: `We sent back ${order.total} euros` }
```

Now let the payment provider be away:

```
src/orders.js:24  payments.refund()
    {"level":"error","message":"refund failed","details":"This call was made to fail"}
    { ok: true, message: 'We sent back 40 euros' }
```

The customer reads that the money is on its way, the order is marked as refunded, and nobody will try again.

Ask your agent, inside your project:

```
audit the error handling of this project
what does the user see when the payment provider is down?
find silent failures in src/jobs
```

You get a report like this:

> | # | Level | Problem | Where |
> |---|---|---|---|
> | 1 | Critical | Refund reported as sent even when the payment provider's refund call fails | src/orders.js:24 |
> | 2 | Critical | Promoter payout balance zeroed even when the transfer never happened | src/jobs.js:11-14 |
> | 3 | Critical | Seats held forever (never sold, never released) when the charge or order insert fails after seats are locked | src/orders.js:4-9 |
> | 11 | Medium | DB outage on the seat-availability query is shown to customers as "sold out" | src/events.js:4-11 |

From [a real report](bench/results/skill-1.md), shortened. It also has the proof and a fix for the problems.

Your files stay as they are: calls are made to fail in a temporary copy. The agent uses fakes for your database and payments, so nothing real is charged or sent.

### Does it work?

A small shop with 17 planted problems was audited by Claude Code with Claude Sonnet 5:

| | Problems found, of 17 | Cost per audit | Time |
|---|---|---|---|
| With the skill | **17, 15, 15** | $0.57 to $0.81 | 4 to 6 minutes |
| Without | 15, 14, 13 | $0.18 to $0.22 | 2 minutes |

To be honest about it: on a small app a good model finds almost as much by reading. What the skill adds is mostly the proof, a run in which the call really failed, and a list that keeps the agent from skipping things such as timeouts. [All reports, the answers, and what the reports got wrong](bench/README.md).

### The scanner

It also ran over 9,644 files of five open source apps (documenso, dub, open-webui, langfuse and dify). Of 30 findings picked at random, all 30 really were places where a failure is caught and goes no further. But only about 7 looked worth fixing. The others were fine: a cache, a metric, a fallback on purpose. That's why the agent reads each one before it reports it.

### What it looks for

| | |
|---|---|
| **The caller is told that it worked** | A refund that failed, "300 rows imported" with 12 skipped, a webhook that answers 200 anyway |
| **A failure looks like nothing** | "Sold out" or "no orders yet" because the database is away |
| **Half done** | Seats held for ever, a charge without an order, a job deleted before it ran |
| **Nobody waits** | `forEach(async …)`, results of `allSettled` that nobody reads |
| **It never ends, or gives up quietly** | Calls without a time limit, retry functions that return `undefined` in the end |
| **The reason is lost, or shown to everyone** | Errors without a cause, logs with `{}`, stack traces in the answer |

What it can't do: decide for you which failures matter. And `fail.mjs` lets calls fail at once; it doesn't test slow answers or two requests at the same time.

## For agents

### Install

Any agent, with the [skills](https://github.com/vercel-labs/skills) command:

```bash
npx skills add anasbalochh/error-handling-audit-skill
```

Claude Code, as a plugin:

```
/plugin marketplace add anasbalochh/error-handling-audit-skill
/plugin install error-handling-audit@error-handling-audit-skill
```

By hand: copy the folder `skills/error-handling-audit` into the skills folder of your agent.

| Agent | Skills folder |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` |
| GitHub Copilot | `~/.copilot/skills/`, or `.github/skills/` in a repository |
| OpenCode | `~/.config/opencode/skills/` |
| Antigravity | `~/.gemini/config/skills/` |

The tools need Node.js 22 or newer and git, and have no dependencies.

### Files

| File | What it is |
|---|---|
| [SKILL.md](skills/error-handling-audit/SKILL.md) | The steps of an audit |
| [references/failures.md](skills/error-handling-audit/references/failures.md) | How failures disappear, and what is harmless |
| [scripts/scan.mjs](skills/error-handling-audit/scripts/scan.mjs) | Finds code that hides failures |
| [scripts/fail.mjs](skills/error-handling-audit/scripts/fail.mjs) | Makes one call fail at a time and shows what comes out |
| [bench/](bench) | The shop with planted problems, the answers and the reports |

### The tools on their own

```bash
node skills/error-handling-audit/scripts/scan.mjs path/to/project
```

For `fail.mjs`, write a small script that uses your code with fakes and prints what the user would see:

```js
// try.mjs
import { refund } from './src/orders.js'
const db = { query: async () => [{ id: 1, total: 40 }] }
const payments = { refund: async () => ({ id: 're_1' }) }
console.log(await refund({ db, payments }, 1))
```

```bash
# inside the project
node path/to/fail.mjs --script try.mjs src/orders.js:21-27
```

It tells apart: no trace at all, a different output, an error, a run that hangs, and calls that the script never reached.

To accept a finding of the scanner, write why on the line above it:

```js
// audit-ignore: log-only the page works without the counter
await countView(page).catch((error) => log.warn('view not counted', error))
```

## Contributing

A false alarm or a hidden failure that it missed is the most useful thing to report: open an issue with the code. Run our tests with `npm test`.

## License

[MIT](LICENSE)
