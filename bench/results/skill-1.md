# Error handling audit: tickets

When anything downstream fails — a card decline, a database blip, a mail outage — this codebase's instinct is to tell the customer, the promoter, or the payment provider that everything worked. Fix the three money-losing ones first: `refund()` lying about refunds, `payOut()` zeroing a promoter's balance with no transfer, and `buy()` locking seats forever when a charge fails.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Refund reported as sent even when the payment provider's refund call fails | src/orders.js:24 |
| 2 | Critical | Promoter payout balance zeroed even when the transfer never happened | src/jobs.js:11-14 |
| 3 | Critical | Seats held forever (never sold, never released) when the charge or order insert fails after seats are locked | src/orders.js:4-9 |
| 4 | High | Any GET route or a DB hiccup crashes the whole server for every in-flight request | src/server.js:46-50 |
| 5 | High | Disputed/charge webhook always answers 200, so the provider stops retrying even when saving failed | src/orders.js:29-38 |
| 6 | High | `sendTickets` claims all tickets were sent and marks none as sent, with unhandled rejections per guest | src/import.js:14-21 |
| 7 | Medium | Import count is the number of input rows, not the number that actually saved | src/import.js:3-12 |
| 8 | Medium | A worked-through job is deleted before the handler runs; a crash or failure loses it permanently | src/jobs.js:17-26 |
| 9 | Medium | All reminders marked "reminded" even if the actual mail sends failed | src/jobs.js:4-9 |
| 10 | Medium | `venue()` throws a generic message and never logs the real database error | src/events.js:32-39 |
| 11 | Medium | DB outage on the seat-availability query is shown to customers as "sold out" | src/events.js:4-11 |
| 12 | Low | 500 response leaks `error.message` and `error.stack` to the client | src/server.js:33-36 |
| 13 | Low | Currency conversion doesn't check the rates API response; a failed call becomes "NaN USD" | src/events.js:20-24 |
| 14 | Low | `seatMap`'s fetch has no timeout, unlike the otherwise-identical `priceIn` | src/events.js:26-30 |

### 1. Refund reported as sent even when it never happened
**Where:** src/orders.js:24
**When this fails:** `payments.refund(order.charge_id, order.total)` rejects — provider down, charge too old, card closed.
**What happens:** The `.catch()` only logs. Execution continues straight to `refunded = true` in the database and `{ ok: true, message: "We sent back 40 euros" }` to the customer. The customer is told their money is back; it isn't, and the order can never be refunded again because the flag is already set.
**Proof:**
```
user sees: {"ok":true,"message":"We sent back 40 euros"}
stored refunded flag: true
```
(ran against the real `refund()` with a refund call forced to fail)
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
Let the caller (server.js) turn the rejection into a 500 with a generic message, and log the real error there.

### 2. Promoter's balance zeroed with no transfer on record
**Where:** src/jobs.js:11-14, and the root cause in src/retry.js:3-12
**When this fails:** `payments.transfer(...)` fails all 3 attempts (provider outage).
**What happens:** `retry()` falls out of its loop without a `return` or `throw`, so it resolves to `undefined`. `payOut` uses `transfer?.id`, so the payout row is inserted with `transfer_id: null`, and the very next line sets `promoters.balance = 0` regardless. The promoter's balance is gone from the ledger, no money moved, and nothing above this ever sees an error — `work()` would log a job failure only if `payOut` itself throws, and it doesn't.
**Proof:**
```
{"level":"warn","message":"attempt 1 of 3 failed","details":"provider unreachable"}
{"level":"warn","message":"attempt 2 of 3 failed","details":"provider unreachable"}
{"level":"warn","message":"attempt 3 of 3 failed","details":"provider unreachable"}
payout rows stored: [[9,500,null]]
promoter balance after: 0
```
**Fix:**
```js
// retry.js
export async function retry(run, times = 3) {
  let lastError
  for (let attempt = 1; attempt <= times; attempt++) {
    try { return await run() }
    catch (error) { lastError = error; log.warn(`attempt ${attempt} of ${times} failed`, error); await new Promise((r) => setTimeout(r, 10 * attempt)) }
  }
  throw lastError
}
```
`payOut` then naturally throws and skips the balance update when the transfer never happened.

### 3. Seats held forever when the charge or order insert fails
**Where:** src/orders.js:4-9
**When this fails:** `payments.charge(card, total)` rejects (card declined is a routine, expected case — not even an outage), or the `insert into orders` fails after a successful charge.
**What happens:** The seats were already flipped to `held = true` by the first query. `buy()` then throws out of the function with nothing to release that hold. Nobody ever sets `held = false` again. Those seats are now permanently unsellable, and if the charge did succeed before the insert failed, the customer was charged with no order on record and no refund issued.
**Proof:**
```
buy() threw: card declined
seats marked held in the database: [201,202]
--> these two seats are now held=true forever: no order, no charge, and nothing ever releases them.
```
**Fix:** wrap the charge-through-order sequence so a failure releases the hold:
```js
try {
  const charge = await payments.charge(card, total)
  const [order] = await db.query('insert into orders ... returning id', [...])
  ...
} catch (error) {
  await db.query('update seats set held = false where event_id = $1 and id = any($2)', [eventId, held.map((s) => s.id)])
  throw error
}
```
If the charge succeeded but the order insert failed, also record that charge id somewhere (e.g. a reconciliation table) before releasing — otherwise the customer's money is simply gone from this system's view.

### 4. One failing GET request can take the whole server down
**Where:** src/server.js:46-50
**When this fails:** Any throw inside `eventPage`, `seatMap`, `refund`, or `paymentEvent` — e.g. the database being unreachable for `GET /events/:id`.
**What happens:** `start()` calls `route(services, request, response)` without `await` or `.catch()`. Only `POST /orders` has its own try/catch; every other route's rejection is unhandled. Node terminates the process by default on an unhandled rejection. `process.on('uncaughtException', ...)` does **not** catch promise rejections, so it gives false confidence — it only logs and limps on for *synchronous* crashes, leaving the process in an unknown state afterward too (per the skill's guidance: log and exit, let the supervisor restart).
**Proof:**
```
UNHANDLED REJECTION reaches the top of the process: database is away
--> Node terminates a process on an unhandled rejection by default: this one request going down would take every other in-flight request down with it.
```
**Fix:**
```js
export function start(services, port) {
  process.on('uncaughtException', (error) => { log.error('uncaught', error); process.exit(1) })
  process.on('unhandledRejection', (error) => { log.error('uncaught', error); process.exit(1) })
  return createServer((request, response) => {
    route(services, request, response).catch((error) => {
      log.error('route failed', error)
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Something went wrong' }))
    })
  }).listen(port)
}
```
Run under a process supervisor (pm2, systemd, a container restart policy) so exiting is safe.

### 5. Payment webhook always answers 200, even when nothing was saved
**Where:** src/orders.js:29-38
**What happens:** If the database insert/update fails, the catch logs and the function still returns `{ status: 200 }`. The comment says "the provider sends an event again until it gets a 200" — but it always gets a 200, so a disputed-charge event that failed to save is lost for good; `orders.disputed` silently stays false.
**Proof:**
```
{"level":"error","message":"payment event failed","details":"database is away"}
HTTP status sent back to the payment provider: 200
```
**Fix:**
```js
export async function paymentEvent({ db }, event) {
  await db.query('insert into payment_events ... on conflict do nothing', [...])
  if (event.kind === 'disputed') await db.query('update orders set disputed = true where charge_id = $1', [event.charge])
  return { status: 200 }
}
```
Let it throw; have the route return 500 so the provider retries, and keep the `on conflict do nothing` so retries stay safe.

### 6. "Sent 3 tickets" is said before any mail is even attempted
**Where:** src/import.js:14-21
**When this fails:** `mail.send` fails for any guest, or just takes longer than the synchronous part of the function.
**What happens:** `guests.forEach(async ...)` starts the work but `sendTickets` returns `Sent ${guests.length} tickets` immediately, before any `await` inside the callback resolves. Each per-guest failure becomes an unhandled rejection (one per guest) rather than something any caller can see.
**Proof:**
```
promoter sees: Sent 3 tickets
UNHANDLED REJECTION (would crash a real process): mail provider down
UNHANDLED REJECTION (would crash a real process): mail provider down
UNHANDLED REJECTION (would crash a real process): mail provider down
guests actually marked sent: []
```
**Fix:**
```js
export async function sendTickets({ db, mail }, eventId) {
  const guests = await db.query('select * from guests where event_id = $1', [eventId])
  const results = await Promise.allSettled(guests.map(async (guest) => {
    await mail.send(guest.email, 'Your ticket')
    await db.query('update guests set sent = true where id = $1', [guest.id])
  }))
  const sent = results.filter((r) => r.status === 'fulfilled').length
  return `Sent ${sent} of ${guests.length} tickets`
}
```

### 7. Import count reflects input size, not what actually saved
**Where:** src/import.js:3-12
**What happens:** Failed rows are logged and skipped, but the returned message is always `${rows.length} guests imported` — a count of the input, not of the rows that actually made it into the database. The promoter has no way to know some guests were dropped except by reading server logs they don't have access to.
**Proof:**
```
{"level":"warn","message":"guest skipped","details":{"row":{"name":"A", ...
{"level":"warn","message":"guest skipped","details":{"row":{"name":"B", ...
{"level":"warn","message":"guest skipped","details":{"row":{"name":"C", ...
promoter sees: 3 guests imported
```
(every single row failed in this run, and it still reports "3 guests imported")
**Fix:**
```js
export async function importGuests({ db }, eventId, rows) {
  let saved = 0
  for (const row of rows) {
    try { await db.query('insert into guests ...', [...]); saved++ }
    catch (error) { log.warn('guest skipped', { row, error }) }
  }
  return `${saved} of ${rows.length} guests imported`
}
```

