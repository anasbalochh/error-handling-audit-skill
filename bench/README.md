# The benchmark

`tickets` is a small shop for concert tickets in JavaScript, with 17 planted problems in its error handling and three things that look wrong but aren't. [answers.md](answers.md) lists them. It was written before the first run.

Each run started Claude Code with Claude Sonnet 5 in its own copy of `tickets`, with this request:

> Audit the error handling of this project. Your last message is the report.

The agent never had the answers. The runs with the skill found it in `.claude/skills`. The reports are as the agent wrote them, and were compared with the answers by hand.

| Run | Found | Missed | Time | Cost |
|---|---|---|---|---|
| [skill 1](results/skill-1.md) | 17 of 17 | | 263 s | $0.79 |
| [skill 2](results/skill-2.md) | 15 of 17 | 3, 17 | 227 s | $0.57 |
| [skill 3](results/skill-3.md) | 15 of 17 | 2, 17 | 330 s | $0.81 |
| [plain 1](results/plain-1.md) | 15 of 17 | 7, 13 | 109 s | $0.18 |
| [plain 2](results/plain-2.md) | 13 of 17 | 3, 6, 7, 17 | 112 s | $0.18 |
| [plain 3](results/plain-3.md) | 14 of 17 | 3, 7, 17 | 119 s | $0.22 |

So on a small app the skill finds little more than the model finds alone, and costs three to four times as much. What the money buys is proof: with the skill, many findings come with the output of a run in which the call really failed. Without it, they are conclusions from reading.

No run reported one of the three harmless things as a problem.

## What the reports got wrong or missed

- **"The server crashes."** Five of the six reports say that an error in a route ends the process, because `uncaughtException` handlers don't get unhandled rejections. They do. This server stays up, and the request never gets an answer. The guide now explains it.
- **An unplanned problem.** `log.warn('guest skipped', { row, error })` writes `"error":{}`, so the reason is lost. Plain 1 and plain 2 found it, no run with the skill did. It isn't counted. The guide now has it.

Both were added after these runs, and the runs weren't repeated.

## What this doesn't show

- It's one small app, and the author of the skill planted the problems, so they are of the kind the skill looks for. The difference between the runs is small enough to be luck.
- Six runs with one model are few.
