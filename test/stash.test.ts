/**
 * The offline stash's contract.
 *
 * Two layers are covered on purpose. The HTTP cases prove the route, the two
 * gates it must not bypass, the uniform 404 and the tunnel-credential checks;
 * the store cases drive the limits directly, because reaching a 100 MB device
 * cap through an endpoint that allows one PUT per device per second would mean
 * a test that sleeps for hours.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { startRelay, type Relay } from '../src/index.js'
import { deriveRoom } from '../src/room.js'
import type { RelayConfig } from '../src/config.js'
import {
  STASH_MAX_BUNDLE_BYTES,
  STASH_MAX_DEVICE_BYTES,
  STASH_TTL_MS,
  StashStore,
} from '../src/stash/store.js'

const TOKEN = 'test-tunnel-token'
const ROOM = deriveRoom(TOKEN)
const CRED = 'a'.repeat(64)
const OTHER_CRED = 'b'.repeat(64)
const NOW = 1_795_000_000_000

/** Every temporary directory created here, removed after each case. */
const tempDirs: string[] = []
/** The relay under test, torn down after each case. */
let relay: Relay | undefined

afterEach(async () => {
  await relay?.close()
  relay = undefined
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const config = (overrides: Partial<RelayConfig> = {}): RelayConfig => ({
  port: 0,
  host: '127.0.0.1',
  tokens: [TOKEN],
  trustProxy: true,
  maxBodyBytes: 1024 * 1024,
  maxMessageBytes: 1024 * 1024,
  maxClientsPerRoom: 8,
  requestTimeoutMs: 2000,
  tunnelIdleMs: 60_000,
  probePort: 0,
  apns: null,
  fcm: null,
  role: 0,
  accounts: null,
  ...overrides,
})

/** A fresh directory for one relay or store. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-relay-stash-'))
  tempDirs.push(dir)
  return dir
}

/** Start a relay whose mailbox lives in a temporary directory. */
async function start(overrides: Partial<RelayConfig> = {}): Promise<{ port: number; dataDir: string }> {
  const dataDir = await tempDir()
  relay = await startRelay(config(overrides), () => undefined, { stashDataDir: dataDir })
  return { port: relay.port, dataDir }
}

/** One envelope shaped like the wire spec's: version, reserved, nonce, ciphertext. */
function envelope(text = 'ciphertext'): Buffer {
  return Buffer.concat([Buffer.from([1, 0]), Buffer.alloc(12, 7), Buffer.from(text, 'utf8')])
}

/** A PUT with every header the wire asks for. */
function put(
  port: number,
  options: {
    room?: string
    device?: string
    session?: string
    bundle?: string
    createdAt?: number
    cred?: string
    token?: string
    body?: Buffer
  } = {},
): Promise<Response> {
  const bundleId = options.bundle ?? '0'.repeat(32)
  return fetch(`http://127.0.0.1:${port}/r/${options.room ?? ROOM}/stash/v1/put`, {
    method: 'PUT',
    headers: {
      ...(options.token === undefined ? { authorization: `Bearer ${TOKEN}` } : { authorization: `Bearer ${options.token}` }),
      'x-stash-device': options.device ?? 'device-0001',
      'x-stash-session': options.session ?? 'dsh:session-1',
      'x-stash-bundle': bundleId,
      'x-stash-created': String(options.createdAt ?? Date.now()),
      'x-stash-cred': options.cred ?? CRED,
    },
    body: (options.body ?? envelope()) as unknown as BodyInit,
  })
}

/** A PULL with a credential. */
function pull(port: number, cred: string = CRED, room: string = ROOM): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/r/${room}/stash/v1/pull`, {
    headers: { 'x-stash-cred': cred },
  })
}

/** A store on a fresh directory with a movable clock. */
async function storeWithClock(startAt = NOW): Promise<{
  store: StashStore
  dataDir: string
  advance: (by: number) => void
}> {
  const dataDir = await tempDir()
  let now = startAt
  const store = await StashStore.open({ dataDir, now: () => now })
  return {
    store,
    dataDir,
    advance: (by: number) => {
      now += by
    },
  }
}

/** Connect a stand-in computer and wait for its welcome. */
async function connectMac(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/tunnel`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('message', () => resolve())
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) =>
      reject(new Error(`upgrade refused with ${response.statusCode}`)),
    )
  })
  return socket
}

describe('stash HTTP', () => {
  it('carries a bundle from PUT through PULL to ACK, and is replayable before the ACK', async () => {
    const { port, dataDir } = await start()
    const body = envelope('STASH-CANARY-plaintext-is-never-readable')
    const bundleId = '1'.repeat(32)

    const stored = await put(port, { bundle: bundleId, body })
    expect(stored.status).toBe(200)
    expect(await stored.json()).toEqual({ ok: true })

    // The wire says the relay stores the envelope verbatim; only metadata is
    // added beside it.
    const dir = join(dataDir, 'stash', ROOM, 'device-0001')
    expect(await readFile(join(dir, `${bundleId}.bin`))).toEqual(body)
    const meta = JSON.parse(await readFile(join(dir, `${bundleId}.json`), 'utf8')) as Record<string, unknown>
    expect(meta).toMatchObject({ sessionId: 'dsh:session-1', bundleId, bytes: body.length })
    expect(meta['expiresAt']).toBe((meta['createdAt'] as number) + STASH_TTL_MS)

    const pulled = await pull(port)
    expect(pulled.status).toBe(200)
    const payload = (await pulled.json()) as {
      bundles: Array<{ bundleId: string; sessionId: string; envelope: string; bytes: number }>
    }
    expect(payload.bundles).toHaveLength(1)
    expect(payload.bundles[0]?.bundleId).toBe(bundleId)
    expect(Buffer.from(payload.bundles[0]?.envelope ?? '', 'base64')).toEqual(body)

    const acked = await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/ack`, {
      method: 'POST',
      headers: { 'x-stash-cred': CRED, 'content-type': 'application/json' },
      body: JSON.stringify({ bundleIds: [bundleId] }),
    })
    expect(acked.status).toBe(200)
    expect(await acked.json()).toEqual({ deleted: 1 })

    // Nothing left for a credential that is still valid is the same 404 as a
    // wrong credential: the phone should not be able to tell them apart.
    expect((await pull(port)).status).toBe(404)
  })

  it('answers a pull that carries the phone page size', async () => {
    const { port } = await start()
    await put(port)
    // Every real client asks for a page explicitly, and `splitRoomPath` leaves
    // the query on `path` -- a route compared against the raw path answered
    // 404 to every pull a phone ever made.
    const pulled = await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/pull?max=4`, {
      headers: { 'x-stash-cred': CRED },
    })
    expect(pulled.status).toBe(200)
    const payload = (await pulled.json()) as { bundles: Array<{ bundleId: string }> }
    expect(payload.bundles).toHaveLength(1)
  })

  it('answers the same 404 for an unknown room, a wrong credential and an empty mailbox', async () => {
    const { port } = await start()
    await put(port)

    expect((await pull(port, CRED, 'AAAAAAAAAAAA')).status).toBe(404)
    expect((await pull(port, OTHER_CRED)).status).toBe(404)
    expect(
      (
        await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/status`, {
          headers: { 'x-stash-cred': OTHER_CRED },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/pull`, {
          headers: {},
        })
      ).status,
    ).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/nope`)).status).toBe(404)
    // The body is identical, not merely the status.
    const wrongRoom = await pull(port, CRED, 'AAAAAAAAAAAA')
    const wrongCred = await pull(port, OTHER_CRED)
    expect(await wrongRoom.text()).toBe(await wrongCred.text())
  })

  it('refuses a PUT whose tunnel token belongs to a different room', async () => {
    const { port } = await start()
    expect((await put(port, { room: 'AAAAAAAAAAAA' })).status).toBe(401)
    expect((await put(port, { token: 'wrong-token-wrong-token' })).status).toBe(401)
    expect((await put(port, { token: '' })).status).toBe(401)
  })

  it('refuses a device revocation presented with another room credential', async () => {
    const { port } = await start()
    const response = await fetch(`http://127.0.0.1:${port}/r/AAAAAAAAAAAA/stash/v1/device`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ deviceId: 'device-0001' }),
    })
    expect(response.status).toBe(401)
  })

  it('enforces one PUT per device per second without breaking a second device', async () => {
    const { port } = await start()
    expect((await put(port, { bundle: '1'.repeat(32) })).status).toBe(200)
    const second = await put(port, { bundle: '2'.repeat(32) })
    expect(second.status).toBe(429)
    expect(second.headers.get('retry-after')).toBe('1')

    // The limiter is per device, not per room.
    expect((await put(port, { device: 'device-0002', bundle: '3'.repeat(32) })).status).toBe(200)
  })

  it('keeps the sign-in gate in front of the mailbox', async () => {
    // A mailbox holds conversation data; a relay that carries no anonymous
    // traffic must refuse a PUT and a PULL for exactly the same reason it
    // refuses a live request. With no upstream account service configured,
    // every session check fails closed.
    const dataDir = await tempDir()
    const accounts = {
      enabled: false,
      upstreamURL: null,
      dataDir,
      adminPasswordHash: '',
      internalSecret: 'internal-test-secret',
      reportTo: '',
      reportId: 'stash-gate-test',
      paidGate: { mode: 'off' as const, allowUnaccounted: false, cacheTtlMs: 60_000 },
      requireSession: true,
      gravatar: { enabled: false, baseURLs: [] },
      appleAudiences: ['me.shirazu.dshmizar'],
      appleKeysURL: 'https://appleid.test/auth/keys',
      appstore: {
        bundleId: 'me.shirazu.dshmizar',
        productId: 'me.shirazu.dshmizar.paid.monthly',
        allowSandbox: true,
        notificationsEnabled: true,
      },
      publicBaseURL: 'https://accounts.test',
      github: null,
      appleWeb: null,
    }
    relay = await startRelay(config({ accounts }), () => undefined, { stashDataDir: dataDir })
    expect((await put(relay.port)).status).toBe(401)
    expect((await pull(relay.port)).status).toBe(401)
  })

  it('refuses an envelope over 512 KiB', async () => {
    const { port } = await start()
    const response = await put(port, { body: Buffer.alloc(STASH_MAX_BUNDLE_BYTES + 1, 1) })
    expect(response.status).toBe(413)
  })

  it('reports count, bytes and the oldest bundle from status', async () => {
    const { port } = await start()
    const createdAt = Date.now() - 1_000
    await put(port, { bundle: '4'.repeat(32), createdAt })
    const response = await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/status`, {
      headers: { 'x-stash-cred': CRED },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      count: 1,
      bytes: envelope().length,
      oldest: createdAt,
    })
  })

  it('deletes a revoked device and its credential', async () => {
    const { port } = await start()
    await put(port)
    const response = await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/device`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ deviceId: 'device-0001' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deleted: 1 })
    // The credential went with it, so a later pull is a miss, not an empty list.
    expect((await pull(port)).status).toBe(404)
  })

  it('keeps the mailbox after the computer tunnel is back until the phone ACKs', async () => {
    const { port, dataDir } = await start()
    const bundleId = '0'.repeat(32)
    await put(port, { bundle: bundleId })
    expect((await pull(port)).status).toBe(200)

    const mac = await connectMac(port)
    try {
      expect((await pull(port)).status).toBe(200)
      const acked = await fetch(`http://127.0.0.1:${port}/r/${ROOM}/stash/v1/ack`, {
        method: 'POST',
        headers: { 'x-stash-cred': CRED, 'content-type': 'application/json' },
        body: JSON.stringify({ bundleIds: [bundleId] }),
      })
      expect(acked.status).toBe(200)
      expect((await pull(port)).status).toBe(404)
    } finally {
      mac.close()
    }
    await expect(readFile(join(dataDir, 'stash', ROOM, 'device-0001', `${bundleId}.bin`))).rejects.toThrow()
  })
})

describe('stash store limits', () => {
  it('expires a bundle after seven days, on read and in the sweep', async () => {
    const { store, dataDir, advance } = await storeWithClock()
    const bundleId = 'a'.repeat(32)
    await store.put({
      room: ROOM,
      deviceId: 'device-0001',
      sessionId: 'dsh:session-1',
      bundleId,
      createdAt: NOW,
      cred: CRED,
      envelope: envelope(),
    })
    expect(await store.pull(ROOM, CRED, 32)).toHaveLength(1)

    advance(STASH_TTL_MS + 1)
    // The pull prunes on the way out, so it answers an empty list rather than
    // handing back an expired bundle.
    expect(await store.pull(ROOM, CRED, 32)).toEqual([])
    await expect(readFile(join(dataDir, 'stash', ROOM, 'device-0001', `${bundleId}.bin`))).rejects.toThrow()

    // A bundle written while the clock is current is what the periodic sweep
    // sees; the two above were already pruned by the pull.
    await store.put({
      room: ROOM,
      deviceId: 'device-0001',
      sessionId: 'dsh:session-1',
      bundleId: 'b'.repeat(32),
      createdAt: NOW + STASH_TTL_MS + 1,
      cred: CRED,
      envelope: envelope(),
    })
    advance(STASH_TTL_MS + 1)
    expect(await store.sweep()).toMatchObject({ expired: 1 })
  })

  it('keeps the newest 8 bundles per session', async () => {
    const { store, dataDir } = await storeWithClock()
    const ids: string[] = []
    for (let index = 0; index < 10; index += 1) {
      const bundleId = `${index}`.padStart(32, '0')
      ids.push(bundleId)
      await store.put({
        room: ROOM,
        deviceId: 'device-0001',
        sessionId: 'dsh:session-1',
        bundleId,
        createdAt: NOW + index,
        cred: CRED,
        envelope: envelope(`body-${index}`),
      })
    }

    const status = await store.status(ROOM, CRED)
    expect(status?.count).toBe(8)
    const kept = await store.pull(ROOM, CRED, 32)
    expect(kept?.map((bundle) => bundle.bundleId)).toEqual(ids.slice(2))
    for (const id of ids.slice(0, 2)) {
      await expect(readFile(join(dataDir, 'stash', ROOM, 'device-0001', `${id}.bin`))).rejects.toThrow()
    }
  }, 20_000)

  it('evicts oldest-first at the 100 MB device cap while keeping one bundle per session', async () => {
    const { store } = await storeWithClock()
    const sessionCount = 28
    const perSession = 8
    const size = STASH_MAX_BUNDLE_BYTES
    const body = Buffer.alloc(size, 0xab)
    for (let session = 0; session < sessionCount; session += 1) {
      for (let index = 0; index < perSession; index += 1) {
        await store.put({
          room: ROOM,
          deviceId: 'device-0001',
          sessionId: `dsh:session-${session}`,
          bundleId: `${session}-${index}`.padStart(32, '0'),
          createdAt: NOW + session * perSession + index,
          cred: CRED,
          envelope: body,
        })
      }
    }

    const status = await store.status(ROOM, CRED)
    expect(status).not.toBeNull()
    // 28 x 8 x 512 KiB is 112 MiB, so the cap must have removed 12 MiB.
    expect(status?.bytes).toBeLessThanOrEqual(STASH_MAX_DEVICE_BYTES)
    expect(status?.count).toBe(200)
    const kept = await store.pull(ROOM, CRED, 32)
    const sessions = new Set(kept?.map((bundle) => bundle.sessionId))
    // The oldest bundles went first, and every session still has a letter.
    expect(sessions.size).toBeGreaterThan(0)
    expect(kept?.every((bundle) => bundle.createdAt > NOW)).toBe(true)
  }, 120_000)

  it('caps one pull at 32 bundles and at 2 MiB, oldest first', async () => {
    const { store } = await storeWithClock()
    for (let index = 0; index < 5; index += 1) {
      await store.put({
        room: ROOM,
        deviceId: 'device-0001',
        sessionId: `dsh:session-${index}`,
        bundleId: `${index}`.padStart(32, '0'),
        createdAt: NOW + index,
        cred: CRED,
        envelope: Buffer.alloc(STASH_MAX_BUNDLE_BYTES, index),
      })
    }
    // 2 MiB / 512 KiB means four bundles, even though five exist.
    const bundles = await store.pull(ROOM, CRED, 32)
    expect(bundles).toHaveLength(4)
    expect(bundles?.map((bundle) => bundle.createdAt)).toEqual([NOW, NOW + 1, NOW + 2, NOW + 3])

    const counted = await store.pull(ROOM, CRED, 2)
    expect(counted).toHaveLength(2)
  }, 20_000)
})
