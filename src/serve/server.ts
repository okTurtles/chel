// deno-lint-ignore-file no-this-alias
/* eslint-disable @typescript-eslint/no-this-alias */
import { SPMessage } from '@chelonia/lib/SPMessage'
import '@chelonia/lib/chelonia'
import { multicodes, parseCID } from '@chelonia/lib/functions'
import '@chelonia/lib/persistent-actions'
import { SERVER } from '@chelonia/lib/presets'
import sbp from 'npm:@sbp/sbp'
import chalk from 'npm:chalk'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createAdaptorServer } from '@hono/node-server'
import type { Server } from 'node:http'
import type { ImportMeta } from '../types/build.d.ts'
import createWorker from './createWorker.ts'
import { join } from 'node:path'
import process from 'node:process'
import { getClientIP, registerRoutes } from './routes.ts'
import { CREDITS_WORKER_TASK_TIME_INTERVAL, OWNER_SIZE_TOTAL_WORKER_TASK_TIME_INTERVAL } from './constants.ts'
import { booleanConfig, nonNegativeIntConfig } from './config-utils.ts'
import { KEYOP_SEGMENT_LENGTH, appendToIndexFactory, closeDB, initDB, lookupUltimateOwner, removeFromIndexFactory, updateSize } from './database.ts'
import { BackendErrorBadData, BackendErrorGone, BackendErrorNotFound } from './errors.ts'
import { SERVER_RUNNING } from './events.ts'
import { PUBSUB_INSTANCE, SERVER_INSTANCE } from './instance-keys.ts'
import {
  NOTIFICATION_TYPE,
  REQUEST_TYPE,
  createKvMessage,
  createMessage,
  createNotification,
  createPushErrorResponse,
  createServer,
  type WSS
} from './pubsub.ts'
import { addChannelToSubscription, deleteChannelFromSubscription, deleteSubscriptionFromIndex, postEvent, pushServerActionhandlers, serializePushSubscriptionPayload, subscriptionInfoWrapper } from './push.ts'
import type { PushSubscriptionJSON } from './push.ts'
import { checkCredits, deleteServerMessages, identify } from './server-messages.ts'
import { pathToFileURL } from 'node:url'
import { HTTPException } from 'hono/http-exception'
// @deno-types="npm:@types/nconf"
import nconf from 'npm:nconf'

// ============================================================================
// Module-scope state for the current server run
// ============================================================================
let currentApp: Hono | null = null
let currentHttpServer: Server | null = null
let currentOwnerSizeTotalWorker: ReturnType<typeof createWorker> | undefined = undefined
let currentCreditsWorker: ReturnType<typeof createWorker> | undefined = undefined
let currentManifest: Record<string, unknown> | undefined = undefined
let currentPushHeartbeatIntervalID: ReturnType<typeof setInterval> | undefined = undefined
let currentCreditsCheckIntervalID: ReturnType<typeof setInterval> | undefined = undefined
let isStopping = false

// Helper for appending to orphaned names index (stateless)
const appendToOrphanedNamesIndex = appendToIndexFactory('_private_orphaned_names_index')

// ============================================================================
// SBP selector registration (once per process)
// ============================================================================
let serverSelectorsInstalled = false

