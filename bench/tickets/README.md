# Tickets

Sells tickets for concerts. Node.js without a framework.

- `src/orders.js` buys and refunds
- `src/events.js` shows events, seats and prices
- `src/import.js` takes a list of guests from a promoter
- `src/jobs.js` sends reminders and works through the queue
- `src/server.js` is the HTTP server

`db`, `payments` and `mail` are passed in. `db.query` rejects when the database is away, `payments.charge` and `payments.refund` reject when the provider refuses or can't be reached.
