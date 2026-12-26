## Error Handling Audit — Tickets app

Scope: all 7 files in `src/` (~150 LOC total). Findings ordered by severity.

### Critical

**1. Unhandled rejections in the HTTP router (`server.js:46-51`)**
`start()` calls `route(services, request, response)` without `await` or `.catch()`. Inside `route`, three branches have no try/catch at all:
- `GET /events` → `eventPage()` (hits `db.query`)
- `GET /maps` → `seatMap()` (hits `fetch`)
- `POST /refunds` → `refund()` (hits `db.query`)
- `POST /payment-events` → `body(request)` is called *outside* any try/catch, so malformed JSON from the payment provider throws unguarded.

Any failure in these paths (DB hiccup, network blip, bad payload) becomes an unhandled promise rejection. The only safety net is `process.on('uncaughtException', ...)`, which logs and does nothing else — it was clearly written assuming sync throws, not async rejections. Net effect: the client's request just hangs forever (no response sent), and depending on Node's unhandled-rejection mode the whole process can go down, taking every in-flight request with it. One bad `/maps` request or a 2-second DB blip can be a full outage. **This is the one fix that matters most** — wrap the whole dispatch in try/catch and always send a response.

**2. `retry()` silently swallows terminal failure (`retry.js:3-12`)**
When all `times` attempts fail, the loop just ends — no `throw`, no return. The function returns `undefined` as if it had succeeded. Every caller loses the ability to distinguish "succeeded" from "failed after retries."

**3. `payOut` pays out on a failed transfer (`jobs.js:11-15`)**
Direct consequence of #2: if `payments.transfer` fails every retry, `transfer` is `undefined`, `payout` is inserted with a null `transfer_id`, and the promoter's `balance` is zeroed anyway. Money that was never sent is recorded as paid and the balance is wiped — silent fund loss with no alert.

**4. `refund` reports success even when the provider call fails (`orders.js:21-27`)**
`payments.refund(...).catch(error => log.error(...))` swallows the failure, then the function unconditionally marks the order `refunded = true` and returns `{ ok: true, message: 'We sent back X euros' }`. A customer can be told they were refunded when they weren't.

**5. `buy` never releases held seats on failure (`orders.js:3-19`)**
Seats are marked `held = true` before `payments.charge`. If the charge throws (card declined, provider timeout) or the subsequent order insert fails, there is no catch/rollback — the seats stay held forever, unsellable, with nothing to release them.

### High

**6. `sendTickets` uses `.forEach` with an async callback (`import.js:14-21`)**
`guests.forEach(async (guest) => { await mail.send(...); await db.query(...) })` doesn't wait for any iteration and has no inner try/catch. The function returns `"Sent N tickets"` before any mail is actually sent, and any send/DB error becomes an unhandled rejection that surfaces later, detached from the call that caused it.

**7. `paymentEvent` always returns 200, even on failure (`orders.js:29-38`)**
The code's own comment says "the provider sends an event again until it gets a 200" — i.e. retry depends on returning non-200 on failure. But the catch block only logs and falls through to `return { status: 200 }` regardless. A transient DB error during webhook processing permanently drops that event instead of triggering the provider's retry.

**8. `work()` deletes the job before processing it (`jobs.js:17-26`)**
`delete from jobs where id = (...) returning *` removes the row first, then runs the handler. If the handler throws, the error is logged but the job is already gone — no retry, no dead-letter queue. Every transient handler failure is a silent, permanent data loss.

**9. `sendReminders` marks all orders reminded regardless of send outcome (`jobs.js:4-9`)**
`Promise.allSettled` correctly prevents one failed email from blocking the rest, but the settled results are never inspected — every order (including ones whose `mail.send` failed) gets `reminded = true`. Failed reminders are lost with no log entry and no retry.

### Medium

**10. Stack traces leaked to HTTP clients (`server.js:35`)**
`send(500, { message: error.message, stack: error.stack })` returns the full stack trace in the API response for any failed order. Information disclosure — exposes file paths and internals to callers.

**11. `freeSeats` swallows DB errors into an empty array (`events.js:4-11`)**
On a DB failure it returns `[]` and logs a warning, but the caller (`eventPage`) can't tell "no seats" from "DB is down" — it will render **"sold out"** to customers during an outage instead of an error.

**12. `venue` discards the original error (`events.js:32-39`)**
The bare `catch { throw new Error('Could not load the venue') }` drops the original error entirely — no `log.error`, no `cause`. Inconsistent with every other DB-error path in the codebase (which at least logs), and makes production debugging of venue-load failures impossible from logs alone.

**13. `log.js` drops the stack trace for every logged Error (`log.js:1`)**
`details instanceof Error ? details.message : details` keeps only `error.message`. Every single `log.error(...)` call in the app (order failures, job failures, payment event failures, etc.) loses the stack trace in the actual log output — this undermines debugging everywhere `log.error` is used.

**14. `importGuests` reports attempted count, not succeeded count (`import.js:3-12`)**
Per-row errors are caught and logged (good pattern), but the return message `"${rows.length} guests imported"` uses the input length, not a count of rows that actually succeeded — callers get a misleading success count whenever any row was skipped.

### Low / notes
- `priceIn` (`events.js:20-24`) has no error handling at all (fetch failure, timeout, or a response missing `rate` → `NaN` silently formatted as a price) and `readCookie` (`server.js:6`) — neither is currently wired into `route()`, so they're latent rather than active bugs, but worth fixing before they're used.
- `settings()` (`events.js:41-48`) is the one place in the codebase that handles errors correctly: narrow catch on a known error code (`ENOENT`), explicit fallback, rethrow otherwise. Worth using as the template when fixing the others.

### Suggested priority
Fix #1 first (it's the systemic one — a single bad request can take down the whole server or hang silently). Then #2 (retry swallowing), since #3 inherits directly from it. Then the three "lies to the caller" bugs (#4, #7, #9) since they involve money/data correctness, not just crashes.