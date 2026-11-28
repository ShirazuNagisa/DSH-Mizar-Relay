/**
 * The closed-relay gate: a lab instance carries one account and nobody else.
 *
 * Two layers of the same rule are covered: the room's HTTP replay and the
 * phone's session socket. Both must refuse before the room's existence is
 * looked at, because "is this computer online" is itself information a stranger
 * is not owed.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { startRelay, type Relay } from '../src/index.js'
import type { RelayConfig } from '../src/config.js'

const TOKEN = 'lab-tunnel-token'
const ROOM = 'X43A3N64Q9FE'
const OWNER = '844949851@qq.com'
const STRANGER = 'someone-else@example.com'

/** Session token → the email the account service answers with. */
const SESSIONS: Record<string, string> = {
  'session-owner': OWNER,
  'session-stranger': STRANGER,
}

let relay: Relay | undefined
let upstream: Server | undefined
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mizar-dev-gate-'))
})

afterEach(async () => {
  await relay?.close()
  relay = undefined
  await new Promise<void>((resolve) => {
    if (upstream === undefined) return resolve()
    upstream.close(() => resolve())
  })
  upstream = undefined
  if (dir !== '') await rm(dir, { recursive: true, force: true })
  dir = ''
})

/** A fake origin relay that answers `/me` like the account store does. */
async function bootUpstream(): Promise<string> {
  upstream = createServer((request, response) => {
    const url = request.url ?? '/'
    const bearer = (request.headers.authorization ?? '').replace(/^Bearer /, '')
    const email = SESSIONS[bearer]
    if (url !== '/account/v1/me' || email === undefined) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"error":"UNAUTHENTICATED"}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        user: {
          id: 'user-owner',
          username: 'shirazu',
          email,
          emailVerified: true,
          plan: 'paid',
          paidUntil: Date.now() + 86_400_000,
          paidSources: ['admin'],
          grantedPaidUntil: null,
          appStore: null,
          avatar: {},
          apple: false,
          github: false,
          devices: [],
        },
      }),
    )
  })
  await new Promise<void>((resolve) => upstream?.listen(0, '127.0.0.1', () => resolve()))
  const address = upstream.address()
  if (address === null || typeof address === 'string') throw new Error('no upstream port')
  return `http://127.0.0.1:${address.port}/account/v1`
}

/** A relay carrying one account, with the mailbox on a temporary directory. */
async function start(upstreamURL: string): Promise<Relay> {
  const config: RelayConfig = {
    port: 0,
    host: '127.0.0.1',
    tokens: [TOKEN],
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
    role: 0,
    devAccess: { allowedEmails: [OWNER] },
    accounts: {
      enabled: false,
      dataDir: dir,
      adminPasswordHash: 'unused',
      internalSecret: 'internal-test-secret',
      reportTo: '',
      reportId: 'test-lab-relay',
      upstreamURL,
      requireSession: false,
      paidGate: { mode: 'off', allowUnaccounted: false, cacheTtlMs: 60_000 },
      gravatar: { enabled: false, baseURLs: [] },
      appleAudiences: [],
      appleKeysURL: 'https://appleid.apple.com/auth/keys',
      appstore: {
        bundleId: 'me.shirazu.dshmizar',
        productId: 'me.shirazu.dshmizar.paid.monthly',
        allowSandbox: true,
        notificationsEnabled: true,
      },
      publicBaseURL: 'http://127.0.0.1',
      github: null,
      appleWeb: null,
    },
  }
  relay = await startRelay(config, () => undefined, { stashDataDir: join(dir, 'stash') })
  return relay
}

/** One room request, carrying whichever session the caller claims. */
function hello(port: number, session?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/r/${ROOM}/hello`, {
    headers: session === undefined ? {} : { 'x-mizar-session': session },
  })
}

describe('a relay that carries one account', () => {
  it('refuses a request with no session at all', async () => {
    const relay = await start(await bootUpstream())
    expect((await hello(relay.port)).status).toBe(401)
  })

  it('refuses a session the account service does not know', async () => {
    const relay = await start(await bootUpstream())
    expect((await hello(relay.port, 'session-nobody')).status).toBe(401)
  })

  it('refuses a signed-in stranger by email', async () => {
    const relay = await start(await bootUpstream())
    expect((await hello(relay.port, 'session-stranger')).status).toBe(401)
  })

  it('lets the owner through to the room (and says 404 only because no tunnel is up)', async () => {
    const relay = await start(await bootUpstream())
    // Past the gate the room is simply empty, and an empty room is the same 404
    // an unknown room gets.
    expect((await hello(relay.port, 'session-owner')).status).toBe(404)
  })

  it('answers the owner with a 101-less 404 on the session socket and a 401 for a stranger', async () => {
    const relay = await start(await bootUpstream())
    const base = `ws://127.0.0.1:${relay.port}/r/${ROOM}/mizar/v1/ws`
    const refused = await new Promise<number>((resolve) => {
      const socket = new WebSocket(base, { headers: { 'x-mizar-session': 'session-stranger' } })
      socket.on('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0)
        socket.terminate()
      })
      socket.on('error', () => resolve(-1))
      socket.on('open', () => {
        resolve(101)
        socket.terminate()
      })
    })
    expect(refused).toBe(401)

    const owner = await new Promise<number>((resolve) => {
      const socket = new WebSocket(base, { headers: { 'x-mizar-session': 'session-owner' } })
      socket.on('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0)
        socket.terminate()
      })
      socket.on('error', () => resolve(-1))
      socket.on('open', () => {
        resolve(101)
        socket.terminate()
      })
    })
    // No computer is attached, so the owner gets the ordinary "room is empty" 404.
    expect(owner).toBe(404)
  })
})

describe('the account block a lab relay needs', () => {
  it('exists when the environment names only an upstream', async () => {
    const { loadConfig } = await import('../src/config.js')
    const previous = process.env['MIZAR_ACCOUNTS_UPSTREAM']
    process.env['MIZAR_ACCOUNTS_UPSTREAM'] = 'http://127.0.0.1:8787/account/v1'
    try {
      const config = loadConfig('/nonexistent/relay.config.json', process.env)
      expect(config.accounts).not.toBeNull()
      expect(config.accounts?.upstreamURL).toBe('http://127.0.0.1:8787/account/v1')
    } finally {
      if (previous === undefined) delete process.env['MIZAR_ACCOUNTS_UPSTREAM']
      else process.env['MIZAR_ACCOUNTS_UPSTREAM'] = previous
    }
  })
})
