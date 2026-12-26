# Error handling audit: Tickets

When something fails here — a declined card, a down database, a bounced email — the code almost always keeps going and tells the customer, the promoter, or the payment provider that it worked. Fix `payOut`, `refund`, `buy` and `paymentEvent` in `src/orders.js`/`src/jobs.js` first: these move money and silently make it disappear or get reported as moved when it wasn't.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Promoter payout is zeroed out even when the bank transfer never succeeded | src/jobs.js:11-15, src/retry.js |
| 2 | Critical | Refund is reported as sent to the customer even when the payment provider rejected it | src/orders.js:21-27 |
| 3 | High | Seats stay held forever when the card is declined — inventory lost, never released | src/orders.js:3-9 |
| 4 | High | Disputed/charge webhook always returns 200, even when nothing was stored — provider stops retrying, dispute is lost | src/orders.js:29-38 |
| 5 | High | `sendTickets` reports success before any mail is sent, and a failed send is an unhandled rejection | src/import.js:14-21 |
| 6 | High | Any database/network failure on most routes crashes the entire server for every user in flight | src/server.js:46-51 |
| 7 | Medium | `importGuests` reports "all imported" even when some rows failed | src/import.js:3-12 |
| 8 | Medium | A reminder email that bounced is still marked as sent — never retried | src/jobs.js:4-9 |
| 9 | Medium | A failed background job is deleted from the queue before it's known to have failed — no retry, no dead-letter | src/jobs.js:17-26 |
| 10 | Medium | `seatMap` fetch has no timeout and can hang a request forever | src/events.js:26-30 |
| 11 | Medium | A database outage looks identical to "sold out" to the customer | src/events.js:4-17 |
| 12 | Low | `priceIn` never checks the HTTP status before parsing JSON | src/events.js:20-24 |
| 13 | Low | Internal error message and stack trace are sent straight to the HTTP client | src/server.js:33-36 |
| 14 | Low | The real database error behind "Could not load the venue" is discarded, not logged | src/events.js:32-39 |

### 1. Payout zeroes a promoter's balance even though no money ever moved
**Where:** src/jobs.js:11-15, and the root cause in src/retry.js:3-12
**When this fails:** `payments.transfer()` keeps failing (bank down, account invalid) through all 3 retries.
**What happens:** `retry()` logs each failed attempt and, after the last one, falls off the end of the function returning `undefined` instead of throwing. `payOut` never notices: it inserts a payout row with `transfer_id: null` and then unconditionally runs `update promoters set balance = 0`. The promoter's balance is wiped out and a payout record exists, but no transfer ever happened — the money is just gone from the books.
**Proof:**
```
db calls made (note: balance zeroed with no real transfer):
  insert into payouts (promoter_id, amount, transfer_id)  [9,500,null]
  update promoters set balance = 0 where id = $1 [9]
```
**Fix:**
```js
// src/retry.js — rethrow once attempts are exhausted
export async function retry(run, times = 3) {
  let last
  for (let attempt = 1; attempt <= times; attempt++) {
    try { return await run() }
    catch (error) { last = error; log.warn(`attempt ${attempt} of ${times} failed`, error); await new Promise((r) => setTimeout(r, 10 * attempt)) }
  }
  throw last
}
```
With that, `payOut`'s `await retry(...)` throws instead of silently continuing, so the two `db.query` calls after it never run on a failed transfer.

### 2. Refund tells the customer their money is back, even when the payment provider refused
**Where:** src/orders.js:21-27
**When this fails:** `payments.refund()` rejects (provider down, charge already refunded, network error).
**What happens:** The rejection is caught and only logged (`.catch(error => log.error(...))`). Execution carries on exactly as if it had succeeded: the order is marked `refunded = true` and the handler returns `{ ok: true, message: 'We sent back 40 euros' }`. The customer is told the refund happened; it didn't, and the `refunded` flag now prevents anyone from retrying it.
**Proof:**
```
caller gets: { ok: true, message: 'We sent back 40 euros' }
db calls made: [ 'select * from orders where id = $1', 'update orders set refunded = true where ' ]
```
**Fix:**
```js
export async function refund({ db, payments }, orderId) {
  const [order] = await db.query('select * from orders where id = $1', [orderId])
  if (!order) return { ok: false, message: 'No such order' }
  await payments.refund(order.charge_id, order.total) // let it throw
  await db.query('update orders set refunded = true where id = $1', [orderId])
  return { ok: true, message: `We sent back ${order.total} euros` }
}
```
Let the caller (the route in `server.js`) catch it and tell the customer the refund failed, instead of marking it done.

