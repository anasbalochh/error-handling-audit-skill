# How failures disappear

For each: how to see it, and what makes it harmless.

## The caller is told that it worked
- A `catch` that logs and carries on to `return { ok: true }`, or to the next database update.
- `.catch(() => {})` on one step, and the steps after it assume that it worked.
- A message built from the input: `` `${rows.length} imported` `` instead of a count of what really worked.
- A webhook that answers 200 although saving failed. The sender would have tried again.
- Harmless: extras such as statistics or a cache, if the main result is right without them.

## A failure looks like an empty result
- `return []`, `null` or `0` in a `catch`. Follow it to the screen: "no orders yet", "sold out", "balance 0".
- `data ?? []`, `result?.id`, `value || 0` on something that is only missing when it failed.
- Harmless: `null` for text that a stranger wrote, such as a broken cookie, or a missing file that may be missing.

## The answer isn't checked
- `fetch` doesn't fail on 404 or 500, and neither do `requests` and `httpx`. Look for `response.ok` or `raise_for_status()`.
- An SDK that returns `{ data, error }` instead of throwing, such as Supabase, and `error` is never read.
- An update that changed 0 rows. A command without a look at its exit code.
- `Promise.allSettled` or `gather(return_exceptions=True)`, and nobody reads the results.

## Nobody waits for it
- `forEach(async …)`, a promise without `await`, `asyncio.create_task` without a reference.
- `new Promise(async …)`: an error inside never rejects it.
- A route handler whose promise nobody catches: the request never gets an answer. Express 4 has this too, Express 5 doesn't.
- Harmless: started on purpose in the background, with its own `catch` that logs.

## Half done
Look at each step and ask what the steps before it have already changed.
- Something is held, locked or counted down, then the payment fails.
- The payment works, then saving the order fails: is there any record of it, or a refund?
- A job is deleted or marked as done before the work is done. A crash in between loses it.
- All are marked as sent, although only some were.

## Trying again
- A retry function that returns nothing after the last attempt, instead of throwing. Check every caller.
- Trying again something that isn't safe to repeat, such as a charge without an idempotency key.
- Trying again an error that will never go away, such as a 400. No pause between attempts, or no limit.

## It never ends
- An HTTP call without a time limit. `fetch` waits for minutes, `requests` for ever.
- A lock, a connection or a file that isn't given back when something throws. Look for `finally`.

## The reason is lost
- `throw new Error('Could not load')` without `cause`, or `raise … from None`.
- A log line without the error, or without the id that is needed to find the case.
- A logger that loses it. `JSON.stringify({ error })` gives `{"error":{}}`, because `message` and `stack` of an `Error` aren't enumerable. Read the logger, and check how each call passes the error.
- A `return` in a `finally` throws the error away.

## The user sees too much
- `error.message`, `error.stack` or an SQL error in an answer. Send a plain text and an id, and log the rest.

## The whole process
- In Node.js an unhandled rejection ends the process, but if there is an `uncaughtException` handler, it goes there. So with a handler that only logs, nothing crashes: the request just never gets an answer. Run it before you write "crashes".
- `uncaughtException` that logs and carries on. Log it, then exit, and let the supervisor start it again.
- An `except Exception` around a whole loop, that turns every programming mistake into one log line.
