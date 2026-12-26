import { readFile } from 'node:fs/promises'
import { log } from './log.js'

export async function freeSeats({ db }, eventId) {
  try {
    return await db.query('select id, row, number from seats where event_id = $1 and not held', [eventId])
  } catch (error) {
    log.error('seats failed', error)
    return []
  }
}

export async function eventPage(services, eventId) {
  const [event] = await services.db.query('select * from events where id = $1', [eventId])
  if (!event) return { status: 404, text: 'No such event' }
  const seats = await freeSeats(services, eventId)
  return { status: 200, text: seats.length ? `${event.name}: ${seats.length} seats left` : `${event.name}: sold out` }
}

export async function priceIn(currency, euros) {
  const response = await fetch(`https://rates.example.com/latest?to=${currency}`, { signal: AbortSignal.timeout(3000) })
  const { rate } = await response.json()
  return `${(euros * rate).toFixed(2)} ${currency}`
}

export async function seatMap(venueId) {
  const response = await fetch(`https://venues.example.com/${venueId}/map.svg`)
  if (!response.ok) throw new Error(`Seat map of ${venueId}: ${response.status}`)
  return response.text()
}

export async function venue({ db }, id) {
  try {
    const [row] = await db.query('select * from venues where id = $1', [id])
    return row
  } catch {
    throw new Error('Could not load the venue')
  }
}

export async function settings(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { theme: 'light' }
    throw error
  }
}