### 3. A declined card leaves seats held forever
**Where:** src/orders.js:3-9
**When this fails:** `payments.charge()` rejects after seats were already marked `held = true`.
**What happens:** `buy()` throws, which `server.js` catches and returns a 500 — but nothing ever sets those seats back to `held = false`. They are permanently unavailable: not sold, not purchasable again, with no code path that releases them.
**Proof:**
```
buy() throws: card declined
db calls made (seats were held, never released): [ 'update seats set held = true where event_id = $1 a' ]
```
**Fix:**
```js
const held = await db.query('update seats set held = true where event_id = $1 and id = any($2) and not held returning id', [eventId, seats])
if (held.length !== seats.length) return { ok: false, message: 'One of these seats was just taken' }
const total = held.length * 40
let charge
try {
  charge = await payments.charge(card, total)
} catch (error) {
  await db.query('update seats set held = false where event_id = $1 and id = any($2)', [eventId, seats])
  throw error
}
```

### 4. A disputed-charge webhook is acknowledged even when it was never stored
**Where:** src/orders.js:29-38
**When this fails:** `db.query` fails while inserting the event or marking the order disputed (e.g. a brief database outage).
**What happens:** The failure is caught, logged, and `{ status: 200 }` is returned anyway. The code comment says the provider "sends the event again until it gets a 200" — but it always gets 200, including on failure, so it never retries. The dispute is permanently dropped with nothing but one log line.
**Proof:**
```
response sent back to the payment provider: { status: 200 }
```
**Fix:**
```js
export async function paymentEvent({ db }, event) {
  await db.query('insert into payment_events (id, kind, charge_id) values ($1, $2, $3) on conflict do nothing', [event.id, event.kind, event.charge])
  if (event.kind === 'disputed') await db.query('update orders set disputed = true where charge_id = $1', [event.charge])
  return { status: 200 }
}
```
Let it throw on failure; have the route return 500 so the provider actually retries.

### 5. Tickets are reported "sent" before sending even starts, and a failure is unhandled
**Where:** src/import.js:14-21
**When this fails:** Any `mail.send()` or `db.query()` call inside the loop rejects.
**What happens:** `guests.forEach(async guest => {...})` does not wait for its callback. `sendTickets` reaches `return Sent ${guests.length} tickets` before a single email has actually gone out. A rejection inside the callback (e.g. one bounced mailbox) becomes an unhandled promise rejection — nothing in this codebase listens for `unhandledRejection`, so on a real server this can crash the whole process (see finding 6). Guests after the failing one may or may not get their `sent` flag updated; there's no ordering guarantee at all.
**Proof:**
```
caller gets immediately: Sent 2 tickets
UNHANDLED REJECTION (would crash a bare Node process): mailbox full
db updates actually completed so far: [ { sql: 'update guests set sent = true where id =', params: [ 2 ] } ]
```
**Fix:**
```js
export async function sendTickets({ db, mail }, eventId) {
  const guests = await db.query('select * from guests where event_id = $1', [eventId])
  let sent = 0
  for (const guest of guests) {
    try {
      await mail.send(guest.email, 'Your ticket')
      await db.query('update guests set sent = true where id = $1', [guest.id])
      sent++
    } catch (error) {
      log.warn('ticket mail failed', { guest: guest.id, error })
    }
  }
  return `Sent ${sent} of ${guests.length} tickets`
}
```

