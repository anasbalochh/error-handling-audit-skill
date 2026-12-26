## Error-Handling Audit — `plain2` (ticket sales service)

Reviewed all 7 source files. The codebase has a consistent pattern: failures are caught locally and "softened" (logged and papered over) rather than surfaced, and in several places that softening hides real data/financial loss. There's also one structural gap that can take the whole server down. Ordered by severity.

### Critical — single request can crash the entire server
`src/server.js:49` calls `route(services, request, response)` without `await` or `.catch`, and only `GET /orders` has a try/catch (`server.js:31-37`). `GET /events`, `GET /maps`, `POST /refunds`, and the `body()` call inside `POST /payment-events` have no guard. Any rejection there (DB down, `fetch` failure, malformed JSON body) becomes an **unhandled promise rejection**, which crashes the Node process by default — taking down the whole service for every in-flight user, not just the failing request. `start()` only wires up `uncaughtException` (`server.js:47`), not `unhandledRejection`.

### Critical — failed payments get recorded as succeeded
- `src/orders.js:24` — `refund()` swallows a failed `payments.refund` call (`.catch(error => log.error(...))`) and then **unconditionally marks the order as refunded** on the next line. Customer never gets their money back, but the system believes it refunded them.
- `src/retry.js:3-12` — `retry()` logs each failed attempt but has no `throw` after the loop; it silently returns `undefined` once attempts are exhausted. `jobs.js:12` (`payOut`) uses this for the promoter payment transfer, then proceeds to insert a payout row with a null `transfer_id` and **zero out the promoter's balance** (`jobs.js:14`) even though the transfer never happened. Money is lost from the books with no error anywhere.
- `src/orders.js:29-38` — `paymentEvent()` catches DB errors but always returns `{status: 200}` (`server.js:39-42` passes that straight to the client). The code comment says the provider "sends it again until it gets a 200" — but since 200 is returned even on failure, failed webhook writes are **never retried by the provider**, defeating the one mechanism this design relies on for recovery.

### High — unawaited async in a loop
`src/import.js:16` — `sendTickets()` uses `guests.forEach(async (guest) => {...})`. `forEach` doesn't wait on the returned promises: (1) the function returns `Sent ${guests.length} tickets` before any mail is actually sent, so the count is meaningless; (2) any rejection (bad email, DB error marking `sent`) becomes an unhandled rejection — another path to the server-crash issue above, with no try/catch at all for this one.

### High — silent/incorrect state updates
- `src/jobs.js:4-9` — `sendReminders()` uses `Promise.allSettled` (good, won't throw on partial failure) but then marks **every** order as `reminded = true` regardless of which sends actually succeeded, and never inspects or logs the rejected results. Guests whose reminder failed will never get one, and no one will know.
- `src/jobs.js:17-26` — `work()` deletes the job from the queue (`delete from jobs ... returning *`) *before* running the handler. If the handler throws, the error is logged but the job is already gone — no retry, no dead-letter queue. Transient failures (e.g., a blip in `mail.send`) cause permanent job loss.
- `src/import.js:3-12` — `importGuests()` catches per-row insert failures and logs them, but the return message `"${rows.length} guests imported"` counts skipped rows as imported — the caller has no way to know some guests were dropped.

### Medium — error context destroyed
- `src/log.js:1` — the logger's `write()` only keeps `details.message` when `details instanceof Error`. Everywhere else (e.g. `import.js:8` logs `{ row, error }`, a plain object containing an `Error`), `JSON.stringify` serializes that nested `Error` to `{}` — the actual failure reason is lost from the log entirely. Stack traces are never logged anywhere in the app, since this is the only logging path.
- `src/events.js:32-39` — `venue()` catches the DB error and throws a brand-new generic `Error('Could not load the venue')` with no `cause` and no `log.*` call — the original error (what actually failed, e.g. connection refused vs. bad query) is discarded and never recorded anywhere.
- `src/events.js:4-11` — `freeSeats()` turns a DB failure into `[]`, which `eventPage()` then reports to the user as "sold out." A transient DB error is indistinguishable from a real sellout.

### Medium — no compensating action on mid-flow failure
`src/orders.js:3-9` — `buy()` marks seats `held = true` in the DB, then calls `payments.charge()`. If the charge throws (declined card, provider timeout), the error propagates uncaught out of `buy()` up to `server.js`'s try/catch, which does return a 500 — but the seats are never released. They stay held indefinitely with nothing in this codebase to free them.

### Low
- `src/server.js:35` — the `POST /orders` error handler returns `error.stack` in the JSON response body to the client. Leaking internal stack traces to API consumers is an information-disclosure issue, not just a style problem.

### What's actually handled well (for contrast)
- `src/events.js:41-48` (`settings`) distinguishes `ENOENT` from other errors and rethrows appropriately — the right pattern.
- `src/orders.js:11-17` (`buy`'s mail-send failure) logs and enqueues a retry job instead of failing the whole purchase — good degradation.
- `src/jobs.js:6` using `Promise.allSettled` for bulk sends is the right primitive, just not followed through on afterward (see above).

**Root cause in one sentence:** almost every catch block in this codebase optimizes for "don't crash this one function," at the cost of either losing the error's information (`log.js`, `venue()`) or letting a downstream side effect proceed as if the failure didn't happen (`refund`, `payOut`, `paymentEvent`, `sendReminders`) — and the one place that *doesn't* catch (`server.js`'s unawaited `route()`) can bring down the whole process.