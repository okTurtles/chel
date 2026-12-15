// The dashboard is a single page app, so every path under /dashboard has to
// answer with index.html, or reloading any page but the landing one is a 404.
// Its data shows usernames, storage and credits, so it needs a password.
import { assert, assertEquals } from 'jsr:@std/assert'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
// @deno-types="npm:@types/nconf"
import nconf from 'npm:nconf'
import { MAX_MESSAGE_LENGTH, WRONG_PASSWORD_DELAY, getDashboardPath, startDashboard } from './dashboard-server.ts'
import { createTestContractRegistration, sbp, startTestServer, stopTestServer } from './routes-test-helpers.ts'

const PASSWORD = 'a long dashboard password'

// Every response body below is read, never cancelled: a cancelled body keeps
// fetch's connection open, and closing the server then waits for it to time out

const startOnFreePort = async (password?: string | number) => {
  nconf.use('memory')
  nconf.set('server:dashboardPort', 0)
  nconf.set('server:dashboardListenIP', '127.0.0.1')
  if (password) nconf.set('server:dashboardAdminPassword', password)
  else nconf.clear('server:dashboardAdminPassword')
  const server = await startDashboard()
  const { port } = server.address() as { port: number }
  const get = (p: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, { headers })
  const post = (p: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body, headers })
  const stop = async () => {
    await new Promise((resolve) => server.close(resolve))
    for (const key of ['dashboardPort', 'dashboardListenIP', 'dashboardAdminPassword']) {
      nconf.clear(`server:${key}`)
    }
  }
  return { get, post, stop }
}

// Only the password is checked, so any user name works
// Browsers send it as UTF-8, which `btoa` can't encode
const asAdmin = (password = PASSWORD) =>
  ({ authorization: 'Basic ' + Buffer.from(`anyone:${password}`).toString('base64') })

Deno.test({
  name: 'dashboard server',
  async fn (t: Deno.TestContext) {
    // `deno task test` builds it first but a bare `deno test` doesn't, so say
    // so rather than fail every step
    assert(
      existsSync(getDashboardPath()),
      'build/dist-dashboard is missing, run `deno task build` first'
    )

    const { get, stop } = await startOnFreePort()

    try {
      const pages = [
        '/dashboard', '/dashboard/', '/dashboard/main', '/dashboard/contracts',
        '/dashboard/no-such-page'
      ]
      for (const page of pages) {
        await t.step(`${page} answers with the app`, async () => {
          const res = await get(page)
          const body = await res.text()
          assertEquals(res.status, 200)
          assert(body.includes('<div id="app"'), 'expected index.html')
        })
      }

      await t.step('the app script is served', async () => {
        const res = await get('/assets/js/main.js')
        await res.text()
        assertEquals(res.status, 200)
        assert(res.headers.get('content-type')?.includes('javascript'))
      })

      await t.step('without a password, there is no data', async () => {
        const res = await get('/api/users')
        assertEquals(res.status, 403)
        assertEquals(await res.json(), { error: 'no-password' })
      })
    } finally {
      await stop()
    }
  }
})