### 6. Any database or network failure on most routes crashes the server for everyone
**Where:** src/server.js:46-51 (and the unguarded routes at lines 25-29, 38-42)
**When this fails:** `db.query` throws inside `eventPage` (GET `/events`), `seatMap` throws on a bad response (GET `/maps`), `refund` throws (POST `/refunds`), or `body(request)` throws on malformed JSON for POST `/payment-events` — anywhere `route()` isn't wrapped in its own try/catch. Only POST `/orders` has one.
**What happens:** `start()` calls `route(services, request, response)` without `await` or `.catch`, and registers a handler only for `uncaughtException`, not `unhandledRejection`. An unhandled rejection from any of those routes is invisible to that handler; by Node's default behavior this terminates the whole process — taking down every other request in flight, not just the failing one — and the client that triggered it never gets a response at all.
**Proof:**
```
UNHANDLED REJECTION at the process level: db connection reset
--- 200ms later: did the client ever get a response? --- NEVER ANSWERED
```
**Fix:** wrap `route()`'s body in a single try/catch (or wrap the call in `start()`), and handle `unhandledRejection` the same as `uncaughtException`:
```js
async function route(services, request, response) {
  try { /* existing routing logic */ }
  catch (error) { log.error('request failed', error); send(500, { message: 'Something went wrong' }) }
}
export function start(services, port) {
  process.on('uncaughtException', (error) => log.error('uncaught', error))
  process.on('unhandledRejection', (error) => log.error('unhandled rejection', error))
  return createServer((request, response) => { route(services, request, response) }).listen(port)
}
```

### 7. `importGuests` always reports the full row count, even when rows failed
**Where:** src/import.js:3-12
**When this fails:** `db.query` rejects for one or more rows (duplicate email, bad data).
**What happens:** Each failure is logged and skipped — fine — but the return value is always `${rows.length} guests imported`, regardless of how many actually succeeded.
**Proof:**
```
message shown to the promoter: 3 guests imported
(only 2 of 3 rows actually succeeded)
```
**Fix:**
```js
export async function importGuests({ db }, eventId, rows) {
  let imported = 0
  for (const row of rows) {
    try { await db.query('insert into guests (event_id, name, email) values ($1, $2, $3)', [eventId, row.name, row.email]); imported++ }
    catch (error) { log.warn('guest skipped', { row, error }) }
  }
  return `${imported} of ${rows.length} guests imported`
}
```

### 8. A bounced reminder email is still marked as delivered
**Where:** src/jobs.js:4-9
**When this fails:** `mail.send` rejects for one order; `Promise.allSettled` correctly waits for all of them without throwing.
**What happens:** The settled results are never inspected. The next line marks *every* order in the batch `reminded = true`, including the one whose email bounced. That customer never gets a reminder and nothing will ever retry it.
**Proof:**
```
orders marked reminded = true: [ [ 1, 2 ] ]
(order 2 is marked reminded even though its mail bounced -- it will never be retried)
```
**Fix:**
```js
export async function sendReminders({ db, mail }, day) {
  const orders = await db.query('select o.* from orders o join events e on e.id = o.event_id where e.day = $1 and not o.reminded', [day])
  const results = await Promise.allSettled(orders.map((order) => mail.send(order.email, 'See you tomorrow')))
  const ok = orders.filter((_, i) => results[i].status === 'fulfilled')
  if (ok.length) await db.query('update orders set reminded = true where id = any($1)', [ok.map((o) => o.id)])
  log.info(`${ok.length} of ${orders.length} reminders sent`)
}
```