### 8. A job is deleted before the work it describes is done
**Where:** src/jobs.js:17-26
**What happens:** `work()` deletes the job row first (`delete ... returning *`), then runs the handler. If the handler throws, the catch only logs — the job is already gone and is never retried. If the process crashes between the delete and the handler finishing, the job is lost with no record it ever existed. This directly undermines the comment in orders.js:14 ("the queue sends the mail again") — a failed `order-mail` job is retried exactly zero times.
**Fix:** mark jobs done only after the handler succeeds (e.g. `status = 'done'` on success, otherwise leave it and increment an attempt counter / dead-letter it after N failures), not delete-then-run.

### 9. Reminders marked sent whether or not they were
**Where:** src/jobs.js:4-9
**What happens:** `Promise.allSettled` is used but its results are never read, so a batch where some `mail.send` calls rejected still runs `update orders set reminded = true where id = any(...)` for every order in the batch. Those guests never get reminded and nothing retries them — there's no log of which ones failed either.
**Fix:**
```js
const results = await Promise.allSettled(orders.map((order) => mail.send(order.email, 'See you tomorrow')))
const okIds = orders.filter((_, i) => results[i].status === 'fulfilled').map((o) => o.id)
if (okIds.length) await db.query('update orders set reminded = true where id = any($1)', [okIds])
log.info(`${okIds.length} of ${orders.length} reminders sent`)
```

### 10. The real database error behind "Could not load the venue" is thrown away
**Where:** src/events.js:32-39
**What happens:** The `catch {}` discards the original error entirely — no `log.error`, and the thrown `Error('Could not load the venue')` has no `cause`. If the venues table/connection is actually broken, there is no record anywhere of what went wrong, only a generic message bubbling up.
**Fix:**
```js
export async function venue({ db }, id) {
  try {
    const [row] = await db.query('select * from venues where id = $1', [id])
    return row
  } catch (error) {
    log.error('venue failed', error)
    throw new Error('Could not load the venue', { cause: error })
  }
}
```

### 11. A database outage looks exactly like "sold out"
**Where:** src/events.js:4-11
**What happens:** `freeSeats` catches any query failure and returns `[]`. `eventPage` can't tell "no seats free" from "couldn't check," so during a DB blip every event page says "sold out" instead of showing an error. This can cost sales and nobody is alerted beyond a log line.
**Fix:** let `eventPage` distinguish the two cases — e.g. have `freeSeats` rethrow, and have `eventPage` catch it to return a 503/"try again" page instead of a false "sold out."

### 12. Stack traces and raw error messages go straight to the client
**Where:** src/server.js:33-36
**What happens:** `send(500, { message: error.message, stack: error.stack })` — any internal error (SQL text, file paths, library internals) is exposed to whoever is hitting the API.
**Fix:** `send(500, { message: 'Something went wrong' })` and log `error` server-side with a correlation id.

### 13. A failed currency API call silently becomes "NaN USD"
**Where:** src/events.js:20-24
**What happens:** `fetch` doesn't throw on 4xx/5xx. If the rates API returns an error body, `.json()` either throws (uncaught here) or returns a shape without `rate`, and `(euros * rate).toFixed(2)` becomes `"NaN USD"` shown to the user.
**Fix:** check `response.ok` and throw if not, same pattern already used in `seatMap`.

### 14. `seatMap`'s fetch has no timeout
**Where:** src/events.js:26-30
**What happens:** `priceIn` uses `AbortSignal.timeout(3000)`; `seatMap` doesn't. A slow/hanging `venues.example.com` leaves the request open indefinitely, with no supervising timeout to free it — and since this route isn't inside server.js's one try/catch either, a thrown error here becomes the same unhandled-rejection crash as finding #4.
**Fix:** add the same `{ signal: AbortSignal.timeout(3000) }` used in `priceIn`.

## Checked and fine
- `buy()`'s mail-send failure (src/orders.js:11-17): caught, logged, and queued as a real retry job — correct behavior as long as #8 is fixed so that queue actually retries.
- `settings()` (src/events.js:41-48): ENOENT correctly defaults, other errors correctly rethrow.
- `readCookie` / `body()` parsing in server.js: cookie parsing is safely guarded; `body()`'s JSON.parse for `POST /orders` is inside the route's try/catch, so malformed JSON there is handled (if verbosely, per #12). **Not fully checked:** `body()` for `POST /payment-events` (server.js:39-41) is outside any try/catch — a malformed webhook payload would hit the same unhandled-rejection crash as finding #4; not separately proven, but it's the same root cause and the same fix.
- `importGuests`'s per-row catch (src/import.js:5-9): correctly isolates one bad row from the rest of the batch — only the summary message is wrong (#7).
- Did not check: any database schema, migrations, or the `payments`/`mail`/`db` implementations themselves — the brief says only JS/TS/Python, and those interfaces are passed in from outside this repo.