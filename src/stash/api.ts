/**
 * The offline stash's HTTP surface, mounted at `/r/<room>/stash/v1/`.
 *
 * Why this path: the computer's `relay_post` builder is `relay.base()` (which is
 * `https://relay/r/ROOM`) plus a path, and the phone's uploaded pairing URI
 * carries `origin + "/r/" + room`. Putting the mailbox anywhere else would mean
 * a second URL builder on both clients. `splitRoomPath` already separates the
 * room from the path, so this is a local branch rather than a new origin.
 *
 * Two things this module deliberately does *not* do:
 *
 *   - it never parses the envelope (the relay is a tube, not a participant);
 *   - it never answers differently for "no such room" and "nothing for you",
 *     because a distinct answer is an enumeration oracle.
 *
 * @module dsh-mizar-relay/stash/api
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseJsonObject, readBody, writeJson } from '../http.js'
import { STASH_MAX_BUNDLE_BYTES, STASH_PULL_MAX_BUNDLES, type StashStore } from './store.js'

/** The headers the two clients agree on. */
const DEVICE_HEADER = 'x-stash-device'
const SESSION_HEADER = 'x-stash-session'
const BUNDLE_HEADER = 'x-stash-bundle'
const CREATED_HEADER = 'x-stash-created'
const CRED_HEADER = 'x-stash-cred'

/** A room id is twelve Crockford base32 characters; it is also a directory name. */
const ROOM_PATTERN = /^[0-9A-Z]{12}$/

/**
 * Device ids become directory names, so only characters that are safe there and
 * no leading dot: `.` / `..` would escape the room directory.
 */
const DEVICE_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/

/** Bundle ids become file names. v1 sends 32 lowercase hex; be no stricter than safe. */
const BUNDLE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** The credential is `sha256(...)` in lowercase hex. */
const CRED_PATTERN = /^[0-9a-f]{64}$/

/** A session id is metadata only, but it is still bounded before it reaches disk. */
const SESSION_MAX_CHARS = 200

/** The most bundle ids one ACK may name. */
const MAX_ACK_IDS = 256

/** The PUT rate limit: one per device per second, a backstop for a client bug. */
const PUT_MIN_INTERVAL_MS = 1_000

/**
 * Last accepted PUT per store and (room, device).
 *
 * Keyed by the store instance rather than module-level so two relays in one test
 * process (or two stores in one process) do not share a clock. A backstop for a
 * client bug: the desktop already debounces, and a real turn does not PUT twice
 * in a second.
 */
const putTimes = new WeakMap<StashStore, Map<string, number>>()

/** Whether one more PUT is allowed for this device right now. */
function putAllowed(deps: StashApiDeps, room: string, deviceId: string): boolean {
  let table = putTimes.get(deps.store)
  if (table === undefined) {
    table = new Map()
    putTimes.set(deps.store, table)
  }
  const key = `${room}/${deviceId}`
  const now = deps.now()
  const last = table.get(key)
  if (last !== undefined && now - last < PUT_MIN_INTERVAL_MS) return false
  table.set(key, now)
  // Bound the table: a room that rotates its device id is a client bug, not a
  // reason for the relay to grow a map forever.
  if (table.size > 4096) {
    for (const [entry, at] of table) {
      if (now - at > 10_000) table.delete(entry)
    }
  }
  return true
}

/** Who one request was metered as, so its answer can be charged too. */
export interface StashMeter {
  readonly ipKey: string | null
  readonly identityKey: string
}

/** Everything the handler needs from the relay, injected so it stays testable. */
export interface StashApiDeps {
  readonly store: StashStore
  readonly maxBodyBytes: number
  readonly now: () => number
  readonly log: (message: string) => void
  /** The room a tunnel credential owns, or `null`. Same rule as the tunnel upgrade. */
  readonly tunnelRoomOf: (request: IncomingMessage) => string | null
  /** Admit a request; on refusal the 429 has already been written. */
  readonly admit: (
    request: IncomingMessage,
    response: ServerResponse,
    room: string,
    bytes: number,
  ) => StashMeter | null
  /** Charge bytes already carried against the same meters. */
  readonly charge: (meter: StashMeter, bytes: number) => void
}

/** One string header, or `null` when absent or repeated. */
function headerOf(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name]
  return typeof value === 'string' && value !== '' ? value : null
}

/** The uniform answer for "no such room", "wrong credential" and "nothing here". */
function notFound(response: ServerResponse): void {
  writeJson(response, 404, { error: 'not found' })
}

/** A method mismatch on an endpoint that exists. */
function methodNotAllowed(response: ServerResponse, allow: string): void {
  response.setHeader('allow', allow)
  writeJson(response, 405, { error: 'method not allowed' })
}

/** A malformed request: the caller is authenticated, its fields are not. */
function badRequest(response: ServerResponse, message: string): void {
  writeJson(response, 400, { error: message })
}

/**
 * Answer one `/r/<room>/stash/v1/*` request.
 *
 * The caller has already passed the two account gates (or the relay has none),
 * so this only decides the mailbox answer.
 *
 * @param deps - store, clock, meter and the tunnel-token resolver.
 * @param request - the request.
 * @param response - the response to fill.
 * @param split - `splitRoomPath`'s result; `split.path` starts with `/stash/v1/`.
 * @param query - the request's search parameters (`max` on PULL).
 */
export async function handleStash(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  split: { readonly room: string; readonly path: string },
  query: URLSearchParams,
): Promise<void> {
  // A room that could escape the data directory is not a room this relay ever
  // issued; answer the same 404 rather than teaching the shape of the check.
  if (!ROOM_PATTERN.test(split.room)) {
    notFound(response)
    return
  }
  // The route is the path before the query. `split.path` keeps the query --
  // `splitRoomPath` only splits the room off -- and matching on it made every
  // `?max=` pull fall through to the default arm, which is a 404: a phone asking
  // for a page of letters was told its mailbox was empty on every launch.
  const route = split.path.split('?')[0] ?? split.path
  switch (route) {
    case '/stash/v1/put':
      await put(deps, request, response, split.room)
      return
    case '/stash/v1/pull':
      await pull(deps, request, response, split.room, query)
      return
    case '/stash/v1/ack':
      await ack(deps, request, response, split.room)
      return
    case '/stash/v1/device':
      await deleteDevice(deps, request, response, split.room)
      return
    case '/stash/v1/status':
      await status(deps, request, response, split.room)
      return
    default:
      notFound(response)
  }
}

/**
 * `PUT …/put` — one envelope from the computer.
 *
 * Authenticated by the tunnel credential, and the room it derives must be the
 * room in the path. That pairing is the whole authorisation model: only the
 * computer connected as this room may write to it, and it can only write to
 * itself.
 */
async function put(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  room: string,
): Promise<void> {
  if (request.method !== 'PUT') {
    methodNotAllowed(response, 'PUT')
    return
  }
  const owner = deps.tunnelRoomOf(request)
  if (owner === null) {
    writeJson(response, 401, { error: 'a tunnel credential is required' })
    return
  }
  if (owner !== room) {
    // A valid credential for a different room is a client bug, not a mailbox
    // miss: say so instead of pretending the mailbox does not exist.
    writeJson(response, 401, { error: 'the credential does not own this room' })
    return
  }

  const deviceId = headerOf(request, DEVICE_HEADER)
  if (deviceId === null || !DEVICE_PATTERN.test(deviceId)) {
    badRequest(response, `${DEVICE_HEADER} must be a safe 1-64 character id`)
    return
  }
  const sessionId = headerOf(request, SESSION_HEADER)
  if (
    sessionId === null ||
    sessionId.length > SESSION_MAX_CHARS ||
    /[\u0000-\u001f\u007f]/.test(sessionId)
  ) {
    badRequest(response, `${SESSION_HEADER} must be a bounded printable id`)
    return
  }
  const bundleId = headerOf(request, BUNDLE_HEADER)
  if (bundleId === null || !BUNDLE_PATTERN.test(bundleId)) {
    badRequest(response, `${BUNDLE_HEADER} must be a safe 1-64 character id`)
    return
  }
  const createdAt = Number(headerOf(request, CREATED_HEADER) ?? Number.NaN)
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) {
    badRequest(response, `${CREATED_HEADER} must be a positive integer of milliseconds`)
    return
  }
  const cred = headerOf(request, CRED_HEADER)
  if (cred === null || !CRED_PATTERN.test(cred)) {
    badRequest(response, `${CRED_HEADER} must be 64 lowercase hex characters`)
    return
  }

  // One envelope, and never more than the relay's general body cap.
  const limit = Math.min(deps.maxBodyBytes, STASH_MAX_BUNDLE_BYTES)
  const body = await readBody(request, limit)
  if (body === null) {
    writeJson(response, 413, { error: 'the envelope is over the size limit' })
    return
  }
  if (body.length === 0) {
    badRequest(response, 'the envelope is empty')
    return
  }

  if (!putAllowed(deps, room, deviceId)) {
    response.setHeader('retry-after', '1')
    writeJson(response, 429, { error: 'RATE_LIMITED', message: 'one put per device per second' })
    return
  }

  const meter = deps.admit(request, response, room, body.length)
  if (meter === null) return

  try {
    const outcome = await deps.store.put({
      room,
      deviceId,
      sessionId,
      bundleId,
      createdAt,
      cred,
      envelope: body,
    })
    if (outcome.expired > 0 || outcome.evicted > 0) {
      // Counts only: which session lost a letter, and how big it was, is the
      // one thing an operator must not be able to read out of the log.
      deps.log(`stash: put displaced ${outcome.expired + outcome.evicted} bundle(s)`)
    }
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'store'
    deps.log(`stash: a put could not be stored (${code})`)
    writeJson(response, 500, { error: 'the mailbox could not store that bundle' })
    return
  }
  const payload = { ok: true }
  deps.charge(meter, Buffer.byteLength(JSON.stringify(payload)))
  writeJson(response, 200, payload)
}

