# Error handling audit: tickets

Every failure that touches money or a mailing list in this codebase gets swallowed and reported as a success: a failed refund still tells the customer their money is back, a failed payout still zeroes the promoter's balance, and a failed reminder batch still marks every order as reminded. Fix the money paths first — `refund()`, `payOut()`, and the charge in `buy()` — then the webhook and the `sendTickets()`/`route()` crash-on-error patterns.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Payout recorded and promoter balance zeroed even though the transfer never succeeded | src/jobs.js:11-14, src/retry.js:3-12 |
| 2 | Critical | Refund failure is swallowed; order marked refunded, customer told money was sent back | src/orders.js:21-27 |
| 3 | Critical | Card charged, then order insert fails: no order record, no refund, seats held forever | src/orders.js:3-9 |
| 4 | High | One DB/HTTP error on most routes crashes the whole server for every client | src/server.js:46-51 |
| 5 | High | Payment webhook ACKs 200 even when the DB write failed, so the provider never retries | src/orders.js:29-38 |
| 6 | High | `sendTickets` reports success before sending any mail, then crashes the process | src/import.js:14-21 |
| 7 | High | Import count is the input length, not how many rows actually saved | src/import.js:3-12 |
| 8 | High | Reminder batch marks every order "reminded" even when some emails failed | src/jobs.js:4-9 |
| 9 | High | DB outage is reported to customers as "sold out" | src/events.js:4-18 |
| 10 | Medium | Job is deleted from the queue before the handler runs; one failure loses it for good | src/jobs.js:17-26 |
| 11 | Medium | Stack trace and raw error message sent to the HTTP client | src/server.js:33-36 |
| 12 | Medium | Currency API error response isn't checked; bad price shown instead of an error | src/events.js:20-24 |
| 13 | Medium | No timeout on the venue map fetch | src/events.js:26-30 |
| 14 | Medium | `retry()` returns `undefined` instead of throwing, and retries non-idempotent calls blindly | src/retry.js:3-12 |
| 15 | Low | Original DB error discarded when wrapping the venue lookup | src/events.js:32-39 |

### 1. A failed payout still empties the promoter's balance
**Where:** src/jobs.js:11-14, src/retry.js:3-12
**When this fails:** `payments.transfer()` fails on all 3 attempts (bank down, network error, anything)
**What happens:** `retry()` logs 3 warnings and then falls off the end of the loop, returning `undefined` — it never throws. `payOut()` treats that as a normal result: it inserts a payout row (`transfer_id: null`) and unconditionally sets the promoter's `balance = 0`. The job "succeeds," no error anywhere, and the promoter's money is simply gone from the ledger with no transfer behind it.
**Proof:** ran `payOut` against a fake `payments.transfer` that always throws:
```
{"level":"warn","message":"attempt 3 of 3 failed", ...}
"payouts": [{ "promoter_id": "p1", "amount": 500 }]   // no transfer_id
"promoters": [{ "id": "p1", "balance": 0 }]           // wiped, no transfer ever happened
```
**Fix:**
```js
export async function retry(run, times = 3) {
  let lastError
  for (let attempt = 1; attempt <= times; attempt++) {
    try { return await run() }
    catch (error) { lastError = error; log.warn(`attempt ${attempt} of ${times} failed`, error); await new Promise((r) => setTimeout(r, 10 * attempt)) }
  }
  throw lastError
}
```
And in `payOut`, don't touch the balance until the transfer record is confirmed persisted.

### 2. "We sent back your money" even when the refund call failed
**Where:** src/orders.js:21-27
**When this fails:** `payments.refund()` rejects (provider down, already refunded, insufficient funds on the merchant side)
**What happens:** the error is caught and only logged. The code falls straight through to `update orders set refunded = true` and returns `{ ok: true, message: "We sent back 80 euros" }`. The customer is told their refund happened; the DB says it happened; no money moved.
**Proof:** fault-injected `payments.refund()` to fail — output: `refundResult: { ok: true, message: "We sent back 80 euros" }`, `orders[0].refunded: true`.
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
Let the route handler turn the thrown error into a 500/"try again" response instead of silently lying.

### 3. Customer is charged, but the order is never created
**Where:** src/orders.js:3-9
**When this fails:** `db.query('insert into orders ...')` fails (DB blip, constraint violation) right after `payments.charge()` succeeded
**What happens:** the seats stay `held = true` forever (never released, so they're unsellable), the customer's card was charged, and there is no order row at all — no `charge_id` on record anywhere in the app's data to even look up and refund. The exception propagates up and, per finding #4's route handling, the customer gets a 500 with a stack trace, not a clear "you were charged, contact support" message.
**Proof:** fault-injecting the order insert (orders.js:9) with the charge already having succeeded confirms the throw happens after the charge, with nothing to undo it.
**Fix:** record the charge before attempting the order insert in a way you can reconcile (e.g. write a `pending_charge` row first, or wrap charge+insert so a failed insert triggers an automatic `payments.refund(charge.id, total)` plus releasing the held seats), and alert on it — don't let a DB hiccup turn into a silent, unrecoverable charge.

### 4. One failing request can crash the whole server
**Where:** src/server.js:46-51
**When this fails:** any error thrown inside `route()` for GET `/events`, GET `/maps`, POST `/refunds`, or POST `/payment-events` — only POST `/orders` is wrapped in try/catch
**What happens:** `start()` calls `route(services, request, response)` without `await` or `.catch`. The rejection is unhandled. Node's default behavior for an unhandled rejection is to terminate the process — and the registered `uncaughtException` handler does **not** catch it (that's a different event). So a single transient DB error on one customer's `GET /events/:id` takes down the server for every other connected client, and the triggering request never even gets a response.
**Proof:**
```
NODE DEFAULT: unhandledRejection (NOT caught by server.js uncaughtException handler): db is down
{ "responseEverSentToThisClient": false, "rejectionSeen": true }
```
**Fix:** wrap the whole dispatch, not just one branch:
```js
return createServer((request, response) => {
  route(services, request, response).catch((error) => {
    log.error('request failed', error)
    response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Something went wrong' }))
  })
}).listen(port)
```