function installServerSelectorsOnce (): void {
  if (serverSelectorsInstalled) return
  serverSelectorsInstalled = true

  sbp('sbp/selectors/register', {
    'backend/server/persistState': async function (deserializedHEAD: unknown) {
      const contractID = (deserializedHEAD as Record<string, unknown>).contractID
      const cheloniaState = sbp('chelonia/rootState')
      // If the contract has been removed or the height hasn't been updated,
      // there's nothing to persist.
      // If `!cheloniaState.contracts[contractID]`, the contract's been removed
      // and therefore we shouldn't save it.
      // If `cheloniaState.contracts[contractID].height < deserializedHEAD.head.height`,
      // it means that the message wasn't processed (we'd expect the height to
      // be `>=` than the message's height if so), and therefore we also shouldn't
      // save it.
      if (!cheloniaState.contracts[contractID as string] || cheloniaState.contracts[contractID as string].height < (((deserializedHEAD as Record<string, unknown>).head as Record<string, unknown>).height as number)) {
        return
      }
      // If the current HEAD is not what we expect, don't save (the state could
      // have been updated by a later message). This ensures that we save the
      // latest state and also reduces the number of write operations
      if (cheloniaState.contracts[contractID as string].HEAD === (deserializedHEAD as Record<string, unknown>).hash) {
        // Extract the parts of the state relevant to this contract
        const state = {
          contractState: (cheloniaState as Record<string, unknown>)[contractID as string],
          cheloniaContractInfo: cheloniaState.contracts[contractID as string]
        }
        // Save the state under a 'contract partition' key, so that updating a
        // contract doesn't require saving the entire state.
        // Although it's not important for the server right now, this will fail to
        // persist changes to the state for other contracts.
        // For example, when watching foreign keys, this happens: whenever a
        // foreign key for contract A is added to contract B, the private state
        // for both contract A and B is updated (when both contracts are being
        // monitored by Chelonia). However, here in this case, the updated state
        // for contract A will not be saved immediately here, and it will only be
        // saved if some other event happens later on contract A.
        // TODO: If, in the future, processing a message affects other contracts
        // in a way that is meaningful to the server, there'll need to be a way
        // to detect these changes as well. One example could be, expanding on the
        // previous scenario, if we decide that the server should enforce key
        // rotations, so that updating a foreign key 'locks' that contract until
        // the foreign key is rotated or deleted. For this to work reliably, we'd
        // need to ensure that the state for both contract B and contract A are
        // saved when the foreign key gets added to contract B.
        await sbp('chelonia.db/set', '_private_cheloniaState_' + contractID, JSON.stringify(state))
      }
      // If this is a new contract, we also need to add it to the index, which
      // is used when starting up the server to know which keys to fetch.
      // In the future, consider having a multi-level index, since the index can
      // get pretty large.
      if (contractID === (deserializedHEAD as Record<string, unknown>).hash) {
        // We want to ensure that the index is updated atomically (i.e., if there
        // are multiple new contracts, all of them should be added), so a queue
        // is needed for the load & store operation.
        await sbp('backend/server/appendToContractIndex', contractID)
      }
      // If this was a key op, add it to a keyop index. To prevent the index from
      // growing too large, the index is segmented for every KEYOP_SEGMENT_LENGTH
      // height values
      if (cheloniaState.contracts[contractID as string].previousKeyOp === (deserializedHEAD as Record<string, unknown>).hash) {
        await appendToIndexFactory(`_private_keyop_idx_${contractID}_${(((deserializedHEAD as Record<string, unknown>).head as Record<string, unknown>).height as number) - (((deserializedHEAD as Record<string, unknown>).head as Record<string, unknown>).height as number) % KEYOP_SEGMENT_LENGTH}`)(String(((deserializedHEAD as Record<string, unknown>).head as Record<string, unknown>).height))
      }
    },
    'backend/server/appendToContractIndex': appendToIndexFactory('_private_cheloniaState_index'),
    // The `etag` argument MUST be the fully-formed, double-quoted strong
    // validator string (e.g. '"zQm…"') exactly as emitted in the x-cid / ETag
    // response header. Clients store it and replay it verbatim as an If-Match
    // precondition; broadcasting an unquoted CID permanently breaks echo
    // suppression and causes subsequent local writes to fail with 412.
    'backend/server/broadcastKV': async function (contractID: string, key: string, entry: string, etag: string) {
      const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE) as WSS
      const pubsubMessage = createKvMessage(contractID, key, entry, etag)
      const subscribers = pubsub.enumerateSubscribers(contractID, key)
      console.debug(chalk.blue.bold(`[pubsub] Broadcasting KV change on ${contractID} to key ${key}`))
      await pubsub.broadcast(pubsubMessage, { to: subscribers, wsOnly: true })
    },
    'backend/server/broadcastEntry': async function (deserializedHEAD: ReturnType<typeof SPMessage.deserializeHEAD>, entry: string) {
      const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE) as WSS
      const contractID = deserializedHEAD.contractID
      const contractType = sbp('chelonia/rootState').contracts[contractID as string]?.type
      const pubsubMessage = createMessage(NOTIFICATION_TYPE.ENTRY, entry, { contractID, contractType })
      const subscribers = pubsub.enumerateSubscribers(contractID)
      console.debug(chalk.blue.bold(`[pubsub] Broadcasting ${deserializedHEAD.description()}`))
      await pubsub.broadcast(pubsubMessage, { to: subscribers })
    },
    'backend/server/broadcastDeletion': async function (contractID: string) {
      const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE) as WSS
      const pubsubMessage = createMessage(NOTIFICATION_TYPE.DELETION, contractID)
      const subscribers = pubsub.enumerateSubscribers(contractID)
      console.debug(chalk.blue.bold(`[pubsub] Broadcasting deletion of ${contractID}`))
      await pubsub.broadcast(pubsubMessage, { to: subscribers })
    },
    'backend/server/handleEntry': async function (deserializedHEAD: ReturnType<typeof SPMessage.deserializeHEAD>, entry: string) {
      const contractID = deserializedHEAD.contractID
      if (deserializedHEAD.head.op === SPMessage.OP_CONTRACT) {
        sbp('okTurtles.data/get', PUBSUB_INSTANCE).channels.add(contractID)
      }
      await sbp('chelonia/private/in/enqueueHandleEvent', contractID, entry)
      // Persist the Chelonia state after processing a message
      await sbp('backend/server/persistState', deserializedHEAD, entry)
      // No await on broadcast for faster responses
      sbp('backend/server/broadcastEntry', deserializedHEAD, entry).catch((e: unknown) => console.error(e, 'Error broadcasting entry', contractID, deserializedHEAD.hash))
    },
    'backend/server/saveOwner': async function (ownerID: string, resourceID: string) {
      // Store the owner for the current resource
      // Use a queue to check that the owner exists, preventing the creation of
      // orphaned resources (e.g., because the owner was just deleted)
      await sbp('chelonia/queueInvocation', ownerID, async () => {
        const owner = await sbp('chelonia.db/get', ownerID)
        if (!owner) {
          throw new Error('Owner resource does not exist')
        }
        await sbp('chelonia.db/set', `_private_owner_${resourceID}`, ownerID)
        const resourcesKey = `_private_resources_${ownerID}`
        // Store the resource in the resource index key
        // This is done in a queue to handle several simultaneous requests
        // reading and writing to the same key
        await appendToIndexFactory(resourcesKey)(resourceID)
        // Done as a persistent action to return quickly. If one of the owners
        // up the chain has many resources, the operation could take a while.
        sbp('chelonia.persistentActions/enqueue', ['backend/server/addToIndirectResourcesIndex', resourceID])
      })
    },
    'backend/server/addToIndirectResourcesIndex': async function (resourceID: string) {
      const ownerID = await sbp('chelonia.db/get', `_private_owner_${resourceID}`)
      let indirectOwnerID = ownerID
      // If the owner of the owner doesn't exist, there are no indirect resources.
      while ((indirectOwnerID = await sbp('chelonia.db/get', `_private_owner_${indirectOwnerID}`))) {
        await appendToIndexFactory(`_private_indirectResources_${indirectOwnerID}`)(resourceID)
      }
    },
    'backend/server/removeFromIndirectResourcesIndex': async function (resourceID: string) {
      const ownerID = await sbp('chelonia.db/get', `_private_owner_${resourceID}`)
      const resources = await sbp('chelonia.db/get', `_private_resources_${resourceID}`)
      const indirectResources = resources ? await sbp('chelonia.db/get', `_private_indirectResources_${resourceID}`) : undefined
      const allSubresources = [
        resourceID,
        ...(resources ? resources.split('\x00') : []),
        ...(indirectResources ? indirectResources.split('\x00') : [])
      ]
      let indirectOwnerID = ownerID
      while ((indirectOwnerID = await sbp('chelonia.db/get', `_private_owner_${indirectOwnerID}`))) {
        await removeFromIndexFactory(`_private_indirectResources_${indirectOwnerID}`)(allSubresources)
      }
    },
    'backend/server/registerBillableEntity': appendToIndexFactory('_private_billable_entities'),
    'backend/server/updateSize': function (resourceID: string, size: number, ultimateOwnerID: string | null | undefined) {
      const sizeKey = `_private_size_${resourceID}`
      return updateSize(resourceID, sizeKey, size).then(() => {
        // Because this is relevant key for size accounting, call updateSizeSideEffects
        return currentOwnerSizeTotalWorker?.rpcSbp('worker/updateSizeSideEffects', { resourceID, size, ultimateOwnerID })
      })
    },
    'backend/server/updateContractFilesTotalSize': function (resourceID: string, size: number) {
      const sizeKey = `_private_contractFilesTotalSize_${resourceID}`
      return updateSize(resourceID, sizeKey, size, true)
    },
    'backend/server/stop': async function () {
      await stopServer()
    },
    async 'backend/deleteFile' (cid: string, ultimateOwnerID: string | null | undefined, skipIfDeleted: boolean | null | undefined): Promise<void> {
      const owner = await sbp('chelonia.db/get', `_private_owner_${cid}`)
      const rawManifest = await sbp('chelonia.db/get', cid)
      const size = await sbp('chelonia.db/get', `_private_size_${cid}`)
      if (owner && !ultimateOwnerID) ultimateOwnerID = await lookupUltimateOwner(owner)
      // If running in a persistent queue, already deleted contract should not
      // result in an error, because exceptions will result in the task being
      // re-attempted
      if (rawManifest === '') { if (skipIfDeleted) return; throw new BackendErrorGone() }
      if (!rawManifest) { if (skipIfDeleted) return; throw new BackendErrorNotFound() }

      if (rawManifest == null) throw new BackendErrorBadData('manifest is missing')
      const manifestText = rawManifest

      let manifest: { version?: unknown; chunks?: unknown }
      try {
        manifest = JSON.parse(manifestText)
      } catch (e: unknown) {
        // A registered resource (one that has an owner record) that fails to
        // parse is corrupt stored data, not a missing file: surface it as bad
        // data (422). Without an owner record, the key likely isn't a file
        // manifest at all (e.g. a contract), so treat it as not found (404).
        if (owner) {
          console.warn(e, `Error parsing stored manifest for ${cid}`)
          throw new BackendErrorBadData('manifest is not valid JSON')
        }
        console.warn(e, `Error parsing manifest for ${cid}. It's probably not a file manifest.`)
        throw new BackendErrorNotFound()
      }
      if (!manifest || typeof manifest !== 'object') throw new BackendErrorBadData('manifest format is invalid')
      if (manifest.version !== '1.0.0') throw new BackendErrorBadData('unsupported manifest version')
      if (!Array.isArray(manifest.chunks) || !manifest.chunks.length) throw new BackendErrorBadData('missing chunks')
      // Delete all chunks
      await Promise.all(manifest.chunks.map(([, cid]: [unknown, string]) => sbp('chelonia.db/delete', cid)))
      // The keys to be deleted are not read from or updated, so they can be deleted
      // without using a queue
      const resourcesKey = `_private_resources_${owner}`
      await removeFromIndexFactory(resourcesKey)(cid)
      await sbp('backend/server/removeFromIndirectResourcesIndex', cid)

      await sbp('chelonia.db/delete', `_private_owner_${cid}`)
      await sbp('chelonia.db/delete', `_private_size_${cid}`)
      await sbp('chelonia.db/delete', `_private_deletionTokenDgst_${cid}`)

      await sbp('chelonia.db/set', cid, '')
      await sbp('backend/server/updateContractFilesTotalSize', owner, -Number(size))

      if (ultimateOwnerID && size) {
        await currentOwnerSizeTotalWorker?.rpcSbp('worker/updateSizeSideEffects', { resourceID: cid, size: -parseInt(size), ultimateOwnerID })
      }
    },
    async 'backend/deleteContract' (cid: string, ultimateOwnerID?: string | null, skipIfDeleted?: boolean | null): Promise<void> {
      let contractsPendingDeletion = sbp('okTurtles.data/get', 'contractsPendingDeletion')
      if (!contractsPendingDeletion) {
        contractsPendingDeletion = new Set()
        sbp('okTurtles.data/set', 'contractsPendingDeletion', contractsPendingDeletion)
      }
      // Avoid deadlocks due to loops
      if (contractsPendingDeletion.has(cid)) {
        return
      }
      contractsPendingDeletion.add(cid)

      return await sbp('chelonia/queueInvocation', cid, async () => {
        const owner = await sbp('chelonia.db/get', `_private_owner_${cid}`)
        if (!ultimateOwnerID) ultimateOwnerID = await lookupUltimateOwner(cid)
        const rawManifest = await sbp('chelonia.db/get', cid)
        const size = await sbp('chelonia.db/get', `_private_size_${cid}`)
        // If running in a persistent queue, already deleted contract should not
        // result in an error, because exceptions will result in the task being
        // re-attempted
        if (rawManifest === '') { if (skipIfDeleted) return; throw new BackendErrorGone() }
        if (!rawManifest) { if (skipIfDeleted) return; throw new BackendErrorNotFound() }

        // Cascade delete all resources owned by this contract, such as files
        // (attachments) and other contracts. Removing a single contract could
        // therefore result in a large number of contracts being deleted. For
        // example, in Group Income, deleting an identity contract will delete:
        //   - All groups created by that contract
        //       - This includes files like the group avatar
        //       - And also all chatrooms
        //           - And all attachments in chatrooms
        //   - All DMs created by that contract
        //       - And all attachments
        const resourcesKey = `_private_resources_${cid}`
        const resources = await sbp('chelonia.db/get', resourcesKey)
        if (resources) {
          await Promise.allSettled(resources.split('\x00').map((resourceCid: string) => {
            const parsed = parseCID(resourceCid)

            if (parsed.code === multicodes.SHELTER_CONTRACT_DATA) {
              return sbp('chelonia.persistentActions/enqueue', ['backend/deleteContract', resourceCid, ultimateOwnerID, true])
            } else if (parsed.code === multicodes.SHELTER_FILE_MANIFEST) {
              return sbp('chelonia.persistentActions/enqueue', ['backend/deleteFile', resourceCid, ultimateOwnerID, true])
            } else {
              console.warn({ cid, resourceCid, code: parsed.code }, 'Resource should be deleted but it is of an unknown type')
            }

            return undefined
          }))
        }
        await sbp('chelonia.db/delete', resourcesKey)

        // Next, loop through all the events, except the very first one,
        // in the contract and delete them, starting with the most recent ones.
        // If the deletion process is interrupted, parts of the contract will
        // still be able to be synced, but won't be to write to it (due to
        // latestHEADinfo not being deleted).
        const latestHEADinfo = await sbp('chelonia/db/latestHEADinfo', cid)
        if (latestHEADinfo) {
          for (let i = latestHEADinfo.height; i > 0; i--) {
            const eventKey = `_private_hidx=${cid}#${i}`
            const event = await sbp('chelonia.db/get', eventKey)
            if (event) {
              await sbp('chelonia.db/delete', JSON.parse(event).hash)
              await sbp('chelonia.db/delete', eventKey)
            }
            if (i % KEYOP_SEGMENT_LENGTH === 0) {
              await sbp('chelonia.db/delete', `_private_keyop_idx_${cid}_${i}`)
            }
          }
          await sbp('chelonia/db/deleteLatestHEADinfo', cid)
        }

        // Then, delete all KV-store values associated with this contract
        const kvIndexKey = `_private_kvIdx_${cid}`
        const kvKeys = await sbp('chelonia.db/get', kvIndexKey)
        if (kvKeys) {
          await Promise.all(kvKeys.split('\x00').map((key: string) => {
            return sbp('chelonia.db/delete', `_private_kv_${cid}_${key}`)
          }))
        }
        await sbp('chelonia.db/delete', kvIndexKey)
        await sbp('backend/server/removeFromIndirectResourcesIndex', cid)
        await sbp('chelonia.db/delete', `_private_indirectResources_${cid}`)

        await sbp('chelonia.db/get', `_private_cid2name_${cid}`).then((name: unknown) => {
          if (!name) return
          return Promise.all([
            sbp('chelonia.db/delete', `_private_cid2name_${cid}`),
            appendToOrphanedNamesIndex(name as string)
          ])
        })
        await sbp('chelonia.db/delete', `_private_rid_${cid}`)
        await sbp('chelonia.db/delete', `_private_owner_${cid}`)
        await sbp('chelonia.db/delete', `_private_size_${cid}`)
        await sbp('chelonia.db/delete', `_private_contractFilesTotalSize_${cid}`)
        await sbp('chelonia.db/delete', `_private_deletionTokenDgst_${cid}`)
        await removeFromIndexFactory(`_private_resources_${owner}`)(cid)

        // Delete the first event and its associated keys. These were not deleted
        // in the loop above that deletes events one by one.
        await sbp('chelonia.db/delete', `_private_hidx=${cid}#0`)
        await sbp('chelonia.db/delete', `_private_keyop_idx_${cid}_0`)
        await sbp('chelonia.db/set', cid, '')
        sbp('chelonia/private/removeImmediately', cid)

        if (size) {
          await currentOwnerSizeTotalWorker?.rpcSbp('worker/updateSizeSideEffects', { resourceID: cid, size: -parseInt(size), ultimateOwnerID })
        }

        await sbp('chelonia.db/delete', `_private_cheloniaState_${cid}`)
        await removeFromIndexFactory('_private_cheloniaState_index')(cid)
        // Note: `creditsWorker.js` could be updated to do this instead
        await removeFromIndexFactory('_private_billable_entities')(cid)
        await deleteServerMessages(cid)
        sbp('backend/server/broadcastDeletion', cid).catch((e: unknown) => {
          console.error(e, 'Error broadcasting contract deletion', cid)
        })
      }).finally(() => {
        contractsPendingDeletion.delete(cid)
      }).catch((e: unknown) => {
        console.error(e, 'Error in contract deletion cleanup')
        throw e
      })
    }
  })
}

