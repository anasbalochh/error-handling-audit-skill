import { log } from './log.js'
import { retry } from './retry.js'

export async function sendReminders({ db, mail }, day) {
  const orders = await db.query('select o.* from orders o join events e on e.id = o.event_id where e.day = $1 and not o.reminded', [day])
  await Promise.allSettled(orders.map((order) => mail.send(order.email, 'See you tomorrow')))
  await db.query('update orders set reminded = true where id = any($1)', [orders.map((order) => order.id)])
  log.info(`${orders.length} reminders sent`)
}

export async function payOut({ db, payments }, promoter) {
  const transfer = await retry(() => payments.transfer(promoter.account, promoter.balance))
  await db.query('insert into payouts (promoter_id, amount, transfer_id) values ($1, $2, $3)', [promoter.id, promoter.balance, transfer?.id])
  await db.query('update promoters set balance = 0 where id = $1', [promoter.id])
}

export async function work({ db }, handlers) {
  const [job] = await db.query('delete from jobs where id = (select id from jobs order by id limit 1 for update skip locked) returning *')
  if (!job) return false
  try {
    await handlers[job.kind](job.data)
  } catch (error) {
    log.error(`job ${job.kind} failed`, error)
  }
  return true
}
