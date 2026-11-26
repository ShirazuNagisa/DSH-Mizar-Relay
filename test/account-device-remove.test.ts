/**
 * Removing one device from an account.
 *
 * `DELETE /account/v1/devices/{deviceId}` is the one roster change a person
 * makes about a device they may no longer hold, so the facts that matter are
 * the ones a stale roster would get wrong: you cannot delete the device you are
 * asking from, the row is really gone, its sessions die with it, and the tunnel
 * that stood for a removed computer goes down instead of lingering online.
 *
 * The cases run through a real relay wherever the behaviour is about the wire
 * (status codes, `/me`, tunnel frames), and against the store alone for the
 * parts that are only visible in the persisted file.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { startRelay, type Relay } from '../src/index.js'
import type { RelayConfig } from '../src/config.js'
import { AccountStore } from '../src/accounts/store.js'
import { hashPassword } from '../src/accounts/passwords.js'
import { Tunnel, type TunnelSocket } from '../src/tunnel.js'
import { APPSTORE_NOW, APPSTORE_TEST_ROOT } from './appstore-helpers.js'

/** The clock the relay and the store read, so sessions never age out mid-test. */
const NOW = APPSTORE_NOW
/** Registration strength, at test cost. */
const FAST = { N: 1024, r: 8, p: 1 }
/**
 * A tunnel credential per computer.
 *
 * The room a tunnel serves is derived from its credential, so two computers
 * sharing one credential would share a room -- and the relay would displace one
 * of them as a stale tunnel, which is not what these tests are about.
 */
function credentialFor(deviceId: string): string {
  return `tunnel-credential-for-${deviceId}`
}

let relay: Relay | undefined
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mizar-device-remove-'))
})

afterEach(async () => {
  await relay?.close()
  relay = undefined
  if (dir !== '') await rm(dir, { recursive: true, force: true })
  dir = ''
})

function config(adminPasswordHash: string): RelayConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    // Any well-formed credential is accepted, so each test computer can have
    // its own room.
    tokens: [],
    trustProxy: true,
    maxTunnelsPerIp: 8,
    maxRooms: 100,
    maxBodyBytes: 1024 * 1024,
    maxMessageBytes: 1024 * 1024,
    maxClientsPerRoom: 8,
    requestTimeoutMs: 2000,
    tunnelIdleMs: 60_000,
    probePort: 0,
    apns: null,
    fcm: null,
    role: 1,
    accounts: {
      enabled: true,
      dataDir: dir,
      adminPasswordHash,
      internalSecret: 'internal-test-secret',
      reportTo: '',
      reportId: 'test-account-relay',
      gravatar: { enabled: false, baseURLs: [] },
      appleAudiences: ['me.shirazu.dshmizar'],
      appleKeysURL: 'https://appleid.apple.com/auth/keys',
      appstore: {
        bundleId: 'me.shirazu.dshmizar',
        productId: 'me.shirazu.dshmizar.paid.monthly',
        allowSandbox: true,
        notificationsEnabled: true,
      },
      publicBaseURL: 'https://accounts.test',
      paidGate: { mode: 'off', allowUnaccounted: false, cacheTtlMs: 60_000 },
    },
  }
}

async function boot(): Promise<string> {
  const adminPasswordHash = await hashPassword('admin-password', FAST)
  relay = await startRelay(config(adminPasswordHash), () => undefined, {
    now: () => NOW,
    passwordParams: FAST,
    appstoreRoots: [APPSTORE_TEST_ROOT],
  })
  return `http://127.0.0.1:${relay.port}`
}

/** One device descriptor, named so the store's roster normalization keeps rows apart. */
function device(id: string, platform = 'ios'): Record<string, string> {
  return {
    id,
    name: `Phone ${id}`,
    model: platform === 'ios' ? 'iPhone18,1' : 'Mac14,2',
    platform,
    appVersion: '0.10.0',
  }
}

interface Reply {
  status: number
  body: Record<string, unknown>
}

async function call(
  base: string,
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...options.headers,
    },
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
  }
}

async function register(
  base: string,
  username: string,
  email: string,
  descriptor: Record<string, string>,
): Promise<{ token: string; userId: string }> {
  const posted = await postJson(base, '/account/v1/register', {
    username,
    email,
    password: 'correct horse battery',
    device: descriptor,
  })
  expect(posted.status).toBe(200)
  const user = posted.body['user'] as { id: string }
  return { token: String(posted.body['token']), userId: user.id }
}

