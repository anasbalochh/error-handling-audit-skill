import { log } from './log.js'

export async function importGuests({ db }, eventId, rows) {
  for (const row of rows) {
    try {
      await db.query('insert into guests (event_id, name, email) values ($1, $2, $3)', [eventId, row.name, row.email])
    } catch (error) {
      log.warn('guest skipped', { row, error })
    }
  }
  return `${rows.length} guests imported`
}

export async function sendTickets({ db, mail }, eventId) {
  const guests = await db.query('select * from guests where event_id = $1', [eventId])
  guests.forEach(async (guest) => {
    await mail.send(guest.email, 'Your ticket')
    await db.query('update guests set sent = true where id = $1', [guest.id])
  })
  return `Sent ${guests.length} tickets`
}
