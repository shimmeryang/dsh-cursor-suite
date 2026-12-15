/**
 * Access-fence coverage for the vision settings HTTP route.
 * Run: node --test lib/vision/settings-server.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSettingsServer, rejectionOf, SETTINGS_ROUTE } from './settings-server.js'

function mockResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(chunk = '') {
      this.body = String(chunk)
    },
  }
}

test('rejectionOf prefers requestRejection and maps admit rejections', () => {
  assert.equal(
    rejectionOf({ requestRejection: () => 401 }, { headers: {} }),
    401,
  )
  assert.equal(
    rejectionOf({ admit: () => ({ rejection: 403 }) }, { headers: {} }),
    403,
  )
  assert.equal(
    rejectionOf({ admit: () => ({ peer: { id: 'ok' } }) }, { headers: {} }),
    undefined,
  )
  assert.equal(
    rejectionOf(
      {
        requestRejection: () => {
          throw new Error('gate boom')
        },
      },
      { headers: {} },
    ),
    403,
  )
  assert.equal(rejectionOf(undefined, { headers: {} }), undefined)
})

test('createSettingsServer registers auth:required and refuses unadmitted calls', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cursor-suite-settings-'))
  const env = { ...process.env, DSH_HOME: home }
  /** @type {object | null} */
  let registered = null
  const webServer = {
    register(route) {
      registered = route
      return () => {
        registered = null
      }
    },
  }
  const connection = {
    requestRejection(request) {
      return request.headers?.authorization === 'Bearer ok' ? undefined : 401
    },
  }
  const server = createSettingsServer({
    ctx: { webServer, connection },
    defaults: { provider: '', model: '' },
    currentRoute: () => ({ provider: '', model: '', source: 'default' }),
    env,
  })
  assert.ok(server)
  assert.equal(server.route, SETTINGS_ROUTE)
  assert.equal(registered?.kind, 'exact')
  assert.equal(registered?.path, SETTINGS_ROUTE)
  assert.equal(registered?.auth, 'required')
  assert.equal(typeof registered?.handler, 'function')

  const denied = mockResponse()
  await registered.handler({ method: 'GET', headers: { accept: 'application/json' } }, denied)
  assert.equal(denied.statusCode, 401)
  assert.equal(denied.body, 'unauthorized')

  const allowed = mockResponse()
  await registered.handler(
    {
      method: 'GET',
      headers: { accept: 'application/json', authorization: 'Bearer ok' },
    },
    allowed,
  )
  assert.equal(allowed.statusCode, 200)
  assert.match(allowed.headers['content-type'], /application\/json/)
  const payload = JSON.parse(allowed.body)
  assert.equal(typeof payload.saved, 'object')

  server.dispose()
  rmSync(home, { recursive: true, force: true })
})

test('createSettingsServer refuses foreign Origin on POST even after admission', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cursor-suite-settings-'))
  const env = { ...process.env, DSH_HOME: home }
  /** @type {object | null} */
  let registered = null
  const server = createSettingsServer({
    ctx: {
      webServer: {
        register(route) {
          registered = route
          return () => {}
        },
      },
      connection: { requestRejection: () => undefined },
    },
    defaults: { provider: '', model: '' },
    env,
  })
  assert.ok(server)

  const chunks = [Buffer.from(JSON.stringify({ action: 'reset' }))]
  const request = {
    method: 'POST',
    headers: { origin: 'https://evil.example', host: '127.0.0.1:3921' },
    on(event, listener) {
      if (event === 'data') queueMicrotask(() => listener(chunks[0]))
      if (event === 'end') queueMicrotask(() => listener())
      return request
    },
  }
  const response = mockResponse()
  await registered.handler(request, response)
  assert.equal(response.statusCode, 403)
  assert.match(response.body, /设置面板/)

  server.dispose()
  rmSync(home, { recursive: true, force: true })
})

test('createSettingsServer unwraps a Cordis traceable connection proxy before calling admit', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cursor-suite-settings-'))
  const env = { ...process.env, DSH_HOME: home }
  /** @type {object | null} */
  let registered = null
  let calls = 0
  const rawConnection = {
    // Stand-in for HostConnectionService.admit: the real method touches a
    // private service that a plugin-fiber proxy cannot read (DSH 0.3).
    admit() {
      calls += 1
      return { peer: { id: 'owner' } }
    },
  }
  const traceable = new Proxy(rawConnection, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.original')) return target
      return Reflect.get(target, prop, receiver)
    },
  })
  const server = createSettingsServer({
    ctx: {
      webServer: {
        register(route) {
          registered = route
          return () => {}
        },
      },
      // Truthiness of this service comes through the proxy; only the raw target admits.
      connection: traceable,
    },
    defaults: { provider: '', model: '' },
    currentRoute: () => ({ provider: '', model: '', source: 'default' }),
    env,
  })
  assert.ok(server)
  const response = mockResponse()
  await registered.handler({ method: 'GET', headers: { accept: 'application/json' } }, response)
  assert.equal(calls, 1)
  assert.equal(response.statusCode, 200)
  assert.match(response.headers['content-type'], /application\/json/)
  server.dispose()
  rmSync(home, { recursive: true, force: true })
})