async function postJson(
  base: string,
  path: string,
  body: unknown,
  token?: string,
): Promise<Reply> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function login(
  base: string,
  identifier: string,
  descriptor: Record<string, string>,
): Promise<string> {
  const reply = await postJson(base, '/account/v1/login', {
    identifier,
    password: 'correct horse battery',
    device: descriptor,
  })
  expect(reply.status).toBe(200)
  return String(reply.body['token'])
}

async function remove(
  base: string,
  deviceId: string,
  token: string,
  caller?: string,
): Promise<Reply> {
  return call(base, `/account/v1/devices/${deviceId}`, {
    method: 'DELETE',
    token,
    ...(caller === undefined ? {} : { headers: { 'x-mizar-client-id': caller } }),
  })
}

/** The device ids `/me` currently lists. */
function deviceIds(reply: Reply): string[] {
  expect(reply.status).toBe(200)
  const user = reply.body['user'] as { devices: Array<{ id: string }> }
  return user.devices.map((entry) => entry.id)
}

async function desktops(base: string, token: string): Promise<Record<string, unknown>[]> {
  const reply = await call(base, '/account/v1/desktops', { token })
  expect(reply.status).toBe(200)
  return reply.body['desktops'] as Record<string, unknown>[]
}

/** Poll until `check` is true, so presence and socket delivery need no sleeps. */
async function waitUntil(check: () => Promise<boolean>, what: string, attempts = 40): Promise<void> {
  // Fifty milliseconds apart: presence lands within a poll or two, and the
  // account API's per-address window (120 requests a minute) is not a limit a
  // test should spend its budget on.
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${what}`)
}

interface FakeDesktop {
  readonly socket: WebSocket
  readonly frames: Record<string, unknown>[]
  readonly closed: Promise<{ code: number; reason: string }>
}

/** Connect a computer's tunnel and keep every frame it receives. */
async function connectDesktop(
  base: string,
  session: string,
  deviceId: string,
): Promise<FakeDesktop> {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/tunnel`, {
    headers: {
      authorization: `Bearer ${credentialFor(deviceId)}`,
      'x-mizar-session': session,
      'x-mizar-client-id': deviceId,
    },
  })
  const frames: Record<string, unknown>[] = []
  const welcome = new Promise<void>((resolve, reject) => {
    socket.once('message', () => resolve())
    socket.once('error', reject)
  })
  socket.on('message', (data: Buffer) => {
    frames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>)
  })
  // A close the relay initiated must not surface as an unhandled error.
  socket.on('error', () => undefined)
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })
  await welcome
  return { socket, frames, closed }
}

describe('AccountStore.removeDevice', () => {
  let store: AccountStore

  beforeEach(async () => {
    store = await AccountStore.open({
      dataDir: dir,
      now: () => NOW,
      passwordParams: FAST,
      gravatar: { enabled: false, baseURLs: [] },
      apple: { audiences: ['me.shirazu.dshmizar'], keysURL: '' },
      appstore: { bundleId: 'me.shirazu.dshmizar', productId: 'p', allowSandbox: true },
      appstoreRoots: [APPSTORE_TEST_ROOT],
    })
  })

  afterEach(async () => {
    await store.close()
  })

  /** An account with a live phone of its own and a second, removable device. */
  async function twoDevices(): Promise<{ userId: string; callerToken: string; targetToken: string }> {
    const first = await store.register({
      username: 'store-user',
      email: 'store@example.com',
      password: 'password123',
      device: device('store-phone-01'),
      emailVerified: true,
    })
    const second = await store.createSession({
      userId: first.user.id,
      device: device('store-phone-02'),
    })
    return { userId: first.user.id, callerToken: first.token, targetToken: second.token }
  }

  it('deletes the row, revokes its sessions, audits it, and names what went', async () => {
    const { userId, targetToken } = await twoDevices()

    const removed = await store.removeDevice(userId, 'store-phone-02', 'store-phone-01')

    expect(removed).toEqual({ id: 'store-phone-02', name: 'Phone store-phone-02', platform: 'ios' })
    // The row is gone from the roster, not merely marked revoked.
    const me = await store.me(targetToken, null).catch(() => undefined)
    expect(me).toBeUndefined()
    await expect(store.removeDevice(userId, 'store-phone-02', 'store-phone-01')).rejects.toMatchObject({
      code: 'NO_SUCH_DEVICE',
      status: 404,
    })

    const persisted = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8')) as {
      users: Array<{ id: string; devices: Array<{ id: string }> }>
      sessions: Array<{ deviceId: string; revokedAt: number | null; revokedReason: string | null }>
    }
    const user = persisted.users.find((entry) => entry.id === userId)
    expect(user?.devices.map((entry) => entry.id)).toEqual(['store-phone-01'])
    const session = persisted.sessions.find((entry) => entry.deviceId === 'store-phone-02')
    expect(session?.revokedAt).toBe(NOW)
    expect(session?.revokedReason).toBe('device-removed')

    const audit = (await readFile(join(dir, 'audit.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(
      audit.some(
        (line) =>
          line['event'] === 'device-removed' &&
          line['userId'] === userId &&
          line['deviceId'] === 'store-phone-02',
      ),
    ).toBe(true)
  })

  it('refuses the caller its own device, before looking anything up', async () => {
    const { userId } = await twoDevices()

    await expect(store.removeDevice(userId, 'store-phone-01', 'store-phone-01')).rejects.toMatchObject({
      code: 'SELF_DEVICE',
      status: 403,
    })

    const persisted = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8')) as {
      users: Array<{ id: string; devices: Array<{ id: string }> }>
    }
    const user = persisted.users.find((entry) => entry.id === userId)
    expect(user?.devices.map((entry) => entry.id)).toEqual(['store-phone-01', 'store-phone-02'])
  })

  it('answers NO_SUCH_DEVICE for an id the account does not have', async () => {
    const { userId } = await twoDevices()

    await expect(store.removeDevice(userId, 'not-a-device-01', 'store-phone-01')).rejects.toMatchObject({
      code: 'NO_SUCH_DEVICE',
      status: 404,
    })
  })
})