// ============================================================================
// Exported server lifecycle functions
// ============================================================================

// `server_id` is required so push subscriptions can be scoped to this specific
// server instance: without it, the load loop below cannot distinguish legacy
// entries (to adopt) from foreign ones (to reclaim), and would either drop or
// re-tag subscriptions incorrectly. Both `serve()` in `src/serve.ts` and
// `startServer()` here call this so the invariant holds regardless of entry
// point — including any future library consumer that bypasses `serve()`.
// `configFile` is the `--config` path, when one was given.
export function assertServerIdConfigured (configFile?: string): void {
  if (!nconf.get('server_id')) {
    if (configFile !== undefined) {
      // `parseConfig` has already checked that this file exists, so
      // `chel init --config` would only refuse to overwrite it.
      throw new Error(
        `Missing required config 'server_id'. Set it in ${configFile}, ` +
        'or set the `server_id` environment variable.'
      )
    }
    throw new Error(
      'Missing required config \'server_id\'. Run `chel init` to generate one, ' +
      'or set it in chel.toml / the `server_id` environment variable.'
    )
  }
}

export async function startServer (): Promise<{ uri: string }> {
  // Defense in depth: refuse to boot before touching the DB or binding ports.
  assertServerIdConfigured()
  const configuredServerId = nconf.get('server_id')
  const reclaimForeignSubscriptions = booleanConfig('server:reclaimForeignSubscriptions')
  // Read configuration from nconf
  const appManifest = nconf.get('appManifest') || join(nconf.get('server:appDir') || process.cwd(), 'chelonia.json')
  const ARCHIVE_MODE = booleanConfig('server:archiveMode')
  const host = nconf.get('server:host') || '0.0.0.0'
  // Kept for callers of the exported `startServer()` that never ran
  // `parseConfig()`, so the defaults store is not there to supply it.
  const port = nconf.get('server:port') ?? 8000

  // Validate worker intervals
  if (CREDITS_WORKER_TASK_TIME_INTERVAL && OWNER_SIZE_TOTAL_WORKER_TASK_TIME_INTERVAL > CREDITS_WORKER_TASK_TIME_INTERVAL) {
    console.error('The size calculation worker must run more frequently than the credits worker for accurate billing')
    throw new Error('The size calculation worker must run more frequently than the credits worker for accurate billing')
  }

  // Load chelonia.json manifest
  try {
    currentManifest = (await import(pathToFileURL(appManifest).toString(), {
      with: { type: 'json' }
    })).default
  } catch {
    console.warn('`chelonia.json` unparsable or not found. Version information will be unavailable.')
  }

  // Initialize workers for size calculation and credits processing
  currentOwnerSizeTotalWorker = ARCHIVE_MODE || !OWNER_SIZE_TOTAL_WORKER_TASK_TIME_INTERVAL
    ? undefined
    : createWorker((import.meta as ImportMeta).ownerSizeTotalWorker || './ownerSizeTotalWorker.ts')
  currentCreditsWorker = ARCHIVE_MODE || !CREDITS_WORKER_TASK_TIME_INTERVAL
    ? undefined
    : createWorker((import.meta as ImportMeta).creditsWorker || './creditsWorker.ts')

  // Create Hono app
  currentApp = new Hono()

  // Global middleware: CORS
  currentApp.use('*', cors({ origin: '*' }))

  // Global middleware: X-Frame-Options on every response
  currentApp.use('*', async (c, next) => {
    await next()
    c.header('X-Frame-Options', 'DENY')
  })
  currentApp.onError((err, c) => {
    if (!(err instanceof HTTPException)) {
      console.error(err, 'Unhandled error in route handler')
    }

    const response = err instanceof HTTPException
      ? err.getResponse()
      : c.text('Internal Server Error', 500)
    response.headers.set('X-Frame-Options', 'DENY')
    return response
  })

  // Dev logging middleware
  if (process.env.NODE_ENV === 'development' && !process.env.CI) {
    currentApp.use('*', async (c, next) => {
      await next()
      const ip = getClientIP(c) || 'unknown'
      console.debug(chalk`{grey ${ip}: ${c.req.method} ${c.req.path} --> ${c.res.status}}`)
    })
  }

  // Create the Node http.Server (without listening yet) via @hono/node-server
  currentHttpServer = createAdaptorServer({ fetch: currentApp.fetch }) as Server

  // Install SBP selectors
  installServerSelectorsOnce()

  // Set SERVER_INSTANCE so routes.ts can access it
  sbp('okTurtles.data/set', SERVER_INSTANCE, currentApp)

  // Create pubsub server and set PUBSUB_INSTANCE
  sbp('okTurtles.data/set', PUBSUB_INSTANCE, createServer(currentHttpServer, {
    serverHandlers: {
      connection (socket) {
        const manifest = currentManifest
        const appVersion = typeof manifest?.appVersion === 'string' ? manifest.appVersion : null
        const contracts = manifest?.contracts as Record<string, { version: string }> | undefined
        const versionInfo = {
          appVersion,
          contractsVersion: contracts ? Object.fromEntries(
            Object.entries(contracts)
              .map(([k, v]) => [k, v.version])
          ) : null
        }
        socket.send(createNotification(NOTIFICATION_TYPE.VERSION_INFO, versionInfo))
      }
    },
    socketHandlers: {
      // The `close()` handler signals the server that the WS has been closed and
      // that subsequent messages to subscribed channels should now be sent to its
      // associated web push subscription, if it exists.
      close () {
        const socket = this
        const { server } = this
        const subscriptionId = socket.pushSubscriptionId
        if (!subscriptionId) return
        if (!server.pushSubscriptions[subscriptionId]) return
        server.pushSubscriptions[subscriptionId].sockets.delete(socket)
        delete socket.pushSubscriptionId

        if (server.pushSubscriptions[subscriptionId].sockets.size === 0) {
          server.pushSubscriptions[subscriptionId].subscriptions.forEach((channelID) => {
            if (!server.subscribersByChannelID[channelID]) {
              server.subscribersByChannelID[channelID] = new Set()
            }
            server.subscribersByChannelID[channelID].add(server.pushSubscriptions[subscriptionId])
          })
        }
      }
    },
    messageHandlers: {
      [REQUEST_TYPE.PUSH_ACTION]: async function ({ data }) {
        const socket = this
        const { action, payload } = data

        if (!action) {
          socket.send(createPushErrorResponse({ message: '\'action\' field is required' }))
        }

        const handler = pushServerActionhandlers[action as keyof typeof pushServerActionhandlers]

        if (handler) {
          try {
            await (handler as (this: typeof socket, payload: unknown) => Promise<void>).call(socket, payload)
          } catch (error) {
            const message = (error as Error)?.message || `push server failed to perform [${action}] action`
            console.warn(error, `[${socket.ip}] Action '${action}' for '${REQUEST_TYPE.PUSH_ACTION}' handler failed: ${message}`)
            socket.send(createPushErrorResponse({ actionType: action, message: message }))
          }
        } else {
          socket.send(createPushErrorResponse({ message: `No handler for the '${action}' action` }))
        }
      },
      // This handler adds subscribed channels to the web push subscription
      // associated with the WS, so that when the WS is closed we can continue
      // sending messages as web push notifications.
      [NOTIFICATION_TYPE.SUB] ({ channelID, authorization }) {
        const socket = this
        const { server } = this
        if (authorization !== undefined && socket.subscriptions.has(channelID)) {
          identify(socket, channelID, authorization)
        }
        if (!socket.pushSubscriptionId) return
        if (!server.pushSubscriptions[socket.pushSubscriptionId]) {
          delete socket.pushSubscriptionId
          return
        }

        if (socket.identityContractID !== undefined) {
          server.pushSubscriptions[socket.pushSubscriptionId].identityContractID = socket.identityContractID
        }
        addChannelToSubscription(server, socket.pushSubscriptionId, channelID)
      },
      // This handler removes subscribed channels from the web push subscription
      // associated with the WS, so that when the WS is closed we don't send
      // messages as web push notifications.
      [NOTIFICATION_TYPE.UNSUB] ({ channelID }) {
        const socket = this
        const { server } = this
        // For example when logging out
        const loggingOut = socket.identityContractID === channelID
        if (loggingOut) delete socket.identityContractID
        if (!socket.pushSubscriptionId) return
        if (!server.pushSubscriptions[socket.pushSubscriptionId]) {
          delete socket.pushSubscriptionId
          return
        }

        if (loggingOut) {
          const subscription = server.pushSubscriptions[socket.pushSubscriptionId]
          // Tabs of the same browser share one push subscription. Another one
          // may still be logged in as the user, or another user may have
          // logged in since.
          const stillLoggedIn = [...subscription.sockets].some((other) => other.identityContractID === channelID)
          if (!stillLoggedIn && subscription.identityContractID === channelID) {
            subscription.identityContractID = undefined
          }
        }
        deleteChannelFromSubscription(server, socket.pushSubscriptionId, channelID)
      }
    }
  }))

  // Initialize database
  await initDB()

  // Persist the configured free allowance so the credits worker (which runs in
  // its own Worker thread, with a separate module instance and therefore no
  // access to nconf) can read it from the database.
  // Written on every startup so configuration changes are picked up, and it
  // also survives worker relaunches (see createWorker.ts).
  // Skipped when there is no credits worker: nothing would read the value, and
  // in archive mode the database rejects writes altogether.
  if (currentCreditsWorker) {
    await sbp('chelonia.db/set', '_private_freeAllowanceBytes', String(nonNegativeIntConfig('server:billing:freeAllowanceBytes')))
  }

  // Wait for workers to be ready
  await currentOwnerSizeTotalWorker?.ready
  await currentCreditsWorker?.ready

  // Configure Chelonia
  await sbp('chelonia/configure', SERVER)
  sbp('chelonia.persistentActions/configure', {
    databaseKey: '_private_persistent_actions'
  })

  // Load the saved Chelonia state
  // First, get the contract index
  const savedStateIndex = await sbp('chelonia.db/get', '_private_cheloniaState_index')
  if (savedStateIndex) {
    // Now, we contract the contract state by reading each contract state
    // partition
    const recoveredState = Object.create(null)
    recoveredState.contracts = Object.create(null)
    const channels = sbp('okTurtles.data/get', PUBSUB_INSTANCE).channels
    await Promise.all(savedStateIndex.split('\x00').map(async (contractID: string) => {
      const cpSerialized = await sbp('chelonia.db/get', `_private_cheloniaState_${contractID}`)
      if (!cpSerialized) {
        console.warn(`[server] missing state for contractID ${contractID} - skipping setup for this contract`)
        return
      }
      const cp = JSON.parse(cpSerialized)
      recoveredState[contractID] = cp.contractState
      recoveredState.contracts[contractID] = cp.cheloniaContractInfo
      // Add existing contract IDs to the list of channels
      channels.add(contractID)
    }))
    Object.assign(sbp('chelonia/rootState'), recoveredState)
  }

  // Then, load push subscriptions. Entries are classified and counted so we
  // emit a single summary line instead of one warn per entry.
  //   - missing payload  -> de-index (resolves a long-standing TODO)
  //   - legacy (no serverId, from before server_id existed) -> adopt:
  //     re-tag with the current id and load, so an upgrade doesn't silently
  //     drop every existing push subscription.
  //   - mismatched serverId (e.g. staging DB restored from prod) -> skip by
  //     default (retain on disk and out of memory); reclaim (delete + de-index)
  //     only when `server.reclaimForeignSubscriptions` is set, so an accidental
  //     `server_id` rotation on a live DB is reversible rather than destructive.
  const savedWebPushIndex = await sbp('chelonia.db/get', '_private_webpush_index')
  if (savedWebPushIndex) {
    const { pushSubscriptions, subscribersByChannelID } = sbp('okTurtles.data/get', PUBSUB_INSTANCE)
    let missing = 0
    let adopted = 0
    let reclaimed = 0
    let skipped = 0
    const loadIntoMemory = (subscriptionId: string, settings: unknown, subscriptionInfo: PushSubscriptionJSON, channelIDs: string[], identityContractID?: string) => {
      pushSubscriptions[subscriptionId] = subscriptionInfoWrapper(subscriptionId, subscriptionInfo, { channelIDs, settings, identityContractID })
      channelIDs.forEach((channelID: string) => {
        if (!subscribersByChannelID[channelID]) subscribersByChannelID[channelID] = new Set()
        subscribersByChannelID[channelID].add(pushSubscriptions[subscriptionId])
      })
    }
    await Promise.all(savedWebPushIndex.split('\x00').map(async (subscriptionId: string) => {
      const subscriptionSerialized = await sbp('chelonia.db/get', `_private_webpush_${subscriptionId}`)
      // Missing payload: de-index (the payload key was never written or has
      // already been deleted, so we only need to remove the stale index entry).
      if (!subscriptionSerialized) {
        missing++
        await deleteSubscriptionFromIndex(subscriptionId)
        return
      }
      const { serverId, settings, subscriptionInfo, channelIDs, identityContractID } = JSON.parse(subscriptionSerialized)
      // Legacy entry written before `server_id` existed (`serverId === undefined`
      // because JSON.stringify drops undefined): adopt it by re-tagging with the
      // current id so the upgrade doesn't interrupt push delivery.
      if (serverId === undefined) {
        adopted++
        await sbp('chelonia.db/set', `_private_webpush_${subscriptionId}`, serializePushSubscriptionPayload(
          configuredServerId,
          settings,
          subscriptionInfo,
          channelIDs
        ))
        loadIntoMemory(subscriptionId, settings, subscriptionInfo, channelIDs)
        return
      }
      // Written by a different server instance. Default: skip (leave on disk,
      // out of memory) so an accidental `server_id` change stays reversible.
      // Opt-in via `server.reclaimForeignSubscriptions` to delete + de-index.
      if (serverId !== configuredServerId) {
        if (reclaimForeignSubscriptions) {
          reclaimed++
          await sbp('chelonia.db/delete', `_private_webpush_${subscriptionId}`)
          await deleteSubscriptionFromIndex(subscriptionId)
        } else {
          skipped++
        }
        return
      }
      loadIntoMemory(subscriptionId, settings, subscriptionInfo, channelIDs, identityContractID)
    }))
    if (missing || adopted || reclaimed || skipped) {
      console.warn(`[server] push-subscription restore: ${adopted} adopted (legacy), ${reclaimed} reclaimed (deleted, server_id mismatch), ${skipped} skipped (server_id mismatch, retained on disk), ${missing} missing (de-indexed)`)
    }
    if (skipped) {
      console.warn(`[server] ${skipped} push subscription(s) belong to a different server_id and were left untouched. If this server_id change is intentional and permanent, set 'reclaimForeignSubscriptions = true' under [server] in chel.toml (or set the environment variable server__reclaimForeignSubscriptions=true) to delete these reclaimable entries on next startup. Otherwise, restore the previous server_id to reactivate them.`)
    }
  }

  // Fire-and-forget persistent actions load
  sbp('chelonia.persistentActions/load').catch((e: unknown) => {
    console.error(e, 'Error loading persistent actions')
  })

  // Register routes
  registerRoutes(currentApp)

  // Start the push-heartbeat interval
  const map = new WeakMap()
  currentPushHeartbeatIntervalID = setInterval(() => {
    const now = Date.now()
    const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE) as WSS | undefined
    // Notification text
    const notification = JSON.stringify({ type: 'recurring' })
    // Find push subscriptions that do _not_ have a WS open. This means clients
    // that are 'asleep' and that might be woken up by the push event
    Object.values(pubsub?.pushSubscriptions || {})
      .filter((pushSubscription) =>
        !!pushSubscription.settings.heartbeatInterval && pushSubscription.sockets.size === 0
      ).forEach((pushSubscription) => {
        const last = map.get(pushSubscription) ?? Number.NEGATIVE_INFINITY
        if (now - last < pushSubscription.settings.heartbeatInterval!) return
        postEvent(pushSubscription, notification).then(() => {
          map.set(pushSubscription, now)
        }).catch((e) => {
          console.warn(e, 'Error sending recurring message to web push client', pushSubscription.id)
        })
      })
    // Repeat every 1 hour
  }, 1 * 60 * 60 * 1000)

  // Warns users who are running out of credits
  if (currentCreditsWorker) {
    currentCreditsCheckIntervalID = setInterval(() => {
      checkCredits().catch((e) => {
        console.error(e, 'Error checking credits')
      })
    }, 1 * 60 * 60 * 1000)
  }

  // Start listening
  const uri = await new Promise<string>((resolve, reject) => {
    currentHttpServer!.listen(port, host, () => {
      const addr = currentHttpServer!.address() as { address: string; port: number }
      const uri = `http://${addr.address}:${addr.port}`
      console.info('Backend server running at:', uri)
      sbp('okTurtles.events/emit', SERVER_RUNNING, { info: { uri } })
      resolve(uri)
    }).once('error', reject)
  })

  return { uri }
}

