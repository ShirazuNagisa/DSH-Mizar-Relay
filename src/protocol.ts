/**
 * The tunnel wire vocabulary.
 *
 * These types are declared on both sides -- here and in the plugin's
 * `src/relay/protocol.ts` -- because they are separate packages with separate
 * builds, and a shared import would couple a deployed service to a plugin's
 * tsconfig. They are pinned instead by `relay/test/protocol.test.ts` and the
 * plugin's matching test, both decoding the same golden frames from
 * `protocol/fixtures/relay-tunnel.json`: two decoders reading one artifact is
 * what actually holds a contract, and it is the approach this repository already
 * uses for the Mizar protocol itself.
 *
 * Everything is JSON text. Frames are small and the traffic is request/response,
 * so base64 costs less than the complexity of a binary framing layer would.
 *
 * @module dsh-mizar-relay/protocol
 */

/** A request the phone made, on its way to the computer. */
export interface TunnelRequest {
  readonly t: 'req'
  readonly id: string
  readonly method: string
  /** Path **including** the `/mizar/v1` prefix, as the phone sent it. */
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  /** Base64 body, or `null` for none. */
  readonly body: string | null
}

/** The computer's answer to {@link TunnelRequest}. */
export interface TunnelResponse {
  readonly t: 'res'
  readonly id: string
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | null
}

/** Open a phone WebSocket through the tunnel. */
export interface TunnelStreamOpen {
  readonly t: 'ws-open'
  readonly id: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
}

/** The computer accepted the stream; the phone socket is upgraded. */
export interface TunnelStreamOpened {
  readonly t: 'ws-open-ok'
  readonly id: string
}

/** One message in either direction on an open stream. */
export interface TunnelStreamMessage {
  readonly t: 'ws-msg'
  readonly id: string
  /** Base64 payload. Text frames are UTF-8 bytes, like any other payload. */
  readonly data: string
  readonly binary: boolean
}

/** Either side closing a stream. */
export interface TunnelStreamClose {
  readonly t: 'ws-close'
  readonly id: string
  readonly code?: number
  readonly reason?: string
}

/** Liveness. Sent by the relay; the computer answers with the same id. */
export interface TunnelPing {
  readonly t: 'ping'
  readonly id: string
}

/** Liveness answer. */
export interface TunnelPong {
  readonly t: 'pong'
  readonly id: string
}

/**
 * Ask the computer to mint a Mizar token for one phone of the same account.
 *
 * The relay verifies the account session on both ends; the computer owns the
 * roster the token must satisfy. Only the computer can answer this.
 */
export interface TunnelProvision {
  readonly t: 'provision'
  readonly id: string
  /** The account both ends are signed in to. */
  readonly accountId: string
  /** The phone's own device id, so one phone keeps one token. */
  readonly phoneDeviceId: string
  /** What the computer's device list should call the phone. */
  readonly phoneName: string
  /** True when the caller is another desktop, not a phone. */
  readonly peer?: boolean
}

/** The computer's answer to {@link TunnelProvision}. */
export interface TunnelProvisionResult {
  readonly t: 'provision-result'
  readonly id: string
  /** The Mizar token the phone should present. */
  readonly token: string
}

/**
 * One device of the account was removed; the computer must drop what it holds
 * for it.
 *
 * A phone's pairing token lives on the computer, minted by the computer itself
 * (see {@link TunnelProvision}), so deleting the phone from the account is not
 * enough to kill it. The relay knows both ends share an account, so it says so
 * here the moment the roster changes rather than waiting for the phone's next
 * failed handshake.
 */
export interface TunnelDeviceRevoked {
  readonly t: 'device-revoked'
  /** The account both ends are signed in to. */
  readonly account: string
  /** The device id that left the roster. */
  readonly device: string
  /** Its platform (`ios`, `ipados`, `macos`, ...), so the computer can word its UI. */
  readonly platform: string
}

/** The first frame the relay sends after a tunnel authenticates. */
export interface TunnelWelcome {
  readonly t: 'welcome'
  /**
   * The room this tunnel serves.
   *
   * The relay derives it from the token rather than accepting one from the computer.
   * That keeps the derivation in exactly one place -- there is no second
   * implementation to drift -- and means a tunnel cannot claim a room belonging
   * to a different token.
   */
  readonly room: string
  readonly protocolVersion: number
}

/** Everything the relay may send to a computer. */
export type RelayToHost =
  | TunnelWelcome
  | TunnelRequest
  | TunnelStreamOpen
  | TunnelStreamMessage
  | TunnelStreamClose
  | TunnelPing
  | TunnelProvision
  | TunnelDeviceRevoked

/** Everything a computer may send to the relay. */
export type HostToRelay =
  | TunnelResponse
  | TunnelStreamOpened
  | TunnelStreamMessage
  | TunnelStreamClose
  | TunnelPong
  | TunnelProvisionResult
  | { readonly t: 'error'; readonly id: string; readonly message: string }

/** The tunnel protocol version. */
export const TUNNEL_PROTOCOL_VERSION = 1

/** The path a computer dials to establish its tunnel. */
export const TUNNEL_PATH = '/tunnel'

/** The prefix a phone dials. Everything after it is the room, then the Mizar path. */
export const ROOM_PREFIX = '/r/'

/** Parse a tunnel frame, refusing anything that is not an object with a known `t`. */
export function parseHostFrame(text: string): HostToRelay | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const t = (value as { t?: unknown }).t
  if (typeof t !== 'string') return null
  return value as HostToRelay
}

/** Parse a relay frame. */
export function parseRelayFrame(text: string): RelayToHost | null {
  return parseHostFrame(text) as RelayToHost | null
}

/**
 * Split a phone path into its room and the Mizar path behind it.
 *
 * `/r/ABCD1234/mizar/v1/ws` becomes `{room: 'ABCD1234', path: '/mizar/v1/ws'}`.
 * A path with no room, or an empty one, returns `null` -- the relay answers 404
 * rather than guessing, so a typo in a URL does not silently reach a machine.
 *
 * @param url - the request path, with or without a query string.
 * @returns the split, or `null` when the path is not a room path.
 */
export function splitRoomPath(url: string): { room: string; path: string } | null {
  if (!url.startsWith(ROOM_PREFIX)) return null
  const rest = url.slice(ROOM_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const room = rest.slice(0, slash)
  const path = rest.slice(slash)
  return path === '' ? null : { room, path }
}