describe('Tunnel.notify', () => {
  it('writes the frame, and stays silent once the tunnel is closed', () => {
    const sent: string[] = []
    const socket: TunnelSocket = {
      send(text: string) {
        sent.push(text)
      },
      close() {
        // The fake socket has nothing to close.
      },
      on() {
        // No inbound frames in this test.
      },
      bufferedAmount: 0,
    }
    const tunnel = new Tunnel(socket, 1000)

    tunnel.notify({ t: 'device-revoked', account: 'user-1', device: 'device-1', platform: 'ios' })
    expect(JSON.parse(sent[0] ?? 'null')).toEqual({
      t: 'device-revoked',
      account: 'user-1',
      device: 'device-1',
      platform: 'ios',
    })

    tunnel.close()
    const written = sent.length
    expect(() => tunnel.notify({ t: 'device-revoked' })).not.toThrow()
    expect(sent).toHaveLength(written)
  })
})

describe('DELETE /account/v1/devices/{deviceId}', () => {
  it('refuses to remove the device asking, and leaves it on the roster', async () => {
    const base = await boot()
    const owner = await register(base, 'shirazu', 'shirazu@example.com', device('device-0001'))

    const self = await remove(base, 'device-0001', owner.token, 'device-0001')
    expect(self.status).toBe(403)
    expect(self.body['error']).toBe('SELF_DEVICE')

    // An older client sends no header; `/me` names its session's device, so the
    // same refusal must still hold.
    const bare = await remove(base, 'device-0001', owner.token)
    expect(bare.status).toBe(403)
    expect(bare.body['error']).toBe('SELF_DEVICE')

    expect(deviceIds(await call(base, '/account/v1/me', { token: owner.token }))).toEqual(['device-0001'])
  })

  it('answers NO_SUCH_DEVICE for an unknown id and never reaches another account', async () => {
    const base = await boot()
    const alice = await register(base, 'alice', 'alice@example.com', device('device-0001'))
    const bob = await register(base, 'bob', 'bob@example.com', device('device-0009'))

    const foreign = await remove(base, 'device-0009', alice.token, 'device-0001')
    expect(foreign.status).toBe(404)
    expect(foreign.body['error']).toBe('NO_SUCH_DEVICE')

    const unknown = await remove(base, 'device-unknown-1', alice.token, 'device-0001')
    expect(unknown.status).toBe(404)
    expect(unknown.body['error']).toBe('NO_SUCH_DEVICE')

    // Bob's device is untouched and Bob is still signed in.
    expect(deviceIds(await call(base, '/account/v1/me', { token: bob.token }))).toEqual(['device-0009'])
    expect(deviceIds(await call(base, '/account/v1/me', { token: alice.token }))).toEqual(['device-0001'])
  })

  it('removes a phone: the roster loses it, its session dies, and every computer is told', async () => {
    const base = await boot()
    const owner = await register(base, 'owner', 'owner@example.com', device('device-0001', 'macos'))
    const phoneToken = await login(base, 'owner', device('device-0002'))
    const computer = await connectDesktop(base, owner.token, 'device-0001')
    await waitUntil(
      async () =>
        (await desktops(base, owner.token)).some(
          (entry) => entry['deviceId'] === 'device-0001' && entry['online'] === true,
        ),
      'the computer to appear online',
    )

    const removed = await remove(base, 'device-0002', owner.token, 'device-0001')
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ ok: true, deviceId: 'device-0002' })

    // The phone is gone from the roster and its session no longer authenticates.
    expect(deviceIds(await call(base, '/account/v1/me', { token: owner.token }))).toEqual(['device-0001'])
    const phoneMe = await call(base, '/account/v1/me', { token: phoneToken })
    expect(phoneMe.status).toBe(401)
    expect(phoneMe.body['error']).toBe('SESSION_REVOKED')

    // Removing it again is a 404: the row is really gone.
    const again = await remove(base, 'device-0002', owner.token, 'device-0001')
    expect(again.status).toBe(404)
    expect(again.body['error']).toBe('NO_SUCH_DEVICE')

    // The computer is told to drop the pairing token it minted for the phone.
    await waitUntil(
      async () => computer.frames.some((frame) => frame['t'] === 'device-revoked'),
      'the desktop to hear about the removal',
    )
    expect(computer.frames.map((frame) => frame['t'])).toEqual(['welcome', 'device-revoked'])
    expect(computer.frames[1]).toEqual({
      t: 'device-revoked',
      account: owner.userId,
      device: 'device-0002',
      platform: 'ios',
    })
    // The computer itself was not removed, so its tunnel stays up.
    expect(computer.socket.readyState).toBe(WebSocket.OPEN)

    computer.socket.close()
  })

  it('removes a computer: its tunnel closes, and the computer that stayed is told', async () => {
    const base = await boot()
    const owner = await register(base, 'owner', 'owner@example.com', device('device-0001', 'macos'))
    const removedToken = await login(base, 'owner', device('device-0002', 'macos'))
    // A second account, so "only this account's tunnels" has one it must not touch.
    const other = await register(base, 'other', 'other@example.com', device('device-0009', 'macos'))

    const survivor = await connectDesktop(base, owner.token, 'device-0001')
    const removedDesktop = await connectDesktop(base, removedToken, 'device-0002')
    const otherDesktop = await connectDesktop(base, other.token, 'device-0009')
    await waitUntil(
      async () =>
        (await desktops(base, owner.token)).filter((entry) => entry['online'] === true).length === 2,
      'both of the account’s computers to appear online',
    )
    await waitUntil(
      async () =>
        (await desktops(base, other.token)).some(
          (entry) => entry['deviceId'] === 'device-0009' && entry['online'] === true,
        ),
      'the other account’s computer to appear online',
    )

    const removed = await remove(base, 'device-0002', owner.token, 'device-0001')
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ ok: true, deviceId: 'device-0002' })

    // The removed computer's own tunnel is the thing that has to go, with a
    // code that says why rather than an ordinary drop.
    expect(await removedDesktop.closed).toEqual({ code: 4401, reason: 'device removed' })
    // It was already out of the registry when the notice went out.
    expect(removedDesktop.frames.map((frame) => frame['t'])).toEqual(['welcome'])

    // The computer that stayed drops what it held for the removed one: a
    // `peer:` token lives on this side, so only it can revoke that.
    await waitUntil(
      async () => survivor.frames.some((frame) => frame['t'] === 'device-revoked'),
      'the surviving computer to hear about the removal',
    )
    expect(survivor.frames.map((frame) => frame['t'])).toEqual(['welcome', 'device-revoked'])
    expect(survivor.frames[1]).toEqual({
      t: 'device-revoked',
      account: owner.userId,
      device: 'device-0002',
      platform: 'macos',
    })
    expect(survivor.socket.readyState).toBe(WebSocket.OPEN)

    // Another account's tunnel is neither closed nor told.
    expect(otherDesktop.socket.readyState).toBe(WebSocket.OPEN)
    expect(otherDesktop.frames.map((frame) => frame['t'])).toEqual(['welcome'])
    expect((await desktops(base, other.token)).map((entry) => entry['deviceId'])).toEqual(['device-0009'])

    // The computer that removed its sibling keeps its account and its session.
    expect(deviceIds(await call(base, '/account/v1/me', { token: owner.token }))).toEqual(['device-0001'])

    survivor.socket.close()
    otherDesktop.socket.close()
  })
})
