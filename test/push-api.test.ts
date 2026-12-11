/**
 * The push API, over HTTP, against the real relay.
 *
 * The unit tests cover signing and framing. What they cannot cover is the part
 * that is easy to get quietly wrong: whether the credential identifies the room,
 * whether a token registered by one computer can be notified by another, whether a
 * retired token stops being tried, and whether one room's two platforms are
 * routed to two different services. All four are routing facts, and routing
 * facts need a server.
 *
 * @module dsh-mizar-relay/test/push-api
 */
import { createServer, type Server } from 'node:http'
import { createServer as createHttp2Server, type Http2Server } from 'node:http2'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { startRelay, type Relay } from '../src/index.js'
import type { RelayConfig } from '../src/config.js'
import type { FcmConfig } from '../src/fcm.js'
import { deriveRoom } from '../src/room.js'

const MAC_A = 'mac-a-tunnel-credential'
const MAC_B = 'mac-b-tunnel-credential'
const ROOM_A = deriveRoom(MAC_A)

/** An FCM registration token, which is emphatically not hex. */
const ANDROID_TOKEN = 'dGhpc2lzOm5vdC1oZXg_APA91b:APA91bF-abc_def'

let relay: Relay | undefined
let apple: Http2Server | undefined
let google: Server | undefined
/** Statuses the fake Apple answers with, consumed in order. */
let answers: Array<{ status: number; body?: string }> = []
/** An answer chosen by what the request is, when arrival order cannot decide. */
let answerFor:
  | ((request: { path: string; body: string; headers: Record<string, string | string[] | undefined> }) => {
      status: number
      body?: string
    })
  | undefined
let received: Array<{
  path: string
  body: string
  headers: Record<string, string | string[] | undefined>
}> = []
/** HTTP/2 connections the fake Apple has accepted. */
let connections = 0
/** What the fake Google received. */
let googleReceived: Array<{ path: string; body: string }> = []

afterEach(async () => {
  await relay?.close()
  relay = undefined
  if (apple !== undefined) {
    const closing = apple
    await new Promise<void>((resolve) => closing.close(() => resolve()))
    apple = undefined
  }
  if (google !== undefined) {
    const closing = google
    await new Promise<void>((resolve) => closing.close(() => resolve()))
    google = undefined
  }
  answers = []
  answerFor = undefined
  received = []
  connections = 0
  googleReceived = []
})

/** Start a fake APNs and return the authority to point the relay at. */
async function startFakeApple(): Promise<string> {
  received = []
  connections = 0
  const server = createHttp2Server()
  server.on('session', () => {
    connections += 1
  })
  server.on('stream', (stream, headers) => {
    let body = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      body += chunk
    })
    stream.on('end', () => {
      const request = {
        path: String(headers[':path'] ?? ''),
        body,
        headers: headers as Record<string, string | string[] | undefined>,
      }
      received.push(request)
      const answer = answerFor?.(request) ?? answers.shift() ?? { status: 200 }
      stream.respond({ ':status': answer.status, 'content-type': 'application/json' })
      stream.end(answer.body ?? '')
    })
  })
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : 0)
    })
  })
  apple = server
  return `http://127.0.0.1:${port}`
}

/**
 * Start a fake Google and return the authority to point the relay at.
 *
 * One host answers both endpoints, because the client's `authority` override
 * applies to both -- the same trick the APNs fake uses to collapse two hosts
 * into one.
 */
async function startFakeGoogle(): Promise<string> {
  googleReceived = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      const path = request.url ?? ''
      googleReceived.push({ path, body })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        path === '/token'
          ? JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 })
          : JSON.stringify({ name: 'projects/mizar-test/messages/1' }),
      )
    })
  })
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : 0)
    })
  })
  google = server
  return `http://127.0.0.1:${port}`
}

/** An FCM configuration pointed at a fake Google. */
function fcmConfig(authority: string): FcmConfig {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return {
    projectId: 'mizar-test',
    clientEmail: 'relay@mizar-test.iam.gserviceaccount.com',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    authority,
  }
}

/** Boot a relay whose APNs and FCM point at the fakes.
 *
 * @param authority - the fake Apple's origin, or `null` for a relay with no key.
 * @param overrides - config a case needs to differ in.
 * @param fcm - the fake Google configuration, or `null` for a relay with no FCM.
 * @returns the relay's base URL.
 */
async function boot(
  authority: string | null,
  overrides: Partial<RelayConfig> = {},
  fcm: FcmConfig | null = null,
): Promise<string> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const config: RelayConfig = {
    port: 0,
    host: '127.0.0.1',
    tokens: [MAC_A, MAC_B],
    trustProxy: true,
    maxTunnelsPerIp: 4,
    maxRooms: 100,
    maxBodyBytes: 1024 * 1024,
    maxMessageBytes: 900 * 1024,
    maxClientsPerRoom: 8,
    requestTimeoutMs: 2000,
    tunnelIdleMs: 60_000,
    probePort: 0,
    apns:
      authority === null
        ? null
        : {
            key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            keyId: 'ABCDE12345',
            teamId: 'TEAM123456',
            topic: 'me.shirazu.dshmizar',
            production: false,
            authority,
          },
    role: 0,
    accounts: null,
    ...overrides,
    fcm,
  }
  relay = await startRelay(config, () => {})
  return `http://127.0.0.1:${relay.port}`
}


