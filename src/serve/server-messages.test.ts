import { Buffer } from 'node:buffer'
import { hkdfSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import decrypt from '@apeleghq/rfc8188/decrypt'
import { aes128gcm } from '@apeleghq/rfc8188/encodings'
import { assert, assertEquals } from 'jsr:@std/assert'
import nconf from 'npm:nconf'
import { NOTIFICATION_TYPE, SERVER_MESSAGE_CODE } from '@chelonia/lib/pubsub'
import {
  buildShelterAuthHeader,
  createTestIdentity,
  sbp,
  startTestServer,
  stopTestServer
} from './routes-test-helpers.ts'
import { PICOCREDITS_PER_BYTESECOND } from './constants.ts'
import { appendToIndexFactory } from './database.ts'
import { PUBSUB_INSTANCE } from './instance-keys.ts'
import type { WS } from './pubsub.ts'
import { checkCredits, sendServerMessage } from './server-messages.ts'

const { RUNNING_OUT_OF_CREDITS } = SERVER_MESSAGE_CODE
const DAY = 24 * 60 * 60e3

const waitFor = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const identity = () => {
  const id = createTestIdentity()
  sbp('okTurtles.data/get', PUBSUB_INSTANCE).channels.add(id.contractID)
  return { ...id, auth: () => buildShelterAuthHeader(id.contractID, id.SAK) }
}

type Client = { socket: WebSocket, messages: { type: string, data: unknown }[], closed: Promise<unknown> }

const connect = async (baseURL: string): Promise<Client> => {
  const socket = new WebSocket(baseURL.replace(/^http/, 'ws'))
  const messages: Client['messages'] = []
  socket.onmessage = (e) => messages.push(JSON.parse(e.data))
  const closed = new Promise((resolve) => { socket.onclose = resolve })
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  return { socket, messages, closed }
}

const request = async (client: Client, type: string, channelID: string, extra = {}) => {
  const count = client.messages.length
  client.socket.send(JSON.stringify({ type, channelID, ...extra }))
  await waitFor(() => client.messages.slice(count).some((m) => {
    const data = m.data as { type?: string, channelID?: string }
    return m.type === 'ok' && data.type === type && data.channelID === channelID
  }))
}

const received = (client: Client) => client.messages.filter((m) => m.type === NOTIFICATION_TYPE.SERVER_MESSAGE).map((m) => m.data)

const close = async (client: Client) => {
  client.socket.close()
  await client.closed
}

test('server messages', async (t) => {
  const baseURL = await startTestServer()

  try {
    await t.test('a message waits until the user proves who they are, then comes about 2 seconds later', async () => {
      const user = identity()
      await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
      assert(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`))

      const client = await connect(baseURL)
      await request(client, 'sub', user.contractID, { authorization: user.auth() })
      const subscribed = Date.now()
      await waitFor(() => received(client).length > 0)
      assert(Date.now() - subscribed >= 1900, 'sent about 2 seconds after subscribing')
      assertEquals(received(client), [{ code: RUNNING_OUT_OF_CREDITS }])
      assertEquals(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`), undefined)

      // Sent once: a second device that comes online later doesn't get it
      const other = await connect(baseURL)
      await request(other, 'sub', user.contractID, { authorization: user.auth() })
      await sleep(2500)
      assertEquals(received(other), [])
      await close(client)
      await close(other)
    })

    await t.test('a subscription without a valid authorization for that identity gets nothing', async () => {
      const user = identity()
      const someoneElse = identity()
      await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })

      const clients = await Promise.all([connect(baseURL), connect(baseURL), connect(baseURL)])
      await request(clients[0], 'sub', user.contractID)
      await request(clients[1], 'sub', user.contractID, { authorization: someoneElse.auth() })
      await request(clients[2], 'sub', user.contractID, { authorization: 'shelter nope' })
      await sleep(2500)
      for (const client of clients) assertEquals(received(client), [])
      assert(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`), 'still waiting')
      await Promise.all(clients.map(close))
    })

    await t.test('online, a message comes right away, and unsubscribing stops them', async () => {
      const user = identity()
      const client = await connect(baseURL)
      await request(client, 'sub', user.contractID, { authorization: user.auth() })
      await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
      await waitFor(() => received(client).length === 1)

      await request(client, 'unsub', user.contractID)
      await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
      await sleep(2500)
      assertEquals(received(client).length, 1)
      assert(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`), 'waits for next time')
      await close(client)
    })

    await t.test('a message that fails to go out over the websocket waits for next time', async () => {
      const user = identity()
      const client = await connect(baseURL)
      await request(client, 'sub', user.contractID, { authorization: user.auth() })
      const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE)
      const socket = [...pubsub.clients].find((s) => (s as WS).identityContractID === user.contractID) as WS
      // As when the connection drops while it's sent
      Object.assign(socket, {
        send: (_data: unknown, cb: (e?: Error) => void) => cb(new Error('Connection dropped'))
      })
      await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
      assert(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`), 'waits for next time')
      await close(client)

      const again = await connect(baseURL)
      await request(again, 'sub', user.contractID, { authorization: user.auth() })
      await waitFor(() => received(again).length === 1)
      assertEquals(await sbp('chelonia.db/get', `_private_serverMessages_${user.contractID}`), undefined)
      await close(again)
    })

    await t.test('up to 5 credit warnings over the 2 weeks before the credits run out', async () => {
      const user = identity()
      const client = await connect(baseURL)
      await request(client, 'sub', user.contractID, { authorization: user.auth() })
      await appendToIndexFactory('_private_billable_entities')(user.contractID)

      // 1 MiB over the free allowance
      const billable = 1048576
      await sbp('chelonia.db/set', `_private_ownerTotalSize_${user.contractID}`, String(nconf.get('server:billing:freeAllowanceBytes') + billable))
      const leftFor = (ms: number) => sbp('chelonia.db/set', `_private_ownerPicocreditBalance_${user.contractID}`,
        String(BigInt(billable) * PICOCREDITS_PER_BYTESECOND * BigInt(Math.round(ms / 1000))))
      const warnings = async () => {
        await checkCredits()
        await sleep(200)
        return received(client).length
      }

      await leftFor(15 * DAY)
      assertEquals(await warnings(), 0)
      await leftFor(13 * DAY)
      assertEquals(await warnings(), 1)
      assertEquals(await warnings(), 1, 'not again on the next check')
      await leftFor(11 * DAY)
      assertEquals(await warnings(), 2)
      // Skipped ahead: one message, not two
      await leftFor(3 * DAY)
      assertEquals(await warnings(), 3)
      assertEquals(JSON.parse(await sbp('chelonia.db/get', `_private_creditWarnings_${user.contractID}`)).due, 4)
      await leftFor(DAY)
      assertEquals(await warnings(), 4)
      await leftFor(60e3)
      assertEquals(await warnings(), 4, 'never more than 5')

      // Topped up a little, so it starts over, with less than 2 weeks left
      await leftFor(3 * DAY)
      assertEquals(await warnings(), 5)

      // Topped up, so it starts over the next time it runs low
      await leftFor(30 * DAY)
      assertEquals(await warnings(), 5)
      assertEquals(await sbp('chelonia.db/get', `_private_creditWarnings_${user.contractID}`), undefined)
      await leftFor(13 * DAY)
      assertEquals(await warnings(), 6)

      // Out already: not enforced yet, so no warning
      for (const balance of ['0', '-1000']) {
        await sbp('chelonia.db/set', `_private_ownerPicocreditBalance_${user.contractID}`, balance)
        assertEquals(await warnings(), 6, `balance ${balance}`)
      }
      // Topped up after running out, it starts over too
      await leftFor(13 * DAY)
      assertEquals(await warnings(), 7)
      assert(received(client).every((data) => (data as { code: number }).code === RUNNING_OUT_OF_CREDITS))
      await close(client)
    })

    await t.test('over web push too, even with a websocket open', async () => {
      // A push service, standing in for the browser vendor's
      const pushes: { encoding?: string, body: Buffer<ArrayBuffer> }[] = []
      const push = createServer(async (req, res) => {
        const chunks: Uint8Array[] = []
        for await (const chunk of req) chunks.push(chunk)
        pushes.push({ encoding: req.headers['content-encoding'], body: Buffer.concat(chunks) })
        res.writeHead(201).end()
      })
      await new Promise<void>((resolve) => push.listen(0, '127.0.0.1', resolve))
      try {
        // What a browser sends: its push endpoint, a P-256 public key and a secret
        const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
        const subscriptionInfo = {
          endpoint: `http://127.0.0.1:${(push.address() as AddressInfo).port}/push/${crypto.randomUUID()}`,
          keys: {
            p256dh: Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url'),
            auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
          }
        }
        // What the device reads: decrypted as in RFC 8291, like the browser does
        const read = async (body: Buffer<ArrayBuffer>) => {
          const decrypted = decrypt(aes128gcm, new Response(body).body!, async (keyID) => {
            const serverKey = Buffer.from(keyID as Uint8Array)
            const publicKey = await crypto.subtle.importKey('raw', serverKey, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
            const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, keys.privateKey, 256)
            const { p256dh, auth } = subscriptionInfo.keys
            const info = Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(p256dh, 'base64url'), serverKey])
            return hkdfSync('sha256', new Uint8Array(secret), Buffer.from(auth, 'base64url'), info, 32)
          })
          const chunks: Uint8Array[] = []
          for await (const chunk of decrypted) chunks.push(new Uint8Array(chunk))
          return JSON.parse(Buffer.concat(chunks).toString())
        }
        const storeSubscription = (client: Client) => client.socket.send(JSON.stringify({
          type: 'push_action',
          data: { action: 'store-subscription', payload: { settings: {}, subscriptionInfo } }
        }))
        const user = identity()
        const client = await connect(baseURL)
        await request(client, 'sub', user.contractID, { authorization: user.auth() })
        storeSubscription(client)
        const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE)
        const find = () => Object.values(pubsub.pushSubscriptions).find((s) => (s as { identityContractID?: string }).identityContractID === user.contractID) as { id: string } | undefined
        // Stored after one push that checks the endpoint works
        await waitFor(() => !!find())
        assertEquals(pushes.length, 1)
        const stored = find()!
        assertEquals(JSON.parse(await sbp('chelonia.db/get', `_private_webpush_${stored.id}`)).identityContractID, user.contractID)

        await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
        await waitFor(() => pushes.length === 2 && received(client).length === 1)
        assertEquals(pushes[1].encoding, 'aes128gcm')
        assertEquals(await read(pushes[1].body), {
          type: NOTIFICATION_TYPE.SERVER_MESSAGE,
          identityContractID: user.contractID,
          data: { code: RUNNING_OUT_OF_CREDITS }
        })

        // Another tab of the same browser, not logged in, leaves it as it is
        const tab = await connect(baseURL)
        storeSubscription(tab)
        await waitFor(() => pubsub.pushSubscriptions[stored.id].sockets.size === 2)
        const someoneElse = identity()
        await request(tab, 'sub', someoneElse.contractID)
        await request(tab, 'unsub', someoneElse.contractID)
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, user.contractID)
        assertEquals(JSON.parse(await sbp('chelonia.db/get', `_private_webpush_${stored.id}`)).identityContractID, user.contractID)
        await close(tab)

        // So does logging out in a tab while another is still logged in
        const second = await connect(baseURL)
        await request(second, 'sub', user.contractID, { authorization: user.auth() })
        storeSubscription(second)
        await waitFor(() => pubsub.pushSubscriptions[stored.id].sockets.size === 2)
        await request(second, 'unsub', user.contractID)
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, user.contractID)
        await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
        await waitFor(() => pushes.length === 3 && received(client).length === 2)
        await close(second)

        // Offline, it still goes over web push
        await close(client)
        await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
        await waitFor(() => pushes.length === 4)

        // After logging out, nothing more over web push either
        const again = await connect(baseURL)
        await request(again, 'sub', user.contractID, { authorization: user.auth() })
        storeSubscription(again)
        await waitFor(() => pubsub.pushSubscriptions[stored.id].sockets.size === 1)
        await request(again, 'unsub', user.contractID)
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, undefined)
        await sendServerMessage(user.contractID, { code: RUNNING_OUT_OF_CREDITS })
        await sleep(2500)
        assertEquals(pushes.length, 4)
        assertEquals(received(again), [], 'and the one waiting from before stays')
        await sbp('chelonia.db/delete', `_private_serverMessages_${user.contractID}`)

        // With two users logged in, it goes to the one still logged in
        await request(again, 'sub', user.contractID, { authorization: user.auth() })
        const other = await connect(baseURL)
        await request(other, 'sub', someoneElse.contractID, { authorization: someoneElse.auth() })
        storeSubscription(other)
        await waitFor(() => pubsub.pushSubscriptions[stored.id].identityContractID === someoneElse.contractID)
        await sendServerMessage(someoneElse.contractID, { text: 'Hello' })
        await waitFor(() => pushes.length === 5)
        assertEquals(await read(pushes[4].body), {
          type: NOTIFICATION_TYPE.SERVER_MESSAGE,
          identityContractID: someoneElse.contractID,
          data: { text: 'Hello' }
        })
        await request(other, 'unsub', someoneElse.contractID)
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, user.contractID)
        // A user it doesn't belong to logging out leaves it as it is
        await request(other, 'sub', someoneElse.contractID, { authorization: someoneElse.auth() })
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, someoneElse.contractID)
        await request(again, 'unsub', user.contractID)
        assertEquals(pubsub.pushSubscriptions[stored.id].identityContractID, someoneElse.contractID)
        await close(again)
        await close(other)
      } finally {
        await new Promise((resolve) => push.close(resolve))
      }
    })
  } finally {
    await stopTestServer()
  }
})