export async function stopServer (): Promise<void> {
  if (isStopping) return
  isStopping = true
  try {
    // Clear push-heartbeat interval
    if (currentPushHeartbeatIntervalID !== undefined) {
      clearInterval(currentPushHeartbeatIntervalID)
      currentPushHeartbeatIntervalID = undefined
    }
    clearInterval(currentCreditsCheckIntervalID)
    currentCreditsCheckIntervalID = undefined

    // Stop rate limiters if registered
    if (sbp('sbp/selectors/fn', 'backend/server/stopRateLimiters')) {
      await sbp('backend/server/stopRateLimiters')
    }

    // Close pubsub server (clears its ping interval)
    const pubsub = sbp('okTurtles.data/get', PUBSUB_INSTANCE) as { close: () => void; clients: Set<{ terminate: () => void }> } | undefined
    if (pubsub) {
      // Since `ws` v8.0, `WebSocketServer.close()` no longer closes remaining connections.
      // See https://github.com/websockets/ws/commit/df7de574a07115e2321fdb5fc9b2d0fea55d27e8
      pubsub.clients.forEach((client) => client.terminate())
      pubsub.close()
      sbp('okTurtles.data/delete', PUBSUB_INSTANCE)
    }

    // Close HTTP server
    if (currentHttpServer) {
      await new Promise<void>((resolve, reject) => {
        currentHttpServer!.close((err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })
      currentHttpServer = null
    }

    // Terminate workers
    await Promise.all([
      currentOwnerSizeTotalWorker?.terminate(),
      currentCreditsWorker?.terminate()
    ])
    currentOwnerSizeTotalWorker = undefined
    currentCreditsWorker = undefined

    // Unload persistent actions
    await sbp('chelonia.persistentActions/unload')

    // Close database
    await closeDB()

    // Clear app and manifest
    currentApp = null
    currentManifest = undefined
  } finally {
    isStopping = false
  }
}