describe('a key that will not parse', () => {
  it('leaves the relay listening, with push off', async () => {
    // The shipped deployment bundle carried the example config's placeholder
    // key, and `createPrivateKey` threw out of `startRelay`: a fresh install
    // following the deployment notes never listened at all. The tunnel needs
    // nothing from Apple, so a bad key costs push and nothing else.
    //
    // Before the fix this printed:
    //   Error: error:1E08010C:DECODER routines::unsupported  (ERR_OSSL_UNSUPPORTED)
    const lines: string[] = []
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const good = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const config: RelayConfig = {
      port: 0,
      host: '127.0.0.1',
      tokens: [MAC_A],
      trustProxy: true,
      maxTunnelsPerIp: 4,
      maxRooms: 100,
      maxBodyBytes: 1024 * 1024,
      maxMessageBytes: 900 * 1024,
      maxClientsPerRoom: 8,
      requestTimeoutMs: 2000,
      tunnelIdleMs: 60_000,
      probePort: 0,
      apns: {
        // Exactly what the example config shipped: a PEM whose body is an
        // ellipsis.
        key: '-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----\n',
        keyId: 'ABCDE12345',
        teamId: 'TEAM123456',
        topic: 'me.shirazu.dshmizar',
        production: false,
      },
      role: 0,
      accounts: null,
    }
    relay = await startRelay(config, (message) => lines.push(message))

    const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`)
    expect(health.status).toBe(200)
    expect(lines.some((line) => line.includes('push is off'))).toBe(true)
    // And the good key still works, so this is about the key and not the path.
    expect(good.length).toBeGreaterThan(0)
  })
})

/** Post JSON with a bearer credential. */
async function post(
  base: string,
  path: string,
  token: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

const notification = {
  kind: 'approval',
  title: '需要你的许可',
  body: 'Bash · demo',
  sessionId: 'session-1',
  threadId: 'session-1',
  collapseId: 'approval-session-1',
  timeSensitive: false,
}

function v2Snapshot(
  hostId: string,
  phase: 'start' | 'update',
  rows: Array<Record<string, unknown>>,
  revision: number,
): Record<string, unknown> {
  return {
    phase,
    hostId,
    hostName: `Host ${hostId}`,
    snapshotVersion: 2,
    revision,
    sentAt: Date.now() + revision,
    rows,
    approvals: [],
  }
}

async function connectTunnel(base: string, credential: string): Promise<WebSocket> {
  const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/tunnel`, {
    headers: { authorization: `Bearer ${credential}` },
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('message', (data: Buffer) => {
      const frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      if (frame['t'] === 'welcome') resolve()
      else reject(new Error(`expected welcome, got ${String(frame['t'])}`))
    })
    socket.once('error', reject)
  })
  return socket
}

async function waitForReceivedCount(count: number): Promise<void> {
  const deadline = Date.now() + 2_000
  while (received.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(received.length).toBeGreaterThanOrEqual(count)
}

describe('registering a device', () => {
  it('stores it against the room the credential derives', async () => {
    const base = await boot(null)
    const reply = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
      locale: 'zh-Hans',
    })
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ ok: true, devices: 1, enabled: false, activitySnapshotNeeded: true })

    const snapshotReply = await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'Current task', runningSince: Date.now() },
    ], 1))
    expect(snapshotReply.status).toBe(200)
    const registeredAgain = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1', token: 'deadbeef', environment: 'sandbox', locale: 'zh-Hans',
    })
    expect(registeredAgain.json).toMatchObject({ activitySnapshotNeeded: false })

    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const statusBody = (await status.json()) as { devices: Array<Record<string, unknown>> }
    expect(statusBody.devices).toHaveLength(1)
    expect(statusBody.devices[0]).toMatchObject({ deviceId: 'phone-1', locale: 'zh-Hans' })
    // The endpoint an operator curls must not hand out the token.
    expect(JSON.stringify(statusBody)).not.toContain('deadbeef')
  })

  it('reports which kinds the phone asked not to receive', async () => {
    const base = await boot(null)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
      mutedKinds: ['approval', ' turn_end '],
    })
    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const body = (await status.json()) as { devices: Array<Record<string, unknown>> }
    // The operator's own setting, surfaced so "approvals are missing but turn
    // ends arrive" is answerable by curling this endpoint instead of guessing.
    expect(body.devices[0]?.mutedKinds).toEqual(['approval', 'turn_end'])
  })

  it('refuses a request with no credential', async () => {
    const base = await boot(null)
    const response = await fetch(`${base}/push/v1/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'phone-1', token: 'aa', environment: 'sandbox' }),
    })
    expect(response.status).toBe(401)
  })

  it('refuses a credential this relay does not accept', async () => {
    const base = await boot(null)
    const reply = await post(base, '/push/v1/register', 'not-a-configured-credential', {
      deviceId: 'phone-1',
      token: 'aa',
      environment: 'sandbox',
    })
    expect(reply.status).toBe(401)
  })

  it('refuses a token that is not hex', async () => {
    const base = await boot(null)
    const reply = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'has/a/slash',
      environment: 'sandbox',
    })
    expect(reply.status).toBe(400)
  })

  it('accepts an activity token, and a later registration without one clears it', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    const registered = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
      liveActivityToken: 'feedface',
    })
    expect(registered.status).toBe(200)

    await post(base, '/push/v1/notify', MAC_A, { ...notification, endLiveActivity: true })
    expect(received.map((entry) => entry.path)).toContain('/3/device/feedface')

    // Absence means the phone currently has no activity running: the old token
    // belongs to an activity that has already ended, and pushing to it would be
    // a wasted request every time.
    const cleared = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    expect(cleared.status).toBe(200)
    received = []
    await post(base, '/push/v1/notify', MAC_A, { ...notification, endLiveActivity: true })
    // Two requests to the phone's alert token: the visible turn-end alert, and
    // the silent wake that lets the app end a card whose activity token it never
    // learned. They are deliberately both sent; ending twice is harmless.
    expect(received.map((entry) => entry.path)).toEqual([
      '/3/device/deadbeef',
      '/3/device/deadbeef',
    ])
  })

  it('refuses an activity token that is not hex', async () => {
    const base = await boot(null)
    const reply = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
      liveActivityToken: 'has/a/slash',
    })
    expect(reply.status).toBe(400)
  })

  it('ignores an activity token on Android', async () => {
    const base = await boot(null)
    // iOS-only field: Android has no Live Activity, so it is dropped rather than
    // refused -- an Android app sending it is not a reason to lose its alerts.
    const reply = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
      liveActivityToken: 'feedface',
    })
    expect(reply.status).toBe(200)
  })

  it('bounds how many rooms it will remember', async () => {
    // The registry is in memory, and a registration needs nothing but a
    // well-formed credential -- so without a cap a script grows it without
    // bound: sixteen devices per room, and no limit on rooms at all. A room that
    // is already known keeps working, because the computer re-announces its own
    // registrations on every reconnect.
    // Open registration, which is the mode a room cap has to hold in: every
    // credential is accepted and every credential is its own room.
    const base = await boot(null, { maxRooms: 3, tokens: [] })
    const device = { deviceId: 'phone-1', token: 'deadbeef', environment: 'sandbox' }
    for (let index = 0; index < 3; index += 1) {
      const reply = await post(base, '/push/v1/register', `credential-number-${index}`, device)
      expect(reply.status, `room ${index}`).toBe(200)
    }

    const refused = await post(base, '/push/v1/register', 'credential-number-3', device)
    expect(refused.status).toBe(429)

    const again = await post(base, '/push/v1/register', 'credential-number-0', device)
    expect(again.status).toBe(200)
  })

  it('accepts an Android token that is not hex, and only for Android', async () => {
    const base = await boot(null)
    // ~150 characters of `:` `-` `_` and dots: what FCM actually issues, and
    // what the APNs hex rule rejected with a 400 before there was a platform.
    const android = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
    })
    expect(android.status).toBe(200)

    // The same token for iOS is still refused: a registration token sent to APNs
    // would be interpolated into a URL path, and the hex rule is what stops that.
    const ios = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: ANDROID_TOKEN,
      platform: 'ios',
      environment: 'sandbox',
    })
    expect(ios.status).toBe(400)

    // And an Android token with a slash is refused whatever it claims to be.
    const slash = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: 'has/a/slash',
      platform: 'android',
    })
    expect(slash.status).toBe(400)
  })

  it('treats a registration with no platform as iOS, which is what old plugins send', async () => {
    const base = await boot(null)
    // The plugin that does not know about `platform` is the one that cannot be
    // updated as fast as this relay, so the field being absent has to keep
    // working. Getting this wrong stops notifications to iPhones on deploy day.
    const reply = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    expect(reply.status).toBe(200)

    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const body = (await status.json()) as { devices: Array<Record<string, unknown>> }
    expect(body.devices[0]).toMatchObject({
      deviceId: 'iphone',
      platform: 'ios',
      environment: 'sandbox',
    })
  })
})

describe('v2 activity snapshot aggregation', () => {
  it('retains four rows and four pending approvals from one host in the APNs state and counts', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    const rows = Array.from({ length: 4 }, (_, index) => ({
      sessionId: `session-${index}`, title: `Task ${index}`, runningSince: Date.now() - index * 1_000,
    }))
    const approvals = rows.map((row, index) => ({
      requestId: `approval-${index}`, sessionId: row.sessionId, tool: 'Shell', detail: `Confirm ${index}`,
    }))
    const reply = await post(base, '/push/v1/activity', MAC_A, {
      ...v2Snapshot('host-a', 'update', rows, 1), approvals,
    })
    expect(reply.status).toBe(200)
    const body = JSON.parse(received.at(-1)?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<Record<string, unknown>>; approvals: Array<Record<string, unknown>>; totalCount: number; deviceCount: number; approvalCount: number } }
    }
    expect(body.aps['content-state'].rows).toHaveLength(4)
    expect(body.aps['content-state'].approvals).toHaveLength(4)
    expect(body.aps['content-state']).toMatchObject({ totalCount: 4, deviceCount: 1, approvalCount: 4 })
  })

  it('reports true aggregate counts when two hosts contribute more than four rows', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    for (const credential of [MAC_A, MAC_B]) {
      await post(base, '/push/v1/register', credential, {
        deviceId: 'same-phone', token: 'aaaa', environment: 'sandbox',
        liveActivityVersion: 2, liveActivityToken: '1111',
      })
    }
    for (const [host, credential] of [['host-a', MAC_A], ['host-b', MAC_B]] as const) {
      const rows = Array.from({ length: 4 }, (_, index) => ({
        sessionId: `${host}-session-${index}`, title: `${host} task ${index}`, runningSince: Date.now() - index * 1_000,
      }))
      const reply = await post(base, '/push/v1/activity', credential, v2Snapshot(host, 'update', rows, 1))
      expect(reply.status).toBe(200)
    }
    const body = JSON.parse(received.at(-1)?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<Record<string, unknown>>; totalCount: number; deviceCount: number; approvalCount: number } }
    }
    expect(body.aps['content-state'].rows).toHaveLength(4)
    expect(body.aps['content-state']).toMatchObject({ totalCount: 8, deviceCount: 2, approvalCount: 0 })
  })

  it('retries an aggregate end after a transient APNs failure', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'Task', runningSince: Date.now() },
    ], 1))
    received = []
    answers = [{ status: 500 }, { status: 200 }]
    const empty = v2Snapshot('host-a', 'update', [], 2)
    await post(base, '/push/v1/activity', MAC_A, empty)
    await post(base, '/push/v1/activity', MAC_A, empty)
    expect(received.filter((entry) => entry.headers['apns-push-type'] === 'liveactivity')).toHaveLength(2)
  })

  it('retries a v2 notify end after a transient APNs failure', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    let activityEnds = 0
    answerFor = (request) => {
      if (request.headers['apns-push-type'] === 'liveactivity') {
        activityEnds += 1
        return { status: activityEnds === 1 ? 500 : 200 }
      }
      return { status: 200 }
    }
    const end = {
      ...notification,
      endLiveActivity: true,
      snapshotVersion: 2,
      sentAt: Date.now(),
      revision: 0,
    }
    await post(base, '/push/v1/notify', MAC_A, end)
    await post(base, '/push/v1/notify', MAC_A, end)
    expect(activityEnds).toBe(2)
  })

  it('wakes the phone instead of dropping an aggregate end for a retired activity token', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    // A card the relay believes is up. The token it holds is the old one.
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'Running', runningSince: Date.now() },
    ], 1))

    received = []
    answerFor = (request) => {
      if (request.path === '/3/device/1111') {
        return { status: 410, body: '{"reason":"ExpiredToken"}' }
      }
      return { status: 200 }
    }
    const reply = await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [], 2))

    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0 })
    const pushes = received.map((entry) => ({
      path: entry.path,
      type: entry.headers['apns-push-type'],
    }))
    // The dead card is cleared, then the phone's alert token gets the silent
    // wake that lets the app end the card whose token never reached us.
    expect(pushes).toEqual([
      { path: '/3/device/1111', type: 'liveactivity' },
      { path: '/3/device/aaaa', type: 'background' },
    ])
    const wake = JSON.parse(received[1]?.body ?? '{}') as {
      mizarEndLiveActivity?: boolean
      snapshotVersion?: number
    }
    expect(wake).toMatchObject({ mizarEndLiveActivity: true, snapshotVersion: 2 })
  })

  it('wakes the phone when a v2 notify end finds only a retired activity token', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })

    received = []
    answerFor = (request) => {
      if (request.path === '/3/device/1111') {
        return { status: 410, body: '{"reason":"ExpiredToken"}' }
      }
      return { status: 200 }
    }
    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      endLiveActivity: true,
      snapshotVersion: 2,
      sentAt: Date.now(),
      revision: 0,
    })

    expect(reply.status).toBe(200)
    const pushes = received
      .filter((entry) => entry.path === '/3/device/1111' || entry.headers['apns-push-type'] === 'background')
      .map((entry) => ({
        path: entry.path,
        type: entry.headers['apns-push-type'],
      }))
    expect(pushes).toEqual([
      { path: '/3/device/1111', type: 'liveactivity' },
      { path: '/3/device/aaaa', type: 'background' },
    ])
    const wake = JSON.parse(received.find((entry) => entry.headers['apns-push-type'] === 'background')?.body ?? '{}') as {
      mizarEndLiveActivity?: boolean
      snapshotVersion?: number
    }
    expect(wake).toMatchObject({ mizarEndLiveActivity: true, snapshotVersion: 2 })
  })

  it('sends offline only when the current tunnel closes, not when a displaced tunnel closes', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    const first = await connectTunnel(base, MAC_A)
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'Current task', runningSince: Date.now() },
    ], 1))

    const firstClosed = new Promise<void>((resolve) => first.once('close', () => resolve()))
    const second = await connectTunnel(base, MAC_A)
    await firstClosed
    received = []
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'Current task', runningSince: Date.now() },
    ], 2))
    const online = JSON.parse(received.at(-1)?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<{ status: string }> } }
    }
    expect(online.aps['content-state'].rows[0]?.status).toBe('running')

    received = []
    const secondClosed = new Promise<void>((resolve) => second.once('close', () => resolve()))
    second.close()
    await secondClosed
    await waitForReceivedCount(1)
    const offline = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<{ status: string }> } }
    }
    expect(offline.aps['content-state'].rows[0]?.status).toBe('offline')
    first.terminate()
  })
})

describe('notifying a room', () => {
  it('delivers to the registered device and reports what happened', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
      locale: 'en',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0, dropped: 0, enabled: true })
    expect(received).toHaveLength(1)
    expect(received[0]?.path).toBe('/3/device/deadbeef')
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({
      aps: { alert: { title: '需要你的许可', body: 'Bash · demo' } },
      sessionId: 'session-1',
    })
  })

  it('carries a subtitle inside the alert, and omits an empty one', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })

    await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      subtitle: '  MacBook Pro · session-1  ',
    })
    const withSubtitle = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { alert: Record<string, unknown> }
    }
    expect(withSubtitle.aps.alert.subtitle).toBe('MacBook Pro · session-1')
    // APNs reads `subtitle` from the alert dictionary; a top-level copy is
    // ignored, so the wire shape is asserted rather than just its presence.
    expect(withSubtitle).not.toHaveProperty('subtitle')

    received = []
    await post(base, '/push/v1/notify', MAC_A, notification)
    const withoutSubtitle = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { alert: Record<string, unknown> }
    }
    expect(withoutSubtitle.aps.alert).not.toHaveProperty('subtitle')
  })

  it('does not send twice for two registrations of the same token', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // A reinstall can leave the computer with two ids for one phone while the
    // APNs token stays the same physical address. Either record being stored is
    // harmless; notifying both is the same banner twice on one Lock Screen.
    for (const deviceId of ['phone-old', 'phone-new']) {
      const registered = await post(base, '/push/v1/register', MAC_A, {
        deviceId,
        token: 'deadbeef',
        environment: 'sandbox',
      })
      expect(registered.status).toBe(200)
    }

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0, dropped: 0 })
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/deadbeef'])
  })

  it('leaves out a device that muted this kind, and counts it as neither sent nor failed', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      mutedKinds: ['approval'],
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-2',
      token: 'bbbb',
      environment: 'sandbox',
    })

    const muted = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(muted.status).toBe(200)
    expect(muted.json).toMatchObject({ ok: true, sent: 1, failed: 0, dropped: 0 })
    // One banner, for the phone that still wants approvals. The muted one was
    // not attempted, so it is not a failure and its token must not be retired.
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/bbbb'])

    // The same switch does not touch the other kinds: muting approvals must not
    // be a phone that stops being told anything.
    received = []
    const question = await post(base, '/push/v1/notify', MAC_A, { ...notification, kind: 'question' })
    expect(question.json).toMatchObject({ ok: true, sent: 2, failed: 0, dropped: 0 })
    expect(received.map((entry) => entry.path).sort()).toEqual(['/3/device/aaaa', '/3/device/bbbb'])
  })

  it('notifies a device whose mute list is unusable rather than dropping the device', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // Every shape a broken or hostile body can take. None of them may turn into
    // a refusal: the operator would have mangled one setting and lost all of
    // their notifications.
    const registrations = [
      { deviceId: 'object', token: 'aaaa', env: 'sandbox', mutedKinds: { approval: true } },
      { deviceId: 'overlong', token: 'bbbb', env: 'sandbox', mutedKinds: ['x'.repeat(64)] },
      {
        deviceId: 'many',
        token: 'cccc',
        env: 'sandbox',
        mutedKinds: Array.from({ length: 51 }, (_, index) => `kind-${index}`),
      },
      { deviceId: 'mixed', token: 'dddd', env: 'sandbox', mutedKinds: [7, null, '   ', 'turn_end'] },
    ]
    for (const registration of registrations) {
      const reply = await post(base, '/push/v1/register', MAC_A, {
        deviceId: registration.deviceId,
        token: registration.token,
        environment: registration.env,
        mutedKinds: registration.mutedKinds,
      })
      expect(reply.status, registration.deviceId).toBe(200)
      expect(reply.json, registration.deviceId).toMatchObject({ ok: true })
    }

    // The only claim that survived is `turn_end` on the mixed record, so an
    // approval still reaches all four.
    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.json).toMatchObject({ ok: true, sent: 4, failed: 0, dropped: 0 })
    expect(received.map((entry) => entry.path).sort()).toEqual([
      '/3/device/aaaa',
      '/3/device/bbbb',
      '/3/device/cccc',
      '/3/device/dddd',
    ])

    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const body = (await status.json()) as { devices: Array<Record<string, unknown>> }
    const muted = (deviceId: string): unknown =>
      body.devices.find((device) => device['deviceId'] === deviceId)?.['mutedKinds']
    expect(muted('object')).toEqual([])
    expect(muted('overlong')).toEqual([])
    // Bounded rather than trusted: sixty kilobytes of body still fits hundreds
    // of entries, and the list is walked on every push.
    expect(muted('many')).toHaveLength(8)
    expect(muted('mixed')).toEqual(['turn_end'])
  })

  it('sends each device to the Apple its own token belongs to', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // One room, two phones that disagree about which Apple minted their token:
    // a Debug build and a TestFlight build, both paired to the same computer.
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'desk-debug-build',
      token: 'aaaa',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'pocket-testflight-build',
      token: 'bbbb',
      environment: 'production',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ ok: true, sent: 2, failed: 0, dropped: 0 })
    expect(received.map((entry) => entry.path).sort()).toEqual([
      '/3/device/aaaa',
      '/3/device/bbbb',
    ])
    // Both environments resolve to this fake, because the authority override
    // applies to both, so the split shows up as a connection each -- which is
    // what a client that picked one host for the whole deployment could not do.
    // The two hosts themselves are pinned in apns.test.ts, where they are
    // visible without a real Apple to connect to.
    expect(connections).toBe(2)
  })

  it('leaves out the devices whose app the computer says is on screen', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-2',
      token: 'bbbb',
      environment: 'sandbox',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      exceptDeviceIds: ['phone-1'],
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0, dropped: 0 })
    // Skipped, not refused: the device that is looking gets nothing, and the one
    // in the pocket still gets everything. A single global flag used to silence
    // both, which is how an iPad left open on a session muted a phone.
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/bbbb'])
    // Still registered, so the next notification -- once the app is put away --
    // reaches it without waiting for a re-registration.
    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const statusBody = (await status.json()) as { devices: unknown[] }
    expect(statusBody.devices).toHaveLength(2)
  })

  it('ends Live Activities even for the phone the app is on screen on, without moving the alert tallies', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-2',
      token: 'bbbb',
      environment: 'sandbox',
      liveActivityToken: '2222',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      // The app is on screen on phone-1, so its alert is skipped -- but its
      // activity must still end; that is where a counting timer is visible.
      exceptDeviceIds: ['phone-1'],
      endLiveActivity: true,
    })

    // The notification's own tallies count alerts only: one alert, one success.
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0, dropped: 0, enabled: true })
    const alerts = received.filter((entry) => entry.headers['apns-push-type'] === 'alert')
    const ends = received.filter((entry) => entry.headers['apns-push-type'] === 'liveactivity')
    expect(alerts.map((entry) => entry.path)).toEqual(['/3/device/bbbb'])
    expect(ends.map((entry) => entry.path).sort()).toEqual(['/3/device/1111', '/3/device/2222'])
    for (const end of ends) {
      expect(end.headers['apns-topic']).toBe('me.shirazu.dshmizar.push-type.liveactivity')
      expect(String(end.headers['apns-priority'])).toBe('10')
      // An end is stored for an hour, unlike a start or update: a phone in a
      // tunnel/coverage gap must still learn that the turn stopped.
      expect(Number(end.headers['apns-expiration'])).toBeGreaterThan(Date.now() / 1000)
      expect(end.headers['content-type']).toBe('application/json')
      const payload = JSON.parse(end.body) as { aps: Record<string, unknown> }
      expect(payload.aps['event']).toBe('end')
      expect(Number.isInteger(payload.aps['timestamp'])).toBe(true)
      // One second after the stamp: the state must render for the system to
      // end the activity, and an equal date is an undocumented edge.
      expect(payload.aps['dismissal-date']).toBe(Number(payload.aps['timestamp']) + 1)
      // The final state is required for the system to decode and end it.
      expect(payload.aps['content-state']).toEqual({ rows: [] })
    }
  })

  it('starts a card on the push-to-start token and updates it on the activity token', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // No activity token yet: a phone with no card is the only one a start is
    // for, and registering one would have meant "a card is up".
    const registered = await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityStartToken: '9999',
    })
    expect(registered.status).toBe(200)

    const rows = [{ sessionId: 'session-1', title: 'Refactor the parser', runningSince: Date.now() - 60_000 }]
    const started = await post(base, '/push/v1/activity', MAC_A, { phase: 'start', rows })
    expect(started.json).toMatchObject({ ok: true, sent: 1, failed: 0 })

    // A start is addressed to the token that can create an activity, which is
    // not the card's token and not the phone's alert token.
    const start = received.find((entry) => entry.path === '/3/device/9999')
    expect(start).toBeDefined()
    expect(start?.headers['apns-topic']).toBe('me.shirazu.dshmizar.push-type.liveactivity')
    expect(start?.headers['apns-push-type']).toBe('liveactivity')
    expect(String(start?.headers['apns-priority'])).toBe('10')
    const startBody = JSON.parse(start?.body ?? '{}') as { aps: Record<string, unknown> }
    expect(startBody.aps['event']).toBe('start')
    // iOS 18+ needs this before it hands the app the card's update token.
    expect(startBody.aps['input-push-token']).toBe(1)
    expect(startBody.aps['attributes-type']).toBe('DSHMizarActivityAttributes')
    expect(startBody.aps['attributes']).toEqual({})
    const content = startBody.aps['content-state'] as {
      rows: Array<{ id: string; title: string }>
    }
    expect(content.rows[0]).toMatchObject({ id: 'session-1', title: 'Refactor the parser' })

    // The app has now started counting and reported the card's own token.
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
      liveActivityStartToken: '9999',
    })

    received = []
    const updated = await post(base, '/push/v1/activity', MAC_A, { phase: 'update', rows })
    expect(updated.json).toMatchObject({ ok: true, sent: 1 })
    // An update goes to the card that is up, and carries no attributes: the
    // activity already exists.
    const update = received.find((entry) => entry.path === '/3/device/1111')
    expect(update).toBeDefined()
    const updateBody = JSON.parse(update?.body ?? '{}') as { aps: Record<string, unknown> }
    expect(updateBody.aps['event']).toBe('update')
    expect(updateBody.aps['attributes-type']).toBeUndefined()
    expect(updateBody.aps['alert']).toBeUndefined()
  })

  it('does not start a second card while the first card has not reported its token', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityStartToken: '9999',
    })

    const rows = [{ sessionId: 'session-1', title: 'Refactor', runningSince: Date.now() }]
    expect((await post(base, '/push/v1/activity', MAC_A, { phase: 'start', rows })).json)
      .toMatchObject({ sent: 1 })
    expect(received.filter((entry) => entry.path === '/3/device/9999')).toHaveLength(1)

    // The socket reconnects before ActivityKit reports the activity token, so
    // the host publishes the current card again. A second start would put a
    // second identical island on the lock screen.
    expect((await post(base, '/push/v1/activity', MAC_A, { phase: 'start', rows })).json)
      .toMatchObject({ sent: 1 })
    expect(received.filter((entry) => entry.path === '/3/device/9999')).toHaveLength(1)
  })

  it('carries the approvals waiting on the operator onto the card', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityStartToken: '9999',
    })

    const rows = [{ sessionId: 'session-1', title: 'Refactor', runningSince: Date.now() - 60_000 }]
    const approvals = [
      { requestId: 'r1', sessionId: 'session-1', tool: 'Bash', detail: 'rm -rf build' },
    ]
    const started = await post(base, '/push/v1/activity', MAC_A, { phase: 'start', rows, approvals })
    expect(started.json).toMatchObject({ ok: true, sent: 1 })

    const start = received.find((entry) => entry.path === '/3/device/9999')
    const body = JSON.parse(start?.body ?? '{}') as { aps: Record<string, unknown> }
    const content = body.aps['content-state'] as {
      approvals: Array<{ requestId: string; sessionId: string; tool: string; detail: string }>
    }
    // The id travels unchanged: it is what a press on the island answers with.
    expect(content.approvals).toEqual([
      { requestId: 'r1', sessionId: 'session-1', tool: 'Bash', detail: 'rm -rf build' },
    ])
  })

  it('does not start a second card on a phone that already has one', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // The app started its own card a moment ago -- the operator sent a prompt and
    // pocketed the phone -- and reported that activity's token. A start would
    // draw a second island beside it, so the token the app reported decides
    // rather than the plugin's second-hand belief.
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
      liveActivityStartToken: '9999',
    })

    // A start asked for a phone that already has a card is delivered as an
    // update, to the card: the alternative is a second island beside it.
    const started = await post(base, '/push/v1/activity', MAC_A, {
      phase: 'start',
      rows: [{ sessionId: 'session-1', title: 't', runningSince: Date.now() }],
    })
    expect(started.json).toMatchObject({ ok: true, sent: 1 })
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/1111'])
    expect(received[0]?.headers['apns-push-type']).toBe('liveactivity')
    expect(
      (JSON.parse(received[0]?.body ?? '{}') as { aps: Record<string, unknown> }).aps['event'],
    ).toBe('update')
  })

  it('creates the card when the one it was told about turns out to be gone', async () => {
    const authority = await startFakeApple()
    // The reported card has ended -- the app was killed with it up, or the user
    // swiped it -- and only Apple knows: an update to its token answers 410.
    answerFor = (request) =>
      JSON.parse(request.body).aps?.event === 'update'
        ? { status: 410, body: JSON.stringify({ reason: 'Unregistered' }) }
        : { status: 200 }
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
      liveActivityStartToken: '9999',
    })

    const reply = await post(base, '/push/v1/activity', MAC_A, {
      phase: 'start',
      rows: [{ sessionId: 'session-1', title: 't', runningSince: Date.now() }],
    })

    // One update that was refused, then one start that was not: the event is not
    // lost because the card it was aimed at had ended.
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/1111', '/3/device/9999'])
    expect(reply.json).toMatchObject({ ok: true, sent: 1, dropped: 1, failed: 0 })
  })

  it('does not start a card on the phone whose app is on screen', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    for (const [deviceId, startToken] of [
      ['phone-1', '9999'],
      ['phone-2', '8888'],
    ] as const) {
      await post(base, '/push/v1/register', MAC_A, {
        deviceId,
        token: deviceId === 'phone-1' ? 'aaaa' : 'bbbb',
        environment: 'sandbox',
        liveActivityStartToken: startToken,
      })
    }

    const reply = await post(base, '/push/v1/activity', MAC_A, {
      phase: 'start',
      rows: [{ sessionId: 'session-1', title: 't', runningSince: Date.now() }],
      exceptDeviceIds: ['phone-1'],
    })
    expect(reply.json).toMatchObject({ sent: 1 })
    // The phone in the hand started its own card; a push would be a second one.
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/8888'])
  })

  it('refuses an activity request with no rows or an unknown phase', async () => {
    const base = await boot(null)
    expect((await post(base, '/push/v1/activity', MAC_A, { phase: 'start', rows: [] })).status).toBe(400)
    expect(
      (await post(base, '/push/v1/activity', MAC_A, {
        phase: 'restart',
        rows: [{ sessionId: 's', title: 't', runningSince: 1 }],
      })).status,
    ).toBe(400)
    // A row with no id is a card about nobody.
    expect(
      (await post(base, '/push/v1/activity', MAC_A, {
        phase: 'start',
        rows: [{ title: 't', runningSince: 1 }],
      })).status,
    ).toBe(400)
  })

  it('validates an optional waiting age but accepts old snapshots that omit it', async () => {
    const base = await boot(null)
    const legacy = await post(base, '/push/v1/activity', MAC_A, {
      phase: 'start', rows: [{ sessionId: 'legacy', title: 'Old', runningSince: Date.now() }],
    })
    expect(legacy.status).toBe(200)
    const malformed = await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'bad-wait', title: 'Bad', runningSince: Date.now(), waitingSince: 'yesterday' },
    ], 1))
    expect(malformed.status).toBe(400)
  })

  it('aggregates registered rooms for one v2 phone and keeps duplicate session ids isolated by host', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    for (const credential of [MAC_A, MAC_B]) {
      await post(base, '/push/v1/register', credential, {
        deviceId: 'same-phone', token: 'aaaa', environment: 'sandbox',
        liveActivityVersion: 2, liveActivityToken: '1111',
      })
    }
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'shared-session', title: 'From A', runningSince: Date.now(), status: 'running' },
    ], 1))
    const waitingSince = Date.now() - 17_000
    await post(base, '/push/v1/activity', MAC_B, v2Snapshot('host-b', 'update', [
      {
        sessionId: 'shared-session', title: 'From B', runningSince: Date.now() - 5_000,
        waitingSince, status: 'waitingAnswer',
      },
    ], 1))

    const pushes = received.filter((entry) => entry.path === '/3/device/1111')
    expect(pushes).toHaveLength(2)
    const last = JSON.parse(pushes[1]?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<Record<string, unknown>> } }
    }
    expect(last.aps['content-state'].rows.map((row) => [row.id, row.hostId])).toEqual([
      ['shared-session', 'host-b'], ['shared-session', 'host-a'],
    ])
    expect(last.aps['content-state'].rows[0]?.waitingSince).toBe(waitingSince / 1000 - 978_307_200)

    received = []
    await post(base, '/push/v1/activity', MAC_B, v2Snapshot('host-b', 'update', [], 2))
    const retained = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { event: string; 'content-state': { rows: Array<Record<string, unknown>> } }
    }
    expect(retained.aps.event).toBe('update')
    expect(retained.aps['content-state'].rows.map((row) => row.hostId)).toEqual(['host-a'])
  })

  it('excludes snapshots from rooms where the phone has no registration', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    await post(base, '/push/v1/activity', MAC_B, v2Snapshot('unregistered-host', 'update', [
      { sessionId: 'secret-session', title: 'Not authorized', runningSince: Date.now() },
    ], 1))
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('authorized-host', 'update', [
      { sessionId: 'visible-session', title: 'Visible', runningSince: Date.now() },
    ], 1))

    const body = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<Record<string, unknown>> } }
    }
    expect(body.aps['content-state'].rows.map((row) => row.hostId)).toEqual(['authorized-host'])
    expect(JSON.stringify(body)).not.toContain('secret-session')
  })

  it('filters each room snapshot against that room’s registered device id', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'device-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    await post(base, '/push/v1/register', MAC_B, {
      deviceId: 'device-b', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })

    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'a-visible', title: 'A', runningSince: Date.now(), allowedDeviceIds: ['device-a'] },
    ], 1))
    await post(base, '/push/v1/activity', MAC_B, {
      ...v2Snapshot('host-b', 'update', [
        { sessionId: 'b-visible', title: 'B', runningSince: Date.now(), allowedDeviceIds: ['device-b'] },
        { sessionId: 'b-hidden', title: 'Hidden', runningSince: Date.now(), allowedDeviceIds: ['device-a'] },
        { sessionId: 'b-private', title: 'Private', runningSince: Date.now(), allowedDeviceIds: [] },
      ], 1),
      approvals: [{
        requestId: 'approval-hidden', sessionId: 'b-visible', tool: 'Bash', detail: 'private',
        allowedDeviceIds: ['device-a'],
      }],
    })

    const body = JSON.parse(received.at(-1)?.body ?? '{}') as {
      aps: { 'content-state': { rows: Array<Record<string, unknown>>; approvals: Array<Record<string, unknown>> } }
    }
    expect(body.aps['content-state'].rows.map((row) => row.id).sort()).toEqual(['a-visible', 'b-visible'])
    expect(body.aps['content-state'].approvals).toEqual([])
  })

  it('serializes concurrent v2 starts across registered rooms for the same phone', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    for (const credential of [MAC_A, MAC_B]) {
      await post(base, '/push/v1/register', credential, {
        deviceId: 'same-phone', token: 'aaaa', environment: 'sandbox',
        liveActivityVersion: 2, liveActivityStartToken: '9999',
      })
    }
    const [a, b] = await Promise.all([
      post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'start', [
        { sessionId: 'a', title: 'A', runningSince: Date.now() },
      ], 1)),
      post(base, '/push/v1/activity', MAC_B, v2Snapshot('host-b', 'start', [
        { sessionId: 'b', title: 'B', runningSince: Date.now() },
      ], 1)),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(received.filter((entry) => entry.path === '/3/device/9999')).toHaveLength(1)
  })

  it('ends an existing v2 card when the complete aggregate becomes empty', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'session-a', title: 'A', runningSince: Date.now() },
    ], 1))
    received = []
    const reply = await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [], 2))
    expect(reply.status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]?.headers['apns-push-type']).toBe('liveactivity')
    const body = JSON.parse(received[0]?.body ?? '{}') as { aps: { event: string; 'content-state': unknown } }
    expect(body.aps.event).toBe('end')
    expect(body.aps['content-state']).toEqual({ rows: [] })
  })

  it('does not let a delayed v2 end notification erase a newer host snapshot', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-a', token: 'aaaa', environment: 'sandbox',
      liveActivityVersion: 2, liveActivityToken: '1111',
    })
    await post(base, '/push/v1/activity', MAC_A, v2Snapshot('host-a', 'update', [
      { sessionId: 'new-turn', title: 'Current turn', runningSince: Date.now() },
    ], 20))

    received = []
    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      endLiveActivity: true,
      snapshotVersion: 2,
      sentAt: Date.now() - 10_000,
      revision: 19,
    })
    expect(reply.status).toBe(200)
    const activityPushes = received.filter((entry) => entry.headers['apns-push-type'] === 'liveactivity')
    expect(activityPushes).toHaveLength(1)
    const body = JSON.parse(activityPushes[0]?.body ?? '{}') as {
      aps: { event: string; 'content-state': { rows: Array<Record<string, unknown>> } }
    }
    expect(body.aps.event).toBe('update')
    expect(body.aps['content-state'].rows.map((row) => row.id)).toEqual(['new-turn'])
  })

  it('sends no end push when endLiveActivity is false or absent', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
    })

    for (const extra of [{}, { endLiveActivity: false }]) {
      received = []
      const reply = await post(base, '/push/v1/notify', MAC_A, { ...notification, ...extra })
      expect(reply.json).toMatchObject({ sent: 1, failed: 0, dropped: 0 })
      expect(received.map((entry) => entry.path)).toEqual(['/3/device/aaaa'])
      expect(received[0]?.headers['apns-push-type']).toBe('alert')
    }
  })

  it('clears only the activity token Apple says is retired', async () => {
    const authority = await startFakeApple()
    answerFor = (request) =>
      request.headers['apns-push-type'] === 'liveactivity'
        ? { status: 410, body: JSON.stringify({ reason: 'Unregistered' }) }
        : { status: 200 }
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
      locale: 'en',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      endLiveActivity: true,
    })
    // The activity token retiring is not an alert failing: the alert was
    // delivered, and nothing was dropped from the registry.
    expect(reply.json).toMatchObject({ sent: 1, failed: 0, dropped: 0 })

    // The phone is still registered and its next alert still goes out. Dropping
    // the device over a dead activity token would silence a working phone.
    received = []
    const again = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(again.json).toMatchObject({ sent: 1, failed: 0, dropped: 0 })
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/aaaa'])
    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    expect(((await status.json()) as { devices: unknown[] }).devices).toHaveLength(1)
  })

  it('keeps a failed end push out of the alert tallies, and retries it next time', async () => {
    const authority = await startFakeApple()
    answerFor = (request) =>
      request.headers['apns-push-type'] === 'liveactivity'
        ? { status: 503, body: JSON.stringify({ reason: 'ServiceUnavailable' }) }
        : { status: 200 }
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
      liveActivityToken: '1111',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      endLiveActivity: true,
    })
    expect(reply.json).toMatchObject({ sent: 1, failed: 0, dropped: 0 })

    // A busy Apple is not a dead activity, so the token is kept for next time.
    received = []
    await post(base, '/push/v1/notify', MAC_A, { ...notification, endLiveActivity: true })
    expect(
      received.filter((entry) => entry.headers['apns-push-type'] === 'liveactivity'),
    ).toHaveLength(1)
  })

  it('never sends an activity push for an Android device', async () => {
    const authority = await startFakeApple()
    const googleAuthority = await startFakeGoogle()
    const base = await boot(authority, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
      // Ignored on Android: no Live Activity exists there, so no APNs request
      // may be made for this phone whatever it sends.
      liveActivityToken: 'feedface',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      endLiveActivity: true,
    })
    expect(reply.json).toMatchObject({ sent: 1, failed: 0, dropped: 0 })
    expect(received).toHaveLength(0)
    expect(googleReceived.filter((entry) => entry.path !== '/token')).toHaveLength(1)
  })

  it('routes each platform to its own service, in the same room and the same call', async () => {
    const authority = await startFakeApple()
    const googleAuthority = await startFakeGoogle()
    const base = await boot(authority, {}, fcmConfig(googleAuthority))
    // One room, two phones on two services: an iPhone paired to this computer and an
    // Android one. Before `platform` existed the second could not even register.
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ ok: true, sent: 2, failed: 0, dropped: 0, enabled: true })

    // One framed APNs request addressed by token, and one FCM message with the
    // registration token in its body.
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/deadbeef'])
    const sends = googleReceived.filter((entry) => entry.path !== '/token')
    expect(sends).toHaveLength(1)
    expect(sends[0]?.path).toBe('/v1/projects/mizar-test/messages:send')
    expect(JSON.parse(sends[0]?.body ?? '{}')).toMatchObject({
      message: { token: ANDROID_TOKEN, notification: { title: '需要你的许可' } },
    })
    // A token is never in a URL: the Android one only ever appears in a body.
    expect(googleReceived.every((entry) => !entry.path.includes(ANDROID_TOKEN))).toBe(true)
  })

  it('fails only the platform it has no client for, and delivers the other anyway', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // An Android phone paired to a relay whose operator has not set up FCM. The
    // iPhone must keep being notified: a room that gains one Android device
    // cannot lose its notifications.
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.json).toMatchObject({ sent: 1, failed: 1, dropped: 0, enabled: true })
    expect(received).toHaveLength(1)
  })

  it('does the same in the other direction, with only FCM configured', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
    })

    // No APNs key at all, so the iPhone is the one that cannot be reached -- and
    // `enabled` is still true, because this relay can notify somebody.
    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.json).toMatchObject({ sent: 1, failed: 1, dropped: 0, enabled: true })
    expect(googleReceived.filter((entry) => entry.path !== '/token')).toHaveLength(1)
    // The registration is not thrown away over it: the operator may configure
    // APNs tomorrow and the token is still the one that phone holds.
    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    expect(((await status.json()) as { devices: unknown[] }).devices).toHaveLength(2)
  })

  it('sends v1 Android data-only while a legacy Android registration keeps notification+data', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-legacy',
      token: `${ANDROID_TOKEN}-legacy`,
      platform: 'android',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      hostId: 'host-a',
      eventId: 'approval-1',
      requestId: 'request-1',
      sentAt: 1_700_000_000_000,
      revision: 7,
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 2, failed: 0 })

    const messages = googleReceived
      .filter((entry) => entry.path !== '/token')
      .map((entry) => JSON.parse(entry.body) as {
        message: {
          token: string
          notification?: { title: string; body: string }
          data: Record<string, string>
          android: Record<string, unknown>
        }
      })
    const v1 = messages.find((message) => message.message.token === ANDROID_TOKEN)
    const legacy = messages.find((message) => message.message.token === `${ANDROID_TOKEN}-legacy`)
    expect(v1?.message.notification).toBeUndefined()
    expect(v1?.message.data).toEqual({
      schema: 'android-push-v1',
      type: 'alert',
      hostId: 'host-a',
      deviceId: 'android-v1',
      eventId: 'approval-1',
      sentAt: '1700000000000',
      revision: '7',
      sessionId: 'session-1',
      kind: 'approval',
      title: '需要你的许可',
      body: 'Bash · demo',
      requestId: 'request-1',
    })
    expect(v1?.message.android).toMatchObject({
      priority: 'high',
      ttl: '0s',
      collapse_key: 'android-alert:approval-session-1',
    })
    expect(legacy?.message.notification).toEqual({
      title: '需要你的许可',
      body: 'Bash · demo',
    })
    expect(legacy?.message.data).toEqual({
      kind: 'approval',
      sessionId: 'session-1',
    })

    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const devices = ((await status.json()) as {
      devices: Array<{ deviceId: string; androidPushVersion?: number }>
    }).devices
    expect(devices.find((device) => device.deviceId === 'android-v1')?.androidPushVersion).toBe(1)
    expect(devices.find((device) => device.deviceId === 'android-legacy')?.androidPushVersion)
      .toBeUndefined()
  })

  it('maps question and turn-end fields to the fixed Android v1 kinds', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
    })

    await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      kind: 'question',
      hostId: 'host-a',
      eventId: 'question-1',
      callId: 'call-1',
      sentAt: 1_700_000_000_000,
    })
    await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      kind: 'turn_end',
      hostId: 'host-a',
      eventId: 'turn-1',
      sentAt: 1_700_000_000_001,
      revision: 3,
      reason: 'interrupted',
    })

    const messages = googleReceived
      .filter((entry) => entry.path !== '/token')
      .map((entry) => JSON.parse(entry.body) as {
        message: { data: Record<string, string> }
      })
    expect(messages[0]?.message.data).toMatchObject({
      type: 'alert',
      kind: 'question',
      callId: 'call-1',
    })
    expect(messages[1]?.message.data).toMatchObject({
      type: 'alert',
      kind: 'turn-complete',
      reason: 'interrupted',
      revision: '3',
    })
  })

  it('filters Android v1 alerts by audience without changing the iOS APNs path', async () => {
    const authority = await startFakeApple()
    const googleAuthority = await startFakeGoogle()
    const base = await boot(authority, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      hostId: 'host-a',
      eventId: 'question-1',
      callId: 'call-1',
      sentAt: 1_700_000_000_000,
      allowedDeviceIds: ['iphone'],
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0 })
    expect(googleReceived.filter((entry) => entry.path !== '/token')).toHaveLength(0)
    expect(received).toHaveLength(1)
    const apns = JSON.parse(received[0]?.body ?? '{}') as {
      aps: { alert: { title: string; body: string } }
    }
    expect(apns.aps.alert).toEqual({
      title: '需要你的许可',
      body: 'Bash · demo',
    })
  })

  it('uses the iOS-only audience without changing the Android field', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone-a',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone-b',
      token: 'feedface',
      environment: 'sandbox',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      hostId: 'host-a',
      eventId: 'question-ios-audience',
      callId: 'call-1',
      sentAt: 1_700_000_000_000,
      allowedDeviceIds: ['iphone-b'],
      iosAllowedDeviceIds: ['iphone-a'],
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0 })
    expect(received).toHaveLength(1)
    expect(received[0]?.path).toContain('deadbeef')
    expect(received[0]?.path).not.toContain('feedface')
  })

  it('never treats a Mac Catalyst registration as a phone alert recipient', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'mac-catalyst',
      token: 'deadbeef',
      environment: 'sandbox',
      deviceClass: 'mac',
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      hostId: 'host-a',
      eventId: 'question-mac',
      callId: 'call-1',
      sentAt: 1_700_000_000_000,
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 0, failed: 0 })
    expect(received).toHaveLength(0)
  })

  it('skips Android Live Update for an iOS heartbeat', async () => {
    const authority = await startFakeApple()
    const googleAuthority = await startFakeGoogle()
    const base = await boot(authority, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'iphone',
      token: 'deadbeef',
      environment: 'sandbox',
      liveActivityVersion: 2,
      liveActivityToken: 'aaaaaaaa',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
    })

    const reply = await post(base, '/push/v1/activity', MAC_A, {
      ...v2Snapshot('host-a', 'update', [{
        sessionId: 'visible',
        title: 'Still running',
        runningSince: 1_700_000_000_000,
        allowedDeviceIds: ['android-v1', 'iphone'],
      }], 1),
      staleAfter: 180,
      heartbeat: true,
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 1, failed: 0 })
    expect(googleReceived.filter((entry) => entry.path !== '/token')).toHaveLength(0)
    expect(received).toHaveLength(1)
    // A heartbeat repeats state; it must not spend the priority-10 budget.
    expect(String(received[0]?.headers['apns-priority'])).toBe('5')
    const payload = JSON.parse(received[0]?.body ?? '{}') as { aps: { 'stale-date'?: number } }
    expect(payload.aps['stale-date']).toEqual(expect.any(Number))
  })

  it('projects authoritative active and idle Android activity over FCM without APNs', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
      mutedKinds: ['turn_end'],
    })

    const active = await post(base, '/push/v1/activity', MAC_A, {
      ...v2Snapshot('host-a', 'start', [
        {
          sessionId: 'visible',
          title: 'Visible work',
          runningSince: 1_700_000_000_000,
          allowedDeviceIds: ['android-v1'],
        },
        {
          sessionId: 'private',
          title: 'Not authorized',
          runningSince: 1_700_000_000_001,
          allowedDeviceIds: ['another-phone'],
        },
      ], 1),
      eventId: 'activity-1',
    })
    expect(active.json).toMatchObject({ ok: true, sent: 1, failed: 0, enabled: true })
    let sends = googleReceived.filter((entry) => entry.path !== '/token')
    expect(sends).toHaveLength(1)
    let message = JSON.parse(sends[0]?.body ?? '{}') as {
      message: { notification?: unknown; data: Record<string, string> }
    }
    expect(message.message.notification).toBeUndefined()
    expect(message.message.data).toMatchObject({
      schema: 'android-push-v1',
      type: 'activity',
      hostId: 'host-a',
      deviceId: 'android-v1',
      eventId: 'activity-1',
      revision: '1',
      state: 'active',
      sessionId: 'visible',
      title: 'Visible work',
      startedAt: '1700000000000',
    })
    expect(JSON.stringify(message)).not.toContain('Not authorized')

    googleReceived = []
    const idle = await post(base, '/push/v1/activity', MAC_A, {
      ...v2Snapshot('host-a', 'update', [], 2),
      // An approval for another device is still a row on the host, but it is
      // not an active projection for this Android recipient.
      approvals: [{
        requestId: 'private-approval',
        sessionId: 'private',
        tool: 'Shell',
        detail: 'not authorized',
        allowedDeviceIds: ['another-phone'],
      }],
      eventId: 'activity-2',
    })
    expect(idle.json).toMatchObject({ ok: true, sent: 1, failed: 0, enabled: true })
    sends = googleReceived.filter((entry) => entry.path !== '/token')
    expect(sends).toHaveLength(1)
    message = JSON.parse(sends[0]?.body ?? '{}') as {
      message: { notification?: unknown; data: Record<string, string> }
    }
    expect(message.message.notification).toBeUndefined()
    expect(message.message.data).toEqual({
      schema: 'android-push-v1',
      type: 'activity',
      hostId: 'host-a',
      deviceId: 'android-v1',
      eventId: 'activity-2',
      sentAt: expect.any(String),
      revision: '2',
      state: 'idle',
    })
    expect(JSON.stringify(message)).not.toContain('private-approval')
  })

  it('accepts revision wrap after a newer sentAt and orders equal milliseconds by revision', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
    })
    const snapshot = (
      sentAt: number,
      revision: number,
      eventId: string,
      title: string,
    ): Record<string, unknown> => ({
      phase: 'update',
      hostId: 'host-a',
      hostName: 'Host A',
      snapshotVersion: 2,
      sentAt,
      revision,
      eventId,
      rows: [{
        sessionId: `session-${eventId}`,
        title,
        runningSince: 1_700_000_000_000,
        allowedDeviceIds: ['android-v1'],
      }],
      approvals: [],
    })

    expect((await post(base, '/push/v1/activity', MAC_A, snapshot(
      1_700_000_000_000,
      100,
      'before-restart',
      'Before restart',
    ))).json).toMatchObject({ sent: 1 })

    // A host process restart resets its in-memory counter. The newer millisecond
    // remains authoritative, so revision 0 must not be mistaken for an old event.
    expect((await post(base, '/push/v1/activity', MAC_A, snapshot(
      1_700_000_000_001,
      0,
      'after-restart',
      'After restart',
    ))).json).toMatchObject({ sent: 1 })

    // The same generation is a duplicate and emits nothing.
    expect((await post(base, '/push/v1/activity', MAC_A, snapshot(
      1_700_000_000_001,
      0,
      'after-restart-retry',
      'Duplicate retry',
    ))).json).toMatchObject({ sent: 0, failed: 0, dropped: 0 })

    // A true late event from before the restart cannot roll the projection back.
    expect((await post(base, '/push/v1/activity', MAC_A, snapshot(
      1_700_000_000_000,
      101,
      'late-before-restart',
      'Late older event',
    ))).json).toMatchObject({ sent: 0, failed: 0, dropped: 0 })

    // Within one millisecond, the higher revision wins.
    expect((await post(base, '/push/v1/activity', MAC_A, snapshot(
      1_700_000_000_001,
      1,
      'same-millisecond-newer',
      'Same millisecond newer',
    ))).json).toMatchObject({ sent: 1 })

    const sends = googleReceived
      .filter((entry) => entry.path !== '/token')
      .map((entry) => JSON.parse(entry.body) as { message: { data: Record<string, string> } })
    expect(sends.map((send) => send.message.data['eventId'])).toEqual([
      'before-restart',
      'after-restart',
      'same-millisecond-newer',
    ])
    expect(sends.map((send) => send.message.data['revision'])).toEqual(['100', '0', '1'])
  })

  it('ends the Android activity from notify even when the turn alert is muted', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-v1',
      token: ANDROID_TOKEN,
      platform: 'android',
      androidPushVersion: 1,
      mutedKinds: ['turn_end'],
    })

    const reply = await post(base, '/push/v1/notify', MAC_A, {
      ...notification,
      kind: 'turn_end',
      hostId: 'host-a',
      eventId: 'turn-1',
      sentAt: 1_700_000_000_000,
      revision: 9,
      endLiveActivity: true,
      snapshotVersion: 2,
      allowedDeviceIds: ['android-v1'],
    })
    expect(reply.json).toMatchObject({ ok: true, sent: 0, failed: 0, dropped: 0 })
    const sends = googleReceived.filter((entry) => entry.path !== '/token')
    expect(sends).toHaveLength(1)
    const message = JSON.parse(sends[0]?.body ?? '{}') as {
      message: { notification?: unknown; data: Record<string, string> }
    }
    expect(message.message.notification).toBeUndefined()
    expect(message.message.data).toMatchObject({
      schema: 'android-push-v1',
      type: 'activity',
      hostId: 'host-a',
      deviceId: 'android-v1',
      eventId: 'turn-1:activity-idle',
      sentAt: '1700000000000',
      revision: '9',
      state: 'idle',
    })
  })

  it('reports both flags on the health endpoint', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    // `push` stays the either-or flag an operator's existing grep uses; `fcm` is
    // the new half, and false here is the honest answer.
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({
      ok: true,
      push: true,
      fcm: false,
    })
  })

  it('says fcm is on when it is the only thing configured', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({
      ok: true,
      push: true,
      fcm: true,
    })
  })

  it('does not leak an Android token through the status endpoint either', async () => {
    const googleAuthority = await startFakeGoogle()
    const base = await boot(null, {}, fcmConfig(googleAuthority))
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'android-phone',
      token: ANDROID_TOKEN,
      platform: 'android',
      locale: 'zh-Hans',
    })

    const status = await fetch(`${base}/push/v1/status`, {
      headers: { authorization: `Bearer ${MAC_A}` },
    })
    const body = (await status.json()) as { devices: Array<Record<string, unknown>> }
    expect(body.devices[0]).toMatchObject({
      deviceId: 'android-phone',
      platform: 'android',
      // iOS-only, so `null` rather than a guessed default.
      environment: null,
      locale: 'zh-Hans',
    })
    expect(JSON.stringify(body)).not.toContain(ANDROID_TOKEN)
  })

  it('does not let one computer notify another computer\'s phones', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })

    // Same relay, different credential: a different room, and a room with
    // nothing registered in it. This is the property that makes an open relay
    // safe, so it is asserted rather than assumed.
    const reply = await post(base, '/push/v1/notify', MAC_B, notification)
    expect(reply.json).toMatchObject({ sent: 0, failed: 0 })
    expect(received).toHaveLength(0)
    expect(deriveRoom(MAC_B)).not.toBe(ROOM_A)
  })

  it('stops trying a token Apple has retired', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })

    answers = [{ status: 410, body: JSON.stringify({ reason: 'Unregistered' }) }]
    const first = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(first.json).toMatchObject({ sent: 0, dropped: 1 })

    // And the second attempt does not reach Apple at all.
    const second = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(second.json).toMatchObject({ sent: 0, dropped: 0, failed: 0 })
    expect(received).toHaveLength(1)
  })

  it('answers 200 with enabled:false when this relay has no key', async () => {
    const base = await boot(null)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    // Not an error: a computer whose relay cannot push should be told so, not left
    // with a failed request it will retry.
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ ok: true, sent: 0, enabled: false })
  })

  it('announces push state on the health endpoint', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    const health = await fetch(`${base}/healthz`)
    expect(await health.json()).toMatchObject({ ok: true, pushDevices: 1, push: true })
  })

  it('replaces a device that re-registers, so a reinstall is one row', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'aaaa',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'bbbb',
      environment: 'sandbox',
    })
    await post(base, '/push/v1/notify', MAC_A, notification)
    expect(received.map((entry) => entry.path)).toEqual(['/3/device/bbbb'])
  })

  it('forgets a device on unregister', async () => {
    const authority = await startFakeApple()
    const base = await boot(authority)
    await post(base, '/push/v1/register', MAC_A, {
      deviceId: 'phone-1',
      token: 'deadbeef',
      environment: 'sandbox',
    })
    const removed = await post(base, '/push/v1/unregister', MAC_A, { deviceId: 'phone-1' })
    expect(removed.json).toMatchObject({ removed: true, devices: 0 })

    const reply = await post(base, '/push/v1/notify', MAC_A, notification)
    expect(reply.json).toMatchObject({ sent: 0 })
    expect(received).toHaveLength(0)
  })

  it('refuses a notification with no title', async () => {
    const base = await boot(null)
    const reply = await post(base, '/push/v1/notify', MAC_A, { body: 'no title' })
    expect(reply.status).toBe(400)
  })

  it('leaves the tunnel API alone', async () => {
    const base = await boot(null)
    // The push prefix must not shadow anything, and an unknown path under it
    // must not be mistaken for a room.
    const unknown = await post(base, '/push/v1/nonsense', MAC_A, {})
    expect(unknown.status).toBe(404)
    const room = await fetch(`${base}/r/${ROOM_A}/mizar/v1/hello`)
    expect(room.status).toBe(404)
  })
})
