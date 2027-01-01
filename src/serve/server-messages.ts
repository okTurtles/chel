// Messages from the server itself to a user, as opposed to the ones it relays
// between users. The server has no key to encrypt them with, so they are plain
// JSON, and they say nothing about the user beyond the message itself and, over
// web push, whose it is.
// See https://github.com/okTurtles/chel/issues/139#issuecomment-7170212795

import { setTimeout } from 'node:timers'
import { NOTIFICATION_TYPE, SERVER_MESSAGE_CODE } from '@chelonia/lib/pubsub'
import type { ServerMessage } from '@chelonia/lib/pubsub'
import { verifyShelterAuthorizationHeader } from '@chelonia/lib/utils'
import sbp from 'npm:@sbp/sbp'
// @deno-types="npm:@types/ws"
import WebSocket from 'npm:ws'
import { nonNegativeIntConfig } from './config-utils.ts'
import { PICOCREDITS_PER_BYTESECOND } from './constants.ts'
import { PUBSUB_INSTANCE } from './instance-keys.ts'
import { postEvent } from './push.ts'
import type { WS, WSS } from './pubsub.ts'

// Warnings start when the credits will run out within this time, at the rate
// they are charged now, and are spread over it
const WARNING_PERIOD = 14 * 24 * 60 * 60e3
const WARNINGS = 5

// Messages that haven't reached any of the user's websockets yet
const pendingKey = (identityContractID: string) => `_private_serverMessages_${identityContractID}`
// How many credit warnings were sent, and the balance at the last one, since
// the user last had more than WARNING_PERIOD left
const warningsKey = (identityContractID: string) => `_private_creditWarnings_${identityContractID}`

// A code for the built-in ones, which apps show in the user's language, or the
// text the admin wrote on the dashboard, in the admin's language
const serialize = (data: ServerMessage, identityContractID?: string) =>
  JSON.stringify({ type: NOTIFICATION_TYPE.SERVER_MESSAGE, identityContractID, data })

// Resolves once it's written out. A socket that has closed, or closes before
// that, gives an error instead.
const send = (socket: WS, data: ServerMessage): Promise<void> => {
  return new Promise((resolve, reject) => {
    socket.send(serialize(data), (e) => e ? reject(e) : resolve())
  })
}

// Sends the waiting messages to the user's open websockets, and forgets them
// once one of them has taken them all. Otherwise they wait for next time.
const deliver = (identityContractID: string): Promise<void> => {
  const key = pendingKey(identityContractID)
  return sbp('okTurtles.eventQueue/queueEvent', key, async () => {
    const pubsub: WSS | undefined = sbp('okTurtles.data/get', PUBSUB_INSTANCE)
    if (!pubsub) return
    const isOpen = (socket: WS) => socket.readyState === WebSocket.OPEN
    const sockets = [...pubsub.clients].filter((client) => {
      return (client as WS).identityContractID === identityContractID && isOpen(client as WS)
    }) as WS[]
    if (!sockets.length) return
    const pending = await sbp('chelonia.db/get', key)
    if (!pending) return
    const messages = JSON.parse(pending) as ServerMessage[]
    const results = await Promise.allSettled(sockets.map((socket) => {
      return Promise.all(messages.map((data) => send(socket, data)))
    }))
    if (results.some((result) => result.status === 'fulfilled')) {
      await sbp('chelonia.db/delete', key)
    }
  })
}

// Sent over web push too, even to devices that have a websocket open, so the
// user is more likely to see it. Over pubsub it waits for the user to come
// online if needed.
export const sendServerMessage = async (identityContractID: string, data: ServerMessage): Promise<void> => {
  const pubsub: WSS | undefined = sbp('okTurtles.data/get', PUBSUB_INSTANCE)
  // Gone once the server has stopped. The message still waits for pubsub.
  for (const subscription of Object.values(pubsub?.pushSubscriptions ?? {})) {
    if (subscription.identityContractID !== identityContractID) continue
    // The push service can hold it for a while, and someone else may have logged
    // in on that device by then, so it says who it's for
    postEvent(subscription, serialize(data, identityContractID)).catch((e) => {
      console.error(e, 'Error sending a server message over web push', subscription.id)
    })
  }
  const key = pendingKey(identityContractID)
  await sbp('okTurtles.eventQueue/queueEvent', key, async () => {
    const pending: ServerMessage[] = JSON.parse(await sbp('chelonia.db/get', key) ?? '[]')
    // A user who hasn't come online yet needs to see each one only once
    const same = JSON.stringify(data)
    if (pending.some((m) => JSON.stringify(m) === same)) return
    pending.push(data)
    await sbp('chelonia.db/set', key, JSON.stringify(pending))
  })
  await deliver(identityContractID)
}

