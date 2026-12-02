import { assertEquals } from 'jsr:@std/assert'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer } from './pubsub.ts'

// Instead of every 30 seconds
const PING_INTERVAL = 100

type Client = { socket: WebSocket, messages: { type: string }[], closed: Promise<unknown>, isClosed: () => boolean }

Deno.test({
  name: 'pubsub: closing unresponsive and rejected sockets',
  async fn (t: Deno.TestContext) {
    const httpServer = createHttpServer()
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const url = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
    const pubsub = createServer(httpServer, { pingInterval: PING_INTERVAL, logPingRounds: false }) as {
      clients: Set<{ terminate: () => void }>
      close: () => void
    }

    const connect = async ({ answerPings = false } = {}): Promise<Client> => {
      const socket = new WebSocket(url)
      const messages: Client['messages'] = []
      let closedFlag = false
      const closed = new Promise((resolve) => {
        socket.onclose = (e) => {
          closedFlag = true
          resolve(e)
        }
      })
      socket.onmessage = (e) => {
        const msg = JSON.parse(e.data)
        messages.push(msg)
        if (answerPings && msg.type === 'ping') socket.send(JSON.stringify({ type: 'pong', data: msg.data }))
      }
      await new Promise((resolve, reject) => {
        socket.onopen = resolve
        socket.onerror = reject
      })
      return { socket, messages, closed, isClosed: () => closedFlag }
    }
    const within = async (promise: Promise<unknown>, ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([promise, new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Not closed in time')), ms)
        })])
      } finally {
        clearTimeout(timer)
      }
    }
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    try {
      await t.step('a client that never answers pings is disconnected', async () => {
        const client = await connect()
        await within(client.closed, 20 * PING_INTERVAL)
        assertEquals(client.messages.some((m) => m.type === 'ping'), true)
      })

      await t.step('a client that answers pings stays connected', async () => {
        const client = await connect({ answerPings: true })
        await wait(10 * PING_INTERVAL)
        assertEquals(client.isClosed(), false)
        client.socket.close()
        await client.closed
      })

      await t.step('a socket that sends a message of an unknown type is closed', async () => {
        const client = await connect({ answerPings: true })
        client.socket.send(JSON.stringify({ type: 'nonsense' }))
        await within(client.closed, 20 * PING_INTERVAL)
        assertEquals(client.messages.some((m) => m.type === 'error'), true, 'told why first')
      })
    } finally {
      pubsub.clients.forEach((client) => client.terminate())
      pubsub.close()
      await new Promise((resolve) => httpServer.close(resolve))
    }
  }
})
