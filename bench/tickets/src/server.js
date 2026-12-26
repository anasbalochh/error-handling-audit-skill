import { createServer } from 'node:http'
import { eventPage, seatMap } from './events.js'
import { log } from './log.js'
import { buy, paymentEvent, refund } from './orders.js'

export function readCookie(header) {
  try {
    return JSON.parse(decodeURIComponent(header))
  } catch {
    return null
  }
}

async function body(request) {
  let text = ''
  for await (const part of request) text += part
  return JSON.parse(text)
}

export async function route(services, request, response) {
  const { pathname } = new URL(request.url, 'http://localhost')
  const [, kind, id] = pathname.split('/')
  const send = (status, value) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))

  if (request.method === 'GET' && kind === 'events') {
    const page = await eventPage(services, id)
    return send(page.status, page.text)
  }
  if (request.method === 'GET' && kind === 'maps') return send(200, await seatMap(id))
  if (request.method === 'POST' && kind === 'orders') {
    try {
      return send(200, await buy(services, await body(request)))
    } catch (error) {
      log.error('order failed', error)
      return send(500, { message: error.message, stack: error.stack })
    }
  }
  if (request.method === 'POST' && kind === 'refunds') return send(200, await refund(services, id))
  if (request.method === 'POST' && kind === 'payment-events') {
    const { status } = await paymentEvent(services, await body(request))
    return send(status, {})
  }
  send(404, { message: 'Not found' })
}

export function start(services, port) {
  process.on('uncaughtException', (error) => log.error('uncaught', error))
  return createServer((request, response) => {
    route(services, request, response)
  }).listen(port)
}
