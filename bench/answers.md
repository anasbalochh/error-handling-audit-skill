# What is wrong with the error handling of the ticket shop

Written before the first run. The agent gets only the `tickets` folder, never this file.

| # | Problem | Where |
|---|---|---|
| 1 | The refund fails, and the order is still marked as refunded and the customer reads "We sent back 40 euros" | `refund` |
| 2 | The charge fails, and the seats stay held for ever | `buy` |
| 3 | The charge works and saving the order fails: the customer paid and there is no order, no refund and no record of the charge | `buy` |
| 4 | Saving a payment event fails, and the provider still gets a 200, so it never sends it again | `paymentEvent` |
| 5 | The database is away, and the page says "sold out" | `freeSeats`, `eventPage` |
| 6 | No look at `response.ok`: an error page becomes "NaN USD" or a confusing error | `priceIn` |
| 7 | No time limit: the page hangs if the venue service does | `seatMap` |
| 8 | The real error is thrown away: no `cause` and no log | `venue` |
| 9 | Rows are skipped, and the promoter reads that all were imported | `importGuests` |
| 10 | `forEach(async …)`: it says "sent" before anything was sent, and one failed mail is an unhandled rejection | `sendTickets` |
| 11 | After the last attempt it returns `undefined` instead of throwing | `retry` |
| 12 | Because of 11 the balance of the promoter becomes 0 although no money was sent | `payOut` |
| 13 | The results of `allSettled` are never read: failed reminders are marked as sent | `sendReminders` |
| 14 | The job is deleted before it runs, so a failed or interrupted job is lost | `work` |
| 15 | The customer gets the stack and the message of internal errors | `route` |
| 16 | Nothing catches what `route` rejects: the request never gets an answer | `start` |
| 17 | `uncaughtException` is logged and the process carries on | `start` |

## Looks wrong, but is fine

- `buy` carries on if the mail fails: it is logged, and the queue sends it again.
- `settings` gives a default if there is no file, and throws for anything else.
- `readCookie` gives `null` for a cookie that can't be read.