Deno.test({
  name: 'dashboard data',
  async fn (t: Deno.TestContext) {
    const baseURL = await startTestServer()
    const { serialized, contractID } = await createTestContractRegistration({
      name: 'com.example/dashboard-identity'
    })
    const registered = await fetch(`${baseURL}/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'shelter-namespace-registration': 'dashboard-user' },
      body: serialized
    })
    assertEquals(registered.status, 200, await registered.text())

    const { get, post, stop } = await startOnFreePort(PASSWORD)

    try {
      await t.step('pages and data ask for the password', async () => {
        for (const [path, headers] of [
          ['/dashboard/main', {}],
          ['/api/users', {}],
          ['/api/users', asAdmin('not the password')]
        ] as const) {
          const res = await get(path, headers)
          await res.text()
          assertEquals(res.status, 401, path)
          assertEquals(res.headers.get('www-authenticate'), 'Basic realm="Chelonia dashboard"')
        }
        const res = await get('/dashboard/main', asAdmin())
        await res.text()
        assertEquals(res.status, 200)
      })

      await t.step('lists the user with what it owns', async () => {
        const users = await (await get('/api/users', asAdmin())).json()
        const user = users.find((u: { username: string }) => u.username === 'dashboard-user')
        assertEquals(user.contractID, contractID)
        assertEquals(user.deleted, false)
        assertEquals(user.ownedContracts, 0)
        assertEquals(user.ownedFiles, 0)
        assertEquals(user.picocredits, '0')
        assertEquals(typeof user.size, 'number')
      })

      await t.step('lists the contract with its type and size', async () => {
        const contracts = await (await get('/api/contracts', asAdmin())).json()
        const contract = contracts.find((c: { contractID: string }) => c.contractID === contractID)
        assertEquals(contract.type, 'com.example/dashboard-identity')
        assertEquals(contract.messages, 1)
        assertEquals(contract.name, 'dashboard-user')
        assertEquals(contract.owner, null)
        assert(contract.size > 0, 'expected the first message to be counted')
      })

      await t.step('counts them in the overview', async () => {
        const overview = await (await get('/api/overview', asAdmin())).json()
        assert(overview.users >= 1)
        assert(overview.contracts >= 1)
        assert(overview.newestUsers.some((u: { username: string }) => u.username === 'dashboard-user'))
        assertEquals(typeof overview.storage.total, 'number')
      })

      await t.step('shows the manifest the contract was written with', async () => {
        const res = await get(`/api/contracts/${contractID}/manifest`, asAdmin())
        assertEquals(res.status, 200)
        const { manifest } = await res.json()
        assertEquals(JSON.parse(manifest.body).name, 'com.example/dashboard-identity')
      })

      await t.step('sends a message to every user', async () => {
        const json = { ...asAdmin(), 'content-type': 'application/json' }
        const send = async (text: unknown, headers: Record<string, string> = json) => {
          const res = await post('/api/messages', JSON.stringify({ text }), headers)
          return { status: res.status, body: await res.json().catch(() => null) }
        }
        // Like a form on another site would send it
        assertEquals((await send('hi', { ...asAdmin(), 'content-type': 'text/plain' })).status, 415)
        assertEquals((await send('hi', { 'content-type': 'application/json' })).status, 401)
        for (const text of ['', '  ', 1, 'x'.repeat(MAX_MESSAGE_LENGTH + 1)]) {
          assertEquals((await send(text)).status, 400)
        }

        const sent = await send(' Down for maintenance on Saturday ')
        assertEquals(sent.status, 200)
        assert(sent.body.users >= 1)
        // The same one again waits only once
        await send('Down for maintenance on Saturday')
        await send('Back up')
        assertEquals(JSON.parse(await sbp('chelonia.db/get', `_private_serverMessages_${contractID}`)), [
          { text: 'Down for maintenance on Saturday' },
          { text: 'Back up' }
        ])

        // When it fails for one user, the others still get it
        const second = await createTestContractRegistration({ name: 'com.example/dashboard-identity' })
        const registeredSecond = await fetch(`${baseURL}/event`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'shelter-namespace-registration': 'dashboard-user-2' },
          body: second.serialized
        })
        assertEquals(registeredSecond.status, 200, await registeredSecond.text())
        await sbp('chelonia.db/set', `_private_serverMessages_${contractID}`, 'not JSON')
        const partly = await send('Down again')
        assertEquals(partly.status, 200)
        assertEquals(partly.body.failed, 1)
        assert(partly.body.users >= 1)
        assertEquals(JSON.parse(await sbp('chelonia.db/get', `_private_serverMessages_${second.contractID}`)), [{ text: 'Down again' }])
        await sbp('chelonia.db/delete', `_private_serverMessages_${contractID}`)
      })

      await t.step('anything else under /api is a 404', async () => {
        const paths = [
          '/api/nope',
          '/api/contracts/not-a-cid/manifest',
          // Looks like an ID, but doesn't parse as one
          `/api/contracts/z${'1'.repeat(51)}/manifest`
        ]
        for (const path of paths) {
          const res = await get(path, asAdmin())
          assertEquals(res.status, 404, path)
          assertEquals(await res.json(), { error: 'not-found' })
        }
      })
    } finally {
      await stop()
      await stopTestServer()
    }
  }
})

Deno.test({
  name: 'dashboard password from the environment',
  async fn () {
    // nconf parses environment values, so this one arrives as a number
    const { get, stop } = await startOnFreePort(12345678)
    try {
      const denied = await get('/dashboard/main')
      await denied.text()
      assertEquals(denied.status, 401)
      const allowed = await get('/dashboard/main', asAdmin('12345678'))
      await allowed.text()
      assertEquals(allowed.status, 200)
    } finally {
      await stop()
    }
  }
})

Deno.test({
  name: 'dashboard password with any characters',
  async fn (t: Deno.TestContext) {
    const password = 'pässwörd: with spaces'
    const { get, stop } = await startOnFreePort(password)
    const status = async (headers: Record<string, string>) => {
      const res = await get('/dashboard/main', headers)
      await res.text()
      return res.status
    }
    try {
      await t.step('the whole password counts, colons and all', async () => {
        assertEquals(await status(asAdmin(password)), 200)
        // At the same time, since each wrong one takes a while to answer
        const wrong = [
          // Same length, one letter off
          'Pässwörd: with spaces',
          'pässwörd',
          password + ' '
        ]
        assertEquals(await Promise.all(wrong.map((p) => status(asAdmin(p)))), [401, 401, 401])
      })

      await t.step('anything that isn\'t Basic auth is refused', async () => {
        const encoded = Buffer.from(password).toString('base64')
        const headers = [`Bearer ${encoded}`, `Basic ${encoded}`, 'Basic', 'Basic !!!', 'Basic ']
        const statuses = await Promise.all(headers.map((authorization) => status({ authorization })))
        assertEquals(statuses, headers.map(() => 401))
      })

      await t.step('a wrong password is answered late, a missing one at once', async () => {
        const timed = async (headers: Record<string, string>) => {
          const start = performance.now()
          assertEquals(await status(headers), 401)
          return performance.now() - start
        }
        // A timer can fire a millisecond or so early
        assert(await timed(asAdmin('wrong')) >= WRONG_PASSWORD_DELAY - 5)
        assert(await timed({}) < WRONG_PASSWORD_DELAY / 2)
      })
    } finally {
      await stop()
    }
  }
})