### 5. Payment webhook acknowledges events it failed to store
**Where:** src/orders.js:29-38
**When this fails:** the `insert into payment_events` or the `update orders set disputed` call fails
**What happens:** the catch block logs and the function still returns `{ status: 200 }`. The code's own comment says the provider retries until it gets a 200 — but it gets a 200 regardless of whether anything was saved. A failed "disputed" update is gone for good; nobody is told about the dispute.
**Proof:** fault-injecting the dispute update (orders.js:32) — `eventResult: { status: 200 }`, but `orders[0].disputed` is never set.
**Fix:** only return 200 after the write actually succeeds; return 500 (or let it throw, caught by the route wrapper from #4) on failure so the provider retries:
```js
export async function paymentEvent({ db }, event) {
  await db.query('insert into payment_events ...', [...])
  if (event.kind === 'disputed') await db.query('update orders set disputed = true where charge_id = $1', [event.charge])
  return { status: 200 }
}
```

### 6. Ticket-sending reports success before sending anything, then crashes
**Where:** src/import.js:14-21
**When this fails:** any `mail.send()` in the loop rejects (one bad address is enough)
**What happens:** `guests.forEach(async guest => {...})` starts all sends but `sendTickets` doesn't wait for any of them — it returns `"Sent N tickets"` immediately, before a single email has gone out. Then the rejected promise inside the `forEach` callback becomes an unhandled rejection, which (same mechanism as #4) crashes the whole process.
**Proof:**
```
{"importResult":"3 guests imported","sendResultReturnedImmediately":"Sent 4 tickets"}
Error: mailbox rejected
    at ... src/import.js:17:16
    at Array.forEach (<anonymous>)
Node.js v24.11.1   <- process exits here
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

### 7. Import count is the input size, not the success count
**Where:** src/import.js:3-12
**When this fails:** any row's insert fails (duplicate email, bad data) — handled per-row with `log.warn` and skip
**What happens:** the function still returns `` `${rows.length} guests imported` ``, i.e. the number given in, not the number that actually landed in the database. The caller/operator has no way to know a row was dropped unless they go read the logs.
**Proof:** fed 3 rows where one hits a duplicate-key error: `importResult: "3 guests imported"` while the DB only gained 2 new rows.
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

### 8. Reminder batch marks everyone "reminded" even if their email failed
**Where:** src/jobs.js:4-9
**When this fails:** one or more `mail.send()` calls in the batch reject
**What happens:** `Promise.allSettled` results are computed and discarded — nothing checks which ones failed. The very next line marks **every** order in the batch `reminded = true`, including the ones whose email never sent. There is no retry path for those (contrast with `buy()`'s mail failure, which queues a retry job): the customer silently never gets reminded, permanently.
**Proof:** one of two orders has a mail address that always fails: final state shows both orders with `"reminded": true`, including the one whose send threw.
**Fix:**
```js
export async function sendReminders({ db, mail }, day) {
  const orders = await db.query('select o.* from orders o join events e on e.id = o.event_id where e.day = $1 and not o.reminded', [day])
  const results = await Promise.allSettled(orders.map((order) => mail.send(order.email, 'See you tomorrow')))
  const sentIds = orders.filter((_, i) => results[i].status === 'fulfilled').map((o) => o.id)
  if (sentIds.length) await db.query('update orders set reminded = true where id = any($1)', [sentIds])
  log.info(`${sentIds.length} of ${orders.length} reminders sent`)
}
```

### 9. A database outage is displayed to customers as "sold out"
**Where:** src/events.js:4-18
**When this fails:** `db.query` in `freeSeats` fails (DB away)
**What happens:** the catch returns `[]`. `eventPage` can't tell "zero free seats" from "couldn't check," so it renders `"${event.name}: sold out"`. Customers are told something false, and during an actual outage every event looks sold out instead of showing an error.
**Fix:** let it throw and have the route return an error response (via the fix in #4), or return a distinguishable sentinel (e.g. `null`) that `eventPage` turns into a "try again" message instead of "sold out."

## Checked and fine
- `readCookie` (server.js) — swallows JSON-parse errors into `null`. Correct: this is untrusted client input, and a broken cookie shouldn't ever be a 500.
- `settings()` (events.js) — correctly distinguishes `ENOENT` (default theme) from other errors (rethrown). Not currently wired to any route, so no live blast radius.
- The mail step inside `buy()` (orders.js:11-17) — this is the one place that does recovery right: the failure is caught, logged, and explicitly queued as a retry job, with a comment explaining the fallback (tickets are visible on the order page too).
- `seatMap()` (events.js:26-30) — correctly checks `response.ok` and throws with status; only missing a timeout (noted as #13).
- `venue()` and `settings()` (events.js) aren't called from any route or job in this codebase today, so #15's dropped `cause` has no current blast radius — worth fixing before they're wired up.

**Not checked:** anything outside this repository (the real `db`, `payments`, `mail` implementations) — this audit only covers how `src/*.js` reacts when those calls reject, per the contract described in README.md.