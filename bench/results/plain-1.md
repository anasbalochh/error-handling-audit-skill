## Error Handling Audit — Tickets

8 files, no framework, all async. Error handling is inconsistent: some paths are careful, several silently corrupt state, and one gap can take the whole server down on a single bad request.

### Critical

**1. Unhandled rejections can crash the whole server (`src/server.js:48-50`)**
`start()` calls `route(services, request, response)` without `await` or `.catch`. Only the `POST /orders` branch has a try/catch (`server.js:31-37`). Every other branch — `GET /events`, `GET /maps`, `POST /refunds`, malformed-JSON bodies into `POST /payment-events` — can reject with nothing to catch it. On Node ≥15, an unhandled rejection terminates the process by default. A single DB hiccup on `GET /events`, or one malformed JSON body, kills the server for every concurrent client, not just the failing request. The `uncaughtException` handler at line 47 doesn't cover this (rejections ≠ exceptions), and even that handler just logs and keeps running — continuing after an uncaught exception is explicitly unsafe per Node's own guidance; it should log and exit, letting a supervisor restart.

**2. `retry()` swallows total failure and returns `undefined` instead of throwing (`src/retry.js:3-12`)**
When all attempts fail, the loop just ends — no `throw`, no re-raise of the last error. The only caller, `payOut` (`src/jobs.js:11-15`), does `const transfer = await retry(...)` then `transfer?.id`. If the payment provider is down for all 3 attempts, `transfer` is `undefined`, but `payOut` proceeds anyway: it inserts a payout row and **zeroes the promoter's balance even though no money was ever transferred.** This is silent financial data corruption, not just a logging gap.

**3. `refund()` marks orders refunded even when the refund call failed (`src/orders.js:21-27`)**
`payments.refund(...).catch(error => log.error(...))` absorbs the provider error, and execution continues to `update orders set refunded = true` and returns `"We sent back X euros"` to the customer — regardless of whether the refund actually happened. A provider outage means customers are told they were refunded when they weren't.

**4. `sendTickets` uses `forEach` with an async callback (`src/import.js:14-21`)**
`guests.forEach(async (guest) => { await mail.send(...); await db.query(...) })` — `forEach` ignores the returned promises entirely. Consequences: (a) the function returns `` `Sent ${guests.length} tickets` `` immediately, before any mail is actually sent — the count is fabricated; (b) any rejection from `mail.send` or `db.query` becomes an unhandled promise rejection, invisible to the caller and (per finding #1) a potential process crash.

### High

**5. `paymentEvent` always returns 200, defeating the provider's retry mechanism (`src/orders.js:29-38`)**
The code catches DB errors and logs them, but the comment says "the provider sends the event again until it gets a 200" — yet the function returns `{status: 200}` unconditionally, even in the `catch` branch. A transient DB failure means the event is acknowledged and never retried — it's lost permanently, which is the opposite of the intended behavior.

**6. `buy()` leaves seats permanently held if the charge or insert fails (`src/orders.js:3-19`)**
Seats are marked `held = true` first; only then is `payments.charge` called, then the order inserted. Neither call is wrapped — if either rejects, the error propagates up uncaught by `buy`, but the seats were already held and are never released. Those seats become permanently unbookable until someone manually intervenes. Worse sub-case: if the charge succeeds but the subsequent `insert into orders` fails (e.g. DB blip right after charging), the customer is charged with no order record and no compensating refund anywhere in the code.

**7. Job queue has no retry/dead-letter handling, and failures can lose money silently (`src/jobs.js:17-26`)**
`work()` deletes the job row (`delete ... returning *`) *before* running the handler. If the handler throws, it's logged and the job is gone — one attempt, no retry, no DLQ. Combined with `payOut` performing a real `payments.transfer` as a side effect: if the transfer succeeds but a later step in the same handler throws (e.g. the balance-zeroing update), the job is dropped having already paid out, while the promoter's balance is never zeroed — risking a duplicate payout next run.

**8. Stack traces leaked to HTTP clients (`src/server.js:35`)**
The `/orders` error handler returns `{ message: error.message, stack: error.stack }` to the caller — an information-disclosure issue (internal paths, call structure) that shouldn't reach API consumers.

### Medium

**9. The logger silently discards error detail (`src/log.js:1`)**
`write` does `details instanceof Error ? details.message : details`, then `JSON.stringify`s it.
- Every `log.error(..., error)` call across the codebase loses the stack trace — only `.message` survives, making production debugging harder.
- `import.js:8` calls `log.warn('guest skipped', { row, error })` — here `details` is a plain object, not an `Error`, so the `instanceof` check fails and the raw object goes to `JSON.stringify`. Since `Error.message`/`.stack` aren't enumerable, `JSON.stringify({ row, error })` serializes the error as `{}`. The one log line that's supposed to explain *why* a guest import failed logs no error information at all.

**10. `eventPage` has no DB error handling of its own (`src/events.js:13-18`)**
`services.db.query('select * from events...')` isn't wrapped — relies entirely on caller-side handling, which (per finding #1) doesn't exist for `GET /events`.

**11. `freeSeats` turns a DB outage into "sold out" (`src/events.js:4-11`)**
On a query failure it logs and returns `[]`. `eventPage` then reports the event as sold out. A real outage is indistinguishable from "no seats," misleading users and masking the actual problem.

**12. `priceIn` doesn't check response status or validate the parsed body (`src/events.js:20-24`)**
Unlike `seatMap`, it never checks `response.ok`. A 4xx/5xx from the rates API gets `.json()`'d anyway (may throw, or may succeed with an error payload), and `rate` is used unchecked — a non-numeric `rate` silently produces `"NaN EUR"` style output rather than an error.

**13. `seatMap`'s thrown error is unhandled by its only caller (`src/events.js:26-30`, `server.js:29`)**
`GET /maps` calls `seatMap(id)` inside `send(200, await seatMap(id))` with no try/catch — same root cause as finding #1, called out separately because it's a network call (fetch) which is more likely to fail than a local DB.

**14. `venue()` discards the original error (`src/events.js:32-39`)**
The `catch` block throws a brand-new generic `Error('Could not load the venue')` without logging or chaining the original error (no `cause`, no `log.error`). Whether the failure was a connection error, bad SQL, or something else is unrecoverable from logs.

### Low

**15. `importGuests` reports a misleading success count (`src/import.js:3-12`)**
Per-row failures are caught, logged, and skipped — reasonable for bulk import — but the return value `` `${rows.length} guests imported` `` always reports the submitted count, not the actually-inserted count. Callers can't tell any rows failed without parsing logs.

**16. `body()` has no JSON-parse error handling of its own (`src/server.js:14-18`)**
Relies entirely on the caller; fine for `POST /orders` (which has a catch) but not for `POST /payment-events` (which doesn't — see finding #1).

### What's handled well, for contrast
- `settings()` in `events.js:41-48` is the model in this codebase: catches, inspects `error.code`, handles the known case, re-throws everything else.
- `readCookie` in `server.js:6-12` correctly treats a parse failure as an optional/advisory value, not an error.
- `buy()`'s mail-send fallback (`orders.js:11-17`) is a good pattern: catch, log, queue a compensating job — this is exactly what's missing in `refund()` and `paymentEvent`.

### Priority
Fix #1 (unhandled rejections/crash) and #2 (retry swallowing failure) first — one is a server-wide availability risk, the other is silent financial corruption. #3, #5, #6 are the same class of bug (treating a failed external call as success) and should be fixed together. #9's logger fix is cheap and improves visibility into everything else.