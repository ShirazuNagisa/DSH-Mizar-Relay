/**
 * One computer's tunnel, and the rooms they live in.
 *
 * A tunnel is a single outbound WebSocket carrying every phone request that computer
 * is serving. The multiplexing is deliberately thin -- an id, a promise, a timer
 * -- because the alternative, a real stream protocol with windows and flow
 * control, buys nothing for a workload that is request/response JSON.
 *
 * The behaviour that matters is what happens when the computer goes away. A dropped
 * tunnel must fail every in-flight request *immediately*: a phone showing a
 * spinner for thirty seconds and then a timeout is indistinguishable from a
 * broken app, and the honest answer ("the computer is not connected") is available
 * the moment the socket closes.
 *
 * @module dsh-mizar-relay/tunnel
 */
import type { WebSocket } from 'ws'
import { TUNNEL_PROTOCOL_VERSION, parseHostFrame } from './protocol.js'

/** What a caller gets back from a successful request. */
export interface ReplayResult {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  /** Base64 body, or `null`. */
  readonly body: string | null
}

/** Callbacks a phone WebSocket provides while it is bridged through a tunnel. */
export interface StreamHandlers {
  /** The computer accepted the upgrade; the phone socket may now be accepted. */
  readonly onOpened: () => void
  /** A message from the computer. */
  readonly onMessage: (data: Buffer, binary: boolean) => void
  /** The computer closed the stream. */
  readonly onClose: (code: number, reason: string) => void
  /** The tunnel failed before or during the stream. */
  readonly onError: (message: string) => void
}

/** A stream opened through the tunnel. */
export interface TunnelStream {
  /**
   * Send one message toward the computer.
   *
   * `false` means it did not go: the tunnel is closed, or its write buffer is
   * over the cap. Callers must not treat that as delivery -- a silently dropped
   * frame is a phone waiting out a full request timeout, and for an upload
   * chunk it is "chunk out of order" much later.
   */
  send(data: Buffer, binary: boolean): boolean
  /** Close the stream toward the computer. */
  close(code?: number, reason?: string): void
}

/** A token the computer minted for one phone. */
interface PendingProvision {
  readonly resolve: (token: string) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

/** One in-flight request. */
interface PendingRequest {
  readonly resolve: (result: ReplayResult) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

/** One open stream. */
interface PendingStream extends StreamHandlers {
  readonly timer: NodeJS.Timeout
}

/**
 * Make a close code safe to send.
 *
 * A close frame carries a code, and a few codes describe *the absence* of one:
 * 1005 is "no status received" and 1006 is "connection closed abnormally". They
 * are reported to a `close` handler but are reserved -- RFC 6455 says they must
 * never appear *in* a close frame, and `ws` throws a TypeError if you try. Since
 * a bridged socket forwards the code it was given, the far end has to be able to
 * receive one of these, and without this it takes the process down.
 *
 * Anything reserved or unknown becomes 1000: the peer learns the stream closed
 * and loses only the detail of why, which is better than losing the connection.
 *
 * @param code - the code a socket reported, if any.
 * @returns a code that is legal to send.
 */
export function saneCloseCode(code: number | undefined): number {
  if (code === undefined) return 1000
  if (code === 1000) return 1000
  // Everything RFC 6455 defines as sendable. 1004, 1005, 1006 and 1015 are
  // deliberately absent: they are reserved.
  if (code >= 1001 && code <= 1003) return code
  if (code >= 1007 && code <= 1011) return code
  if (code >= 3000 && code <= 4999) return code
  return 1000
}

/** Bytes `ws` will accept in a close frame's reason. */
const MAX_CLOSE_REASON_BYTES = 123

/**
 * Make a close reason safe to send.
 *
 * The sibling of {@link saneCloseCode}, and needed for the same reason: a
 * bridged socket forwards the reason it was given, and `ws` throws a
 * `RangeError` -- synchronously, out of `WebSocket.close()` -- for a reason
 * longer than 123 bytes. The original frame may be perfectly legal on the way
 * in (a close frame's payload is capped at 125 bytes, so this cannot arrive from
 * a conforming phone), but the computer is the other end of the tunnel and its
 * frames are not trusted: this relay accepts any well-formed credential, so
 * anyone may be a computer.
 *
 * The cut is made on a character boundary, because a reason truncated mid
 * codepoint decodes to U+FFFD and re-encodes to three bytes, which can push the
 * result back over the limit it was cut to.
 *
 * @param reason - the reason a peer reported.
 * @returns a reason that is legal to send.
 */
export function saneCloseReason(reason: string | undefined): string {
  if (reason === undefined || reason === '') return ''
  const bytes = Buffer.from(reason, 'utf8')
  if (bytes.length <= MAX_CLOSE_REASON_BYTES) return reason

  let end = MAX_CLOSE_REASON_BYTES
  // Back up over continuation bytes (0b10xxxxxx) to the start of a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  const cut = bytes.subarray(0, end).toString('utf8')
  // A cut before a lead byte is lossless, so this only fires if the encoding
  // was already not what it claimed to be.
  return Buffer.byteLength(cut, 'utf8') > MAX_CLOSE_REASON_BYTES ? cut.slice(0, -1) : cut
}

/**
 * Keep only the string entries of a header record.
 *
 * `parseHostFrame` narrows the envelope and nothing else, so every field of a
 * frame from the computer is a value of unknown type by the time it is used. A
 * headers object carrying a number would otherwise reach Node's response
 * writer, which validates header values and throws out of an async handler.
 *
 * @param value - the frame's `headers`.
 * @returns the usable headers.
 */
function headerRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[name] = entry
  }
  return out
}

/** Whether a value is an HTTP status a response may carry. */
function httpStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null
}

/** A tunnel that is not connected cannot serve anything. */
export class TunnelGoneError extends Error {
  constructor(message = 'the computer is not connected to the relay') {
    super(message)
    this.name = 'TunnelGoneError'
  }
}

/** A request that outlived its deadline. */
export class TunnelTimeoutError extends Error {
  constructor(message = 'the computer did not answer in time') {
    super(message)
    this.name = 'TunnelTimeoutError'
  }
}

/** The desktop does not implement read-only bootstrap provisioning. */
export class BootstrapReadUnsupportedError extends Error {
  constructor() {
    super('this computer does not support read-only bootstrap provisioning')
    this.name = 'BootstrapReadUnsupportedError'
  }
}

/** The tunnel feature a desktop must advertise before `provision-read` is sent. */
export const BOOTSTRAP_READ_FEATURE = 'bootstrap-read.v1'

/** The host-only discovery scope used before selecting an installed engine. */
export const BOOTSTRAP_DISCOVERY_ENGINE = 'discovery'

/** Engines the bootstrap-read route may request. */
export function isBootstrapReadEngine(engine: string): boolean {
  return engine === BOOTSTRAP_DISCOVERY_ENGINE
    || engine === 'dsh'
    || engine === 'claude'
    || engine === 'codex'
    || engine === 'opencode'
    || engine === 'grok'
}

/** The transport a room speaks to its computer over. */
export interface TunnelSocket {
  send(text: string): void
  /**
   * Send one binary message, when the host supports framed `ws-msg`.
   *
   * Optional so a test double, or a socket that predates the capability, keeps
   * working: without it the tunnel encodes `ws-msg` as JSON + base64, which is
   * what every relay did before 0.3.7.
   */
  sendBytes?(data: Buffer): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: Buffer) => void): void
  on(event: 'close', listener: () => void): void
  on(event: 'error', listener: (error: Error) => void): void
  readonly bufferedAmount: number
}

/** The first byte of a binary tunnel frame: a `ws-msg`. */
export const FRAME_WS_MSG = 0x01

/**
 * Encode one `ws-msg` as a binary frame.
 *
 * The JSON + base64 encoding at 33% overhead and two full passes over every
 * byte was the largest fixed cost of a history download through the relay, and
 * it is pure waste on the hop that already knows the payload is a WebSocket
 * message. A frame is a kind byte, a length-prefixed id, a flags byte and the
 * payload -- no escaping, no base64, no outer JSON.
 *
 * @param id - the tunnel stream id, ASCII and short (`r12`).
 * @param binary - whether the payload was a binary WebSocket message.
 * @param payload - the message body.
 * @returns the bytes to send on the tunnel socket.
 */
export function encodeWsMsg(id: string, binary: boolean, payload: Buffer): Buffer {
  const idBytes = Buffer.from(id, 'utf8')
  if (idBytes.length > 255) throw new RangeError('a tunnel stream id must fit in one byte')
  return Buffer.concat([
    Buffer.from([FRAME_WS_MSG, idBytes.length]),
    idBytes,
    Buffer.from([binary ? 1 : 0]),
    payload,
  ])
}

/**
 * Decode one binary `ws-msg` frame.
 *
 * Returns `null` rather than throwing: this runs inside the tunnel's `message`
 * handler, where one malformed frame from one computer must not take the relay
 * down for every other room.
 *
 * @param data - the frame.
 * @returns the id, the payload and its kind, or `null`.
 */
export function decodeWsMsg(data: Buffer): { id: string; binary: boolean; payload: Buffer } | null {
  if (data.length < 3 || data[0] !== FRAME_WS_MSG) return null
  const idLength = data[1]!
  const start = 2 + idLength
  if (idLength === 0 || data.length < start + 1) return null
  const id = data.subarray(2, start).toString('utf8')
  const binary = data[start] === 1
  return { id, binary, payload: data.subarray(start + 1) }
}

/** One computer's tunnel. */
export class Tunnel {
  readonly #socket: TunnelSocket
  readonly #requestTimeoutMs: number
  readonly #maxBufferedBytes: number
  /**
   * Whether this tunnel's host advertised binary `ws-msg` frames.
   *
   * Per tunnel, not global: a computer running an older build does not send the
   * upgrade header, and must keep receiving the JSON + base64 spelling it
   * understands. A relay newer than the computer is a normal state during a
   * rollout.
   */
  readonly #binary: boolean
  readonly #bootstrapRead: boolean
  readonly #pendingRequests = new Map<string, PendingRequest>()
  readonly #pendingStreams = new Map<string, PendingStream>()
  readonly #pendingProvisions = new Map<string, PendingProvision>()
  #nextId = 0
  #closed = false
  #lastPong = Date.now()

  /**
   * @param socket - the host's WebSocket, already authenticated.
   * @param requestTimeoutMs - how long a request may wait for the computer.
   * @param maxBufferedBytes - drop rather than queue past this, so one slow computer
   *   cannot grow the relay's memory without bound.
   * @param binary - whether the host advertised binary `ws-msg` frames.
   * @param bootstrapRead - whether the host advertises read-only bootstrap provisioning.
   */
  constructor(
    socket: TunnelSocket,
    requestTimeoutMs: number,
    maxBufferedBytes = 8 * 1024 * 1024,
    binary = false,
    bootstrapRead = false,
  ) {
    this.#socket = socket
    this.#requestTimeoutMs = requestTimeoutMs
    this.#maxBufferedBytes = maxBufferedBytes
    this.#binary = binary && typeof socket.sendBytes === 'function'
    this.#bootstrapRead = bootstrapRead

    socket.on('message', (data: Buffer) => this.#receive(data))
    socket.on('close', () => this.#failEverything('the tunnel closed'))
    socket.on('error', () => this.#failEverything('the tunnel errored'))
  }

  /** Whether this tunnel carries `ws-msg` as binary frames. */
  get binaryFrames(): boolean {
    return this.#binary
  }

  /** Whether this tunnel can still carry traffic. */
  get alive(): boolean {
    return !this.#closed
  }

  /** Whether this desktop advertises the dedicated read-only provisioning opcode. */
  get supportsBootstrapRead(): boolean {
    return this.#bootstrapRead
  }

  /** How many phone requests are waiting on the computer right now. */
  get inFlight(): number {
    return this.#pendingRequests.size + this.#pendingStreams.size
  }

  /**
   * Ask the computer to mint a Mizar token for one phone of its account.
   *
   * The relay cannot mint one itself: the token is checked by the computer, and
   * only the computer holds the roster. This is the handshake that makes an
   * account-scoped connection possible without a pairing code.
   *
   * @param accountId - the account both ends are signed in to.
   * @param phoneDeviceId - the phone's own device id, so the computer can keep
   *   one token per phone instead of one per connection.
   * @param phoneName - what to call the phone in the computer's device list.
   * @returns the token the phone should present.
   */
  async provision(
    accountId: string,
    phoneDeviceId: string,
    phoneName: string,
    engine?: string,
    peer = false,
  ): Promise<string> {
    if (this.#closed) throw new TunnelGoneError()

    const id = this.#allocate()
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingProvisions.delete(id)
        reject(new TunnelTimeoutError())
      }, this.#requestTimeoutMs)
      timer.unref?.()

      this.#pendingProvisions.set(id, { resolve, reject, timer })

      if (
        !this.#write({
          t: 'provision',
          id,
          accountId,
          phoneDeviceId,
          phoneName,
          ...(engine === undefined || engine === '' ? {} : { engine }),
          ...(peer ? { peer: true } : {}),
        })
      ) {
        clearTimeout(timer)
        this.#pendingProvisions.delete(id)
        reject(new TunnelGoneError('the tunnel is congested'))
      }
    })
  }

  /**
   * Ask a capable desktop for one short-lived read-only bootstrap token.
   *
   * This uses a different opcode. A desktop that did not advertise the feature
   * is rejected before any frame is written, so an old build can never reach its
   * normal writable-token path.
   */
  async provisionBootstrapRead(
    accountId: string,
    phoneDeviceId: string,
    phoneName: string,
    engine: string,
    ttlMs: number,
  ): Promise<string> {
    if (!this.#bootstrapRead) throw new BootstrapReadUnsupportedError()
    if (this.#closed) throw new TunnelGoneError()

    const id = this.#allocate()
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingProvisions.delete(id)
        reject(new TunnelTimeoutError())
      }, this.#requestTimeoutMs)
      timer.unref?.()
      this.#pendingProvisions.set(id, { resolve, reject, timer })

      if (
        !this.#write({
          t: 'provision-read',
          id,
          accountId,
          phoneDeviceId,
          phoneName,
          engine,
          ttlMs,
        })
      ) {
        clearTimeout(timer)
        this.#pendingProvisions.delete(id)
        reject(new TunnelGoneError('the tunnel is congested'))
      }
    })
  }

  /**
   * Ask the computer to prove it is still there.
   *
   * A tunnel can be half-open -- the computer's process is gone, or a NAT mapping
   * expired, and nothing has noticed because no traffic was flowing. Without
   * this the relay would keep routing to a socket that accepts writes and never
   * answers, and every phone request would spend its full timeout learning that.
   *
   * @param id - a correlation id echoed in the pong.
   */
  ping(id: string): void {
    this.#write({ t: 'ping', id })
  }

  /**
   * Whether the computer has answered recently enough to keep serving.
   * @param idleMs - how long silence is tolerated.
   * @returns whether the tunnel is still considered live.
   */
  responsiveWithin(idleMs: number): boolean {
    return Date.now() - this.#lastPong <= idleMs
  }

  /**
   * Send one request to the computer and wait for its answer.
   *
   * @param method - the HTTP method.
   * @param path - the Mizar path, including its `/mizar/v1` prefix.
   * @param headers - request headers to carry through.
   * @param body - base64 body, or `null`.
   * @returns the computer's answer.
   * @throws {TunnelGoneError} when the tunnel is not connected.
   * @throws {TunnelTimeoutError} when the computer does not answer in time.
   */
  async request(
    method: string,
    path: string,
    headers: Readonly<Record<string, string>>,
    body: string | null,
  ): Promise<ReplayResult> {
    if (this.#closed) throw new TunnelGoneError()

    const id = this.#allocate()
    return await new Promise<ReplayResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(id)
        reject(new TunnelTimeoutError())
      }, this.#requestTimeoutMs)
      timer.unref?.()

      this.#pendingRequests.set(id, { resolve, reject, timer })

      if (!this.#write({ t: 'req', id, method, path, headers, body })) {
        clearTimeout(timer)
        this.#pendingRequests.delete(id)
        reject(new TunnelGoneError('the tunnel is congested'))
      }
    })
  }

  /**
   * Open a stream -- a phone WebSocket -- through the tunnel.
   *
   * @param path - the Mizar path.
   * @param headers - upgrade headers to carry through.
   * @param handlers - where the stream's events go.
   * @returns a handle for sending and closing, or `null` when the tunnel is gone.
   */
  openStream(
    path: string,
    headers: Readonly<Record<string, string>>,
    handlers: StreamHandlers,
  ): TunnelStream | null {
    if (this.#closed) return null

    const id = this.#allocate()
    const timer = setTimeout(() => {
      if (this.#pendingStreams.delete(id)) {
        // Tell the computer too. Without this the local socket it may still be
        // dialling has nobody waiting for it, and both ends keep a stream entry
        // until the whole tunnel reconnects.
        this.#write({ t: 'ws-close', id, code: 1001, reason: 'the phone went away' })
        handlers.onError('the computer did not accept the stream in time')
      }
    }, this.#requestTimeoutMs)
    timer.unref?.()

    this.#pendingStreams.set(id, { ...handlers, timer })

    if (!this.#write({ t: 'ws-open', id, path, headers })) {
      clearTimeout(timer)
      this.#pendingStreams.delete(id)
      handlers.onError('the tunnel is congested')
      return null
    }

    return {
      send: (data, binary) => {
        // The frame path that carries every conversation byte. Binary when the
        // host advertised it: no base64, no outer JSON, one pass over the
        // payload instead of three.
        if (this.#binary && this.#writeBytes(encodeWsMsg(id, binary, data))) return true
        return this.#write({ t: 'ws-msg', id, data: data.toString('base64'), binary })
      },
      close: (code, reason) => {
        const safe = saneCloseCode(code)
        const safeReason = saneCloseReason(reason)
        this.#write({
          t: 'ws-close',
          id,
          code: safe,
          ...(safeReason === '' ? {} : { reason: safeReason }),
        })
        this.#dropStream(id, safe, safeReason)
      },
    }
  }

  /**
   * Send one control frame to the computer, without waiting for an answer.
   *
   * The frames this carries are advice -- "a device of your account was
   * removed" -- so a closed or congested tunnel is not an error: the computer
   * learns the same fact from its next `/me`, and failing a request over a
   * notice nobody asked for would be worse than dropping it.
   *
   * @param frame - the frame to send.
   */
  notify(frame: Record<string, unknown>): void {
    this.#write(frame)
  }

  /** Close the tunnel. In-flight work fails rather than hanging. */
  close(code = 1000, reason = 'relay shutting down'): void {
    this.#socket.close(code, reason)
    this.#failEverything(reason)
  }

  /** A fresh id. Prefixed so a log line says which tunnel it came from. */
  #allocate(): string {
    this.#nextId += 1
    return `r${this.#nextId}`
  }

  /** Write a frame, refusing rather than queueing past the buffer cap. */
  #write(frame: unknown): boolean {
    if (this.#closed) return false
    if (this.#socket.bufferedAmount > this.#maxBufferedBytes) return false
    try {
      this.#socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  /** Write one binary frame, refusing rather than queueing past the buffer cap. */
  #writeBytes(data: Buffer): boolean {
    if (this.#closed || !this.#binary) return false
    if (this.#socket.bufferedAmount > this.#maxBufferedBytes) return false
    try {
      this.#socket.sendBytes?.(data)
      return true
    } catch {
      return false
    }
  }

  /** Route one frame from the computer. */
  #receive(data: Buffer): void {
    // A binary frame is a `ws-msg` and nothing else; every control frame stays
    // JSON. A host that did not advertise the capability never sends one, so a
    // stale build cannot be fed a framing it cannot parse.
    if (this.#binary && data.length > 0 && data[0] === FRAME_WS_MSG) {
      const decoded = decodeWsMsg(data)
      if (decoded === null) return
      const stream = this.#pendingStreams.get(decoded.id)
      if (stream === undefined) return
      stream.onMessage(decoded.payload, decoded.binary)
      return
    }

    const frame = parseHostFrame(data.toString('utf8'))
    if (frame === null) return
    const id = (frame as { id?: unknown }).id
    if (typeof id !== 'string') return

    switch (frame.t) {
      case 'provision-result': {
        const pending = this.#pendingProvisions.get(id)
        if (pending === undefined) return
        this.#pendingProvisions.delete(id)
        clearTimeout(pending.timer)
        const token = (frame as { token?: unknown }).token
        if (typeof token !== 'string' || token === '') {
          pending.reject(new Error('the computer did not return a token'))
          return
        }
        pending.resolve(token)
        return
      }
      case 'res': {
        const pending = this.#pendingRequests.get(id)
        if (pending === undefined) return // a late answer to a timed-out request
        clearTimeout(pending.timer)
        this.#pendingRequests.delete(id)
        // Every field is checked here rather than trusted: a status the HTTP
        // layer cannot write, or a body that is not base64 text, would throw
        // somewhere far from this frame and fail a request nobody can trace.
        pending.resolve({
          status: httpStatus(frame.status) ?? 502,
          headers: headerRecord(frame.headers),
          body: typeof frame.body === 'string' ? frame.body : null,
        })
        return
      }
      case 'ws-open-ok': {
        const stream = this.#pendingStreams.get(id)
        if (stream === undefined) return
        clearTimeout(stream.timer)
        stream.onOpened()
        return
      }
      case 'ws-msg': {
        const stream = this.#pendingStreams.get(id)
        if (stream === undefined) return
        // `Buffer.from(5, 'base64')` throws a TypeError, and this runs inside
        // the tunnel socket's `message` handler, where nothing catches it: one
        // malformed frame from one computer would take the whole relay down.
        if (typeof frame.data !== 'string') return
        stream.onMessage(Buffer.from(frame.data, 'base64'), frame.binary === true)
        return
      }
      case 'ws-close': {
        this.#dropStream(id, saneCloseCode(frame.code), saneCloseReason(frame.reason))
        return
      }
      case 'error': {
        const message = typeof frame.message === 'string' ? frame.message : 'the computer reported an error'
        const request = this.#pendingRequests.get(id)
        if (request !== undefined) {
          clearTimeout(request.timer)
          this.#pendingRequests.delete(id)
          request.reject(new Error(message))
          return
        }
        const provision = this.#pendingProvisions.get(id)
        if (provision !== undefined) {
          clearTimeout(provision.timer)
          this.#pendingProvisions.delete(id)
          provision.reject(new Error(message))
          return
        }
        const stream = this.#pendingStreams.get(id)
        if (stream !== undefined) {
          clearTimeout(stream.timer)
          this.#pendingStreams.delete(id)
          stream.onError(message)
        }
        return
      }
      case 'pong':
        this.#lastPong = Date.now()
        return
      default:
        return
    }
  }

  /** Forget a stream and tell its phone socket. */
  #dropStream(id: string, code: number, reason: string): void {
    const stream = this.#pendingStreams.get(id)
    if (stream === undefined) return
    clearTimeout(stream.timer)
    this.#pendingStreams.delete(id)
    stream.onClose(code, reason)
  }

  /**
   * Fail everything outstanding.
   *
   * Called on close and on error. Every waiter is settled here rather than left
   * to its own timer, because "the computer disconnected" is known now and a phone
   * should not spend the next thirty seconds learning it.
   *
   * @param reason - what to tell the waiters.
   */
  #failEverything(reason: string): void {
    if (this.#closed) return
    this.#closed = true

    for (const [, pending] of this.#pendingRequests) {
      clearTimeout(pending.timer)
      pending.reject(new TunnelGoneError(reason))
    }
    this.#pendingRequests.clear()

    for (const [id, stream] of this.#pendingStreams) {
      clearTimeout(stream.timer)
      this.#pendingStreams.delete(id)
      stream.onError(reason)
    }

    for (const [, pending] of this.#pendingProvisions) {
      clearTimeout(pending.timer)
      pending.reject(new TunnelGoneError(reason))
    }
    this.#pendingProvisions.clear()
  }
}

/** The rooms currently served, keyed by room id. */
export class RoomRegistry {
  readonly #rooms = new Map<string, Tunnel>()

  /** How many computers are connected. */
  get size(): number {
    return this.#rooms.size
  }

  /** The room ids currently served. */
  get rooms(): readonly string[] {
    return [...this.#rooms.keys()]
  }

  /** Phone requests waiting on a computer right now, across every room. */
  get inFlight(): number {
    let total = 0
    for (const tunnel of this.#rooms.values()) total += tunnel.inFlight
    return total
  }

  /**
   * Attach a tunnel to a room, replacing any previous one.
   *
   * A computer that reconnects after a network blip arrives as a new socket while the
   * old one may still be half-open. Replacing is right: the newer connection is
   * the one the computer is listening on, and keeping both would split phone requests
   * across two sockets where only one is read.
   *
   * @param room - the room id.
   * @param tunnel - the tunnel to serve it.
   * @returns the tunnel that was displaced, if any.
   */
  register(room: string, tunnel: Tunnel): Tunnel | undefined {
    const previous = this.#rooms.get(room)
    this.#rooms.set(room, tunnel)
    return previous
  }

  /**
   * Detach a tunnel, if it is still the current one.
   *
   * The identity check matters: a stale socket closing after its replacement
   * registered must not evict the live tunnel.
   *
   * @param room - the room id.
   * @param tunnel - the tunnel that is going away.
   * @returns whether it was the current one.
   */
  remove(room: string, tunnel: Tunnel): boolean {
    if (this.#rooms.get(room) !== tunnel) return false
    this.#rooms.delete(room)
    return true
  }

  /** The tunnel serving a room, if any. */
  get(room: string): Tunnel | undefined {
    return this.#rooms.get(room)
  }

  /** Close every tunnel. */
  closeAll(): void {
    for (const tunnel of this.#rooms.values()) tunnel.close()
    this.#rooms.clear()
  }
}

export { TUNNEL_PROTOCOL_VERSION }
