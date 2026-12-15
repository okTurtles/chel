import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { Hono } from 'hono'
import { serveStatic } from 'hono/deno'
import { createAdaptorServer, type ServerType } from '@hono/node-server'
import { etag } from 'hono/etag'
// @deno-types="npm:@types/nconf"
import nconf from 'npm:nconf'
import { maybeParseCID, multicodes } from '@chelonia/lib/functions'
import { contractManifest, listContracts, listUsers, overview } from './dashboard-data.ts'
import { sendServerMessage } from './server-messages.ts'

// Both sides are hashed with the same random salt before comparing, so they
// are always the same length and the timing says nothing about the password.
const salted = (salt: Buffer, password: Buffer): Buffer =>
  createHash('sha256').update(salt).update(password).digest()

// The password from an `Authorization: Basic` header. Browsers send
// `user:password` as UTF-8 in base64, and only the password is checked.
const passwordFrom = (header: string | undefined): Buffer | null => {
  const encoded = /^Basic +(\S+) *$/i.exec(header ?? '')?.[1]
  if (!encoded) return null
  const credentials = Buffer.from(encoded, 'base64')
  const colon = credentials.indexOf(':')
  return colon === -1 ? null : credentials.subarray(colon + 1)
}

// Wrong passwords are answered this much later, so guessing is slow. A request
// with no password at all, like the browser's first one, is answered at once.
export const WRONG_PASSWORD_DELAY = 1000

// Enough for a notice, and it still fits in a web push, which carries about 4 KB
export const MAX_MESSAGE_LENGTH = 1000

export const getDashboardPath = (): string => {
  const baseDir = import.meta.dirname || path.join(process.cwd(), 'build')
  const candidates = [
    // build/main.js: the dashboard is next to it, in build/dist-dashboard
    path.resolve(baseDir, 'dist-dashboard'),
    // Run from source, this file is in src/serve/
    path.resolve(baseDir, '../../build/dist-dashboard')
  ]
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

export async function startDashboard (): Promise<ServerType> {
  const port = nconf.get('server:dashboardPort')
  // The dashboard shows usernames, storage and credits, so by default only
  // this machine can reach it
  const host = nconf.get('server:dashboardListenIP') || '127.0.0.1'
  // Set from the environment, nconf turns a password like "1234" into a number
  const configured = nconf.get('server:dashboardAdminPassword')
  const password = configured == null || configured === '' ? undefined : String(configured)
  const dashboardRoot = getDashboardPath()

  const app = new Hono()

  // With a password, the browser asks for it before showing any page. Only
  // the password is checked, not the user name.
  if (password) {
    const salt = randomBytes(16)
    const expected = salted(salt, Buffer.from(password))
    app.use('*', async (c, next) => {
      const given = passwordFrom(c.req.header('authorization'))
      if (given && timingSafeEqual(salted(salt, given), expected)) return next()
      if (given) await new Promise((resolve) => setTimeout(resolve, WRONG_PASSWORD_DELAY))
      return c.text('Unauthorized', 401, { 'WWW-Authenticate': 'Basic realm="Chelonia dashboard"' })
    })
  }

  // Without one, the pages still load, but they get no data
  app.use('/api/*', async (c, next) => {
    if (!password) return c.json({ error: 'no-password' }, 403)
    await next()
  })
  app.get('/api/overview', async (c) => c.json(await overview()))
  app.get('/api/contracts', async (c) => c.json(await listContracts()))
  app.get('/api/users', async (c) => c.json(await listUsers()))
  app.get('/api/contracts/:contractID/manifest', async (c) => {
    const contractID = c.req.param('contractID')
    // Parsed rather than matched, so only a real contract ID gets as far as the
    // database
    const isContract = maybeParseCID(contractID)?.code === multicodes.SHELTER_CONTRACT_DATA
    const found = isContract ? await contractManifest(contractID) : null
    return found ? c.json(found) : c.json({ error: 'not-found' }, 404)
  })
  // A message from the admin to every user. Only JSON: a page on another site
  // could post a form here, with the password the browser saved, but it can't
  // send JSON without this server allowing it.
  app.post('/api/messages', async (c) => {
    if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'not-json' }, 415)
    }
    const body: { text?: unknown } | null = await c.req.json().catch(() => null)
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!text || text.length > MAX_MESSAGE_LENGTH) return c.json({ error: 'bad-message' }, 400)
    const users = (await listUsers()).filter((user) => !user.deleted)
    // One user it fails for doesn't stop the others from getting it
    const results = await Promise.allSettled(users.map((user) => {
      return sendServerMessage(user.contractID!, { text }).catch((e) => {
        console.error(e, 'Error sending a message from the dashboard to', user.contractID)
        throw e
      })
    }))
    const failed = results.filter((result) => result.status === 'rejected').length
    return c.json({ users: users.length - failed, failed })
  })
  // Rather than the app's index.html from the fallback below
  app.all('/api/*', (c) => c.json({ error: 'not-found' }, 404))

  // Cache middleware instances to avoid creating new ones on every request
  const staticMiddleware = serveStatic({ root: dashboardRoot, rewriteRequestPath: (p) => p })
  // `path` alone would be joined onto `./` and resolve against the working
  // directory, so every page except `/` would 404 on reload.
  const indexMiddleware = serveStatic({ root: dashboardRoot, path: 'index.html' })

  app.get('/assets/*', etag(), staticMiddleware)

  app.get('/dashboard', etag(), indexMiddleware)
  app.get('/dashboard/', etag(), indexMiddleware)

  // SPA fallback: try static file first, then serve index.html for SPA routing
  app.get('/*', async (c) => {
    const staticResponse = await staticMiddleware(c, async () => {})
    // If static file exists and was served successfully, return it
    if (staticResponse) {
      return staticResponse
    }
    // File not found, serve index.html for SPA routing
    const indexResponse = await indexMiddleware(c, async () => {})
    return indexResponse || c.text('Not Found', 404)
  })

  // Start listening
  const server = createAdaptorServer({ fetch: app.fetch })
  await new Promise<string>((resolve, reject) => {
    server.listen(port, host, () => {
      const addr = server.address() as { address: string; port: number }
      const uri = `http://${addr.address}:${addr.port}`
      console.info('Dashboard server running at:', uri)
      resolve(uri)
    }).once('error', reject)
  })

  return server
}

export default startDashboard