// A client says which identity is its own by subscribing to it with a shelter
// authorization for it. Anyone can subscribe to any contract, so without one
// anyone could get another user's messages, and use them up.
export const identify = (socket: WS, channelID: string, authorization: unknown): void => {
  try {
    if (typeof authorization !== 'string' || verifyShelterAuthorizationHeader(authorization) !== channelID) {
      throw new Error('Not an authorization for this contract')
    }
  } catch (e) {
    console.warn(e, `[${socket.ip}] Ignoring the authorization sent with a subscription to ${channelID}`)
    return
  }
  socket.identityContractID = channelID
  // Gives the client a moment to set up after connecting. Unref'd, so it
  // doesn't keep chel running after it has been stopped.
  setTimeout(() => {
    deliver(channelID).catch((e) => {
      console.error(e, 'Error sending server messages', channelID)
    })
  }, 2e3).unref()
}

// Warns the users whose credits run out within WARNING_PERIOD, up to WARNINGS
// times. Running out isn't enforced yet (see #160), so a balance that is
// already at or below zero gets no warnings.
export const checkCredits = async (): Promise<void> => {
  const entities: string | undefined = await sbp('chelonia.db/get', '_private_billable_entities')
  if (!entities) return
  const allowance = nonNegativeIntConfig('server:billing:freeAllowanceBytes')
  const ids = entities.split('\x00')
  await Promise.all(ids.map(async (id) => {
    const [balance, size, warnings] = await Promise.all([
      `_private_ownerPicocreditBalance_${id}`,
      `_private_ownerTotalSize_${id}`,
      warningsKey(id)
    ].map((key) => sbp('chelonia.db/get', key)))
    // Out of credits, or with more than WARNING_PERIOD left, so they start
    // over the next time the credits run low
    const startOver = async () => {
      if (warnings) await sbp('chelonia.db/delete', warningsKey(id))
    }
    if (!balance || BigInt(balance) <= BigInt(0)) return startOver()
    const perSecond = BigInt(Math.max(0, (parseInt(size, 10) || 0) - allowance)) * PICOCREDITS_PER_BYTESECOND
    const timeLeft = perSecond > BigInt(0) ? Number(BigInt(balance) * BigInt(1000) / perSecond) : Infinity
    if (timeLeft > WARNING_PERIOD) return startOver()
    // The first with WARNING_PERIOD left, then one each time another fifth
    // of it has passed
    const due = Math.min(WARNINGS, Math.floor(WARNINGS * (1 - timeLeft / WARNING_PERIOD)) + 1)
    // Charges only lower the balance, so a higher one than at the last
    // warning means a top-up, and they start over too
    const sent: { due: number, balance: string } | undefined = warnings ? JSON.parse(warnings) : undefined
    const previous = sent && BigInt(balance) <= BigInt(sent.balance) ? sent.due : 0
    if (due <= previous) return
    // Counted once it's sent, so a failed one is tried again next time
    await sendServerMessage(id, { code: SERVER_MESSAGE_CODE.RUNNING_OUT_OF_CREDITS })
    await sbp('chelonia.db/set', warningsKey(id), JSON.stringify({ due, balance }))
  }).map((p, i) => p.catch((e) => {
    console.error(e, 'Error checking credits', ids[i])
  })))
}

// For when the identity contract is deleted
export const deleteServerMessages = (identityContractID: string): Promise<void> => {
  return Promise.all([
    sbp('chelonia.db/delete', pendingKey(identityContractID)),
    sbp('chelonia.db/delete', warningsKey(identityContractID))
  ]).then(() => undefined)
}