/**
 * `GET …/pull` — the oldest letters for a credential.
 *
 * No bundles, no matching credential and no such room all answer the same 404.
 */
async function pull(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  room: string,
  query: URLSearchParams,
): Promise<void> {
  if (request.method !== 'GET') {
    methodNotAllowed(response, 'GET')
    return
  }
  const cred = headerOf(request, CRED_HEADER)
  if (cred === null || !CRED_PATTERN.test(cred)) {
    notFound(response)
    return
  }
  const requested = Number(query.get('max') ?? STASH_PULL_MAX_BUNDLES)
  const max =
    Number.isFinite(requested) && requested >= 1
      ? Math.min(Math.floor(requested), STASH_PULL_MAX_BUNDLES)
      : STASH_PULL_MAX_BUNDLES

  const meter = deps.admit(request, response, room, 0)
  if (meter === null) return

  const bundles = await deps.store.pull(room, cred, max)
  if (bundles === null || bundles.length === 0) {
    notFound(response)
    return
  }
  const payload = {
    bundles: bundles.map((bundle) => ({
      bundleId: bundle.bundleId,
      sessionId: bundle.sessionId,
      createdAt: bundle.createdAt,
      bytes: bundle.bytes,
      envelope: bundle.envelope.toString('base64'),
    })),
  }
  const text = JSON.stringify(payload)
  deps.charge(meter, Buffer.byteLength(text))
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  response.end(text)
}

/** `POST …/ack` — the phone applied these bundles; delete them. */
async function ack(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  room: string,
): Promise<void> {
  if (request.method !== 'POST') {
    methodNotAllowed(response, 'POST')
    return
  }
  const cred = headerOf(request, CRED_HEADER)
  if (cred === null || !CRED_PATTERN.test(cred)) {
    notFound(response)
    return
  }
  const raw = await readBody(request, 256 * 1024)
  if (raw === null) {
    writeJson(response, 413, { error: 'ack body too large' })
    return
  }
  const parsed = parseJsonObject(raw.toString('utf8'))
  const ids = parsed?.['bundleIds']
  if (!Array.isArray(ids) || ids.length > MAX_ACK_IDS) {
    badRequest(response, 'bundleIds must be an array of at most 256 ids')
    return
  }
  const bundleIds = ids.filter((id): id is string => typeof id === 'string' && BUNDLE_PATTERN.test(id))

  const meter = deps.admit(request, response, room, 0)
  if (meter === null) return

  const deleted = await deps.store.ack(room, cred, bundleIds)
  if (deleted === null) {
    notFound(response)
    return
  }
  const payload = { deleted }
  deps.charge(meter, Buffer.byteLength(JSON.stringify(payload)))
  writeJson(response, 200, payload)
}

/** `DELETE …/device` — a revoked phone: drop its letters and its credential. */
async function deleteDevice(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  room: string,
): Promise<void> {
  if (request.method !== 'DELETE') {
    methodNotAllowed(response, 'DELETE')
    return
  }
  const owner = deps.tunnelRoomOf(request)
  if (owner === null) {
    writeJson(response, 401, { error: 'a tunnel credential is required' })
    return
  }
  if (owner !== room) {
    writeJson(response, 401, { error: 'the credential does not own this room' })
    return
  }
  const raw = await readBody(request, 4 * 1024)
  if (raw === null) {
    writeJson(response, 413, { error: 'body too large' })
    return
  }
  const deviceId = parseJsonObject(raw.toString('utf8'))?.['deviceId']
  if (typeof deviceId !== 'string' || !DEVICE_PATTERN.test(deviceId)) {
    badRequest(response, 'deviceId is required')
    return
  }

  const meter = deps.admit(request, response, room, 0)
  if (meter === null) return

  const deleted = await deps.store.removeDevice(room, deviceId)
  const payload = { deleted }
  deps.charge(meter, Buffer.byteLength(JSON.stringify(payload)))
  writeJson(response, 200, payload)
}

/**
 * `GET …/status` — count, bytes and oldest, for "should I pull?".
 *
 * Unlike PULL this answers 200 for a known credential with an empty mailbox: an
 * empty answer is the information the phone asked for, not a miss.
 */
async function status(
  deps: StashApiDeps,
  request: IncomingMessage,
  response: ServerResponse,
  room: string,
): Promise<void> {
  if (request.method !== 'GET') {
    methodNotAllowed(response, 'GET')
    return
  }
  const cred = headerOf(request, CRED_HEADER)
  if (cred === null || !CRED_PATTERN.test(cred)) {
    notFound(response)
    return
  }

  const meter = deps.admit(request, response, room, 0)
  if (meter === null) return

  const answer = await deps.store.status(room, cred)
  if (answer === null) {
    notFound(response)
    return
  }
  const payload = { count: answer.count, bytes: answer.bytes, oldest: answer.oldest }
  deps.charge(meter, Buffer.byteLength(JSON.stringify(payload)))
  writeJson(response, 200, payload)
}