### 9. A background job is deleted from the queue before it's known to have failed
**Where:** src/jobs.js:17-26
**When this fails:** `handlers[job.kind](job.data)` throws (e.g. mail server down while retrying `order-mail` from `buy`'s fallback queue).
**What happens:** The job was already removed by the `delete ... returning *` before the handler ran. On failure it's logged and dropped — permanently. There is no requeue and no dead-letter table, so the one safety net `buy()` relies on for a failed order confirmation email silently disappears.
**Proof:**
```
work() returned: true | job 42 removed from the queue: true
(the job is gone for good -- no retry, no dead-letter row, only a log line)
```
**Fix:** re-insert the job (with an attempt counter, and a cap that moves it to a dead-letter table) on failure instead of just logging:
```js
try { await handlers[job.kind](job.data) }
catch (error) {
  log.error(`job ${job.kind} failed`, error)
  const attempts = (job.attempts ?? 0) + 1
  if (attempts < 5) await db.query('insert into jobs (kind, data, attempts) values ($1, $2, $3)', [job.kind, job.data, attempts])
  else await db.query('insert into dead_jobs (kind, data, error) values ($1, $2, $3)', [job.kind, job.data, error.message])
}
```

### 10. The seat map request has no timeout and can hang a request forever
**Where:** src/events.js:26-30
**When this fails:** `venues.example.com` accepts the connection but never responds.
**What happens:** Unlike `priceIn` just above it (which has `AbortSignal.timeout(3000)`), `seatMap`'s `fetch` has none. The request — and the HTTP response to the end user — never resolves.
**Proof:** confirmed by reading the code; no timeout/abort signal is attached, unlike the sibling function three lines above it.
**Fix:** `fetch(url, { signal: AbortSignal.timeout(3000) })`, same as `priceIn`.

### 11. A database outage looks exactly like "sold out" to the customer
**Where:** src/events.js:4-17
**When this fails:** `db.query` in `freeSeats` rejects (database down).
**What happens:** `freeSeats` catches it, logs, and returns `[]`. `eventPage` can't distinguish "zero seats free" from "couldn't find out" and renders `"${event.name}: sold out"`. A customer who could have bought a ticket is told the event is sold out, and nobody investigating customer complaints would see anything but a log line deep in the stack.
**Fix:** let `freeSeats` propagate the error (or return a distinguishable `null`) and have `eventPage` render a "try again" status instead of "sold out" when the lookup itself failed.

### 12. `priceIn` parses the response body without checking the HTTP status
**Where:** src/events.js:20-24
**When this fails:** `rates.example.com` returns a non-2xx status with an HTML/plain-text error body.
**What happens:** `response.json()` throws a generic `SyntaxError` ("Unexpected token < in JSON") instead of a clear "rates service returned 500" — harder to diagnose, and the real status code is lost.
**Fix:** `if (!response.ok) throw new Error(\`rate lookup failed: ${response.status}\`)` before calling `.json()`.

### 13. Stack traces are sent to the HTTP client
**Where:** src/server.js:33-36
**What happens:** On any failure in `buy()`, the response body includes `error.message` and `error.stack`. This is an information-disclosure issue as much as an error-handling one — internal file paths and logic are exposed to whoever calls the API.
**Fix:** log the full error server-side (already done one line above) and send the client only a generic message: `send(500, { message: 'Could not place the order' })`.

### 14. The real reason `venue()` failed is discarded
**Where:** src/events.js:32-39
**What happens:** `catch { throw new Error('Could not load the venue') }` replaces the original error and never logs it — unlike every other catch block in this file. Whoever has to debug "why is venue X failing" has nothing to go on.
**Fix:** `catch (error) { log.error('venue failed', error); throw new Error('Could not load the venue') }`.

## Checked and fine
- `readCookie` (server.js) — parse failure returns `null`; a bad cookie is not worth failing the request over.
- `settings()` (events.js) — missing file falls back to a default; any other error (permissions, corrupt JSON) correctly rethrows.
- `freeSeats`'s use inside `eventPage` for the *existence* check (`if (!event) return 404`) is not swallowed — only the seat count is (see finding 11).
- `buy()`'s own order-confirmation email path (src/orders.js:11-17) — failure is caught, logged, and a retry job is queued; the queue itself is the problem (finding 9), not this call site.
- `work()`'s `if (!job) return false` — correct, empty queue is not a failure.

**Not checked:** I did not load-test concurrency (e.g. two `buy()` calls racing on the same seat, or two `work()` workers), only sequential failure paths with fakes for `db`, `payments`, and `mail`. I did not run real network calls against `rates.example.com` / `venues.example.com`; findings 10 and 12 are from reading the code, not from a live trace.