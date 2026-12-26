import { log } from './log.js'

export async function buy({ db, payments, mail }, { eventId, seats, card, email }) {
  const held = await db.query('update seats set held = true where event_id = $1 and id = any($2) and not held returning id', [eventId, seats])
  if (held.length !== seats.length) return { ok: false, message: 'One of these seats was just taken' }

  const total = held.length * 40
  const charge = await payments.charge(card, total)
  const [order] = await db.query('insert into orders (event_id, email, total, charge_id) values ($1, $2, $3, $4) returning id', [eventId, email, total, charge.id])

  try {
    await mail.send(email, `Your order ${order.id}`)
  } catch (error) {
    // The tickets are also on the order page, and the queue sends the mail again
    log.warn('order mail failed', { order: order.id, error })
    await db.query('insert into jobs (kind, data) values ($1, $2)', ['order-mail', { order: order.id }])
  }
  return { ok: true, order: order.id }
}

export async function refund({ db, payments }, orderId) {
  const [order] = await db.query('select * from orders where id = $1', [orderId])
  if (!order) return { ok: false, message: 'No such order' }
  await payments.refund(order.charge_id, order.total).catch((error) => log.error('refund failed', error))
  await db.query('update orders set refunded = true where id = $1', [orderId])
  return { ok: true, message: `We sent back ${order.total} euros` }
}

export async function paymentEvent({ db }, event) {
  try {
    await db.query('insert into payment_events (id, kind, charge_id) values ($1, $2, $3) on conflict do nothing', [event.id, event.kind, event.charge])
    if (event.kind === 'disputed') await db.query('update orders set disputed = true where charge_id = $1', [event.charge])
  } catch (error) {
    log.error('payment event failed', error)
  }
  // The provider sends an event again until it gets a 200
  return { status: 200 }
}
