/**
 * The relay.
 *
 * A computer opens one outbound WebSocket to `/tunnel` and is thereafter reachable at
 * `/r/<room>/...` by anything that can reach this server. Requests are replayed
 * over that socket; a phone WebSocket is bridged through it. Nothing about the
 * Mizar protocol is interpreted here -- the relay moves bytes and does not know
 * what a session is. That is what keeps the trust boundary where it belongs: the
 * plugin authenticates the phone exactly as it would on a LAN.
 *
 * Two behaviours are worth reading the code for:
 *
 *   - **The upgrade is deferred.** A phone WebSocket is not accepted until the
 *     computer has accepted it, so an unreachable computer produces an HTTP error rather
 *     than a socket that opens and immediately dies. The two look identical in a
 *     client's logs and only one of them is diagnosable.
 *   - **A room with no tunnel is a 404, and the same 404 as a room that never
 *     existed.** Telling the difference would let anybody enumerate which computers
 *     are online.
 *
 * @module dsh-mizar-relay/index
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { createSocket, type Socket as UdpSocket } from 'node:dgram'
import { pathToFileURL } from 'node:url'
import { startStunServer } from './stun.js'
import { UdpGuard } from './udp-guard.js'
import { WebSocketServer, type WebSocket } from 'ws'
import { ApnsClient } from './apns.js'
import type { PublicUser } from './accounts/types.js'
import { AccountApi } from './accounts/api.js'
import { desktopDirectory } from './accounts/desktop-directory.js'
import { AdminApi } from './accounts/admin.js'
import { Enforcement } from './accounts/enforcement.js'
import { PaidGate, isGateExempt, type GateDecision } from './accounts/gate.js'
import { callerDeviceId, identityFor, isPrivateHeader } from './accounts/identity.js'
import { parseHash } from './accounts/passwords.js'
import { DataQuota, type QuotaDecision } from './accounts/quota.js'
import { AccountStore } from './accounts/store.js'
import { SPIKE_MIN_BYTES, TrafficLedger, isValidDay, isValidIdentity } from './accounts/traffic.js'
import { VerificationCodes } from './accounts/verification.js'
import { addressGroup, clientAddress } from './client-address.js'
import {
  gateStartupChecks,
  loadConfig,
  resolveAbuse,
  type AbuseLimits,
  type RelayConfig,
} from './config.js'
import { FcmClient } from './fcm.js'
import { AnnouncementError, AnnouncementStore } from './announcements/store.js'
import { SurveyError, SurveyStore } from './surveys/store.js'
import { SurveyClient } from './surveys/client.js'
import { handleDatasetIngest } from './dataset/ingest.js'
import { lanCaFromEnvironment, type LanCA } from './accounts/lan.js'
import { handleDatasetReceive } from './dataset/receive.js'
import { parseJsonObject, readBody, writeHtml, writeJson } from './http.js'
import { handleStash } from './stash/api.js'
import { StashStore } from './stash/store.js'
import { handleMailRequest, MAIL_PATH } from './mail/api.js'
import { MailClient } from './mail/client.js'
import { MailService } from './mail/service.js'
import { SmtpMailTransport } from './mail/smtp.js'
import { TencentMailTransport } from './mail/tencent.js'
import { deliver, deliverActivity, deliverActivityPresence, PushRegistry, readActivity, readDevice, readNotification } from './push.js'
import { deriveRoom, secretsEqual } from './room.js'
import {
  BOOTSTRAP_READ_FEATURE,
  RoomRegistry,
  Tunnel,
  isBootstrapReadEngine,
  saneCloseCode,
  type TunnelStream,
} from './tunnel.js'
import { createSelfHostApi, DesktopDirectory, UpdateMonitor, readDeviceHeaders } from './selfhost.js'
import { renderSetupPage, SETUP_CSP } from './setup.js'
import { RELAY_VERSION } from './version.js'
import {
  ROOM_PREFIX,
  TUNNEL_PATH,
  TUNNEL_PROTOCOL_VERSION,
  splitRoomPath,
  type TunnelDeviceRevoked,
} from './protocol.js'

/** Path prefix of the push API. */
const PUSH_PREFIX = '/push/v1/'

/**
 * Where a phone holds its announcement socket.
 *
 * On the *tunnel* origin, not the account API: an upgrade cannot be proxied by
 * the account relay's `fetch`-based forwarder, so the socket has to be answered
 * by the relay that holds the accounts. `/account/v1/announcements` is the
 * polling twin for a client that cannot hold a socket.
 */
const ANNOUNCEMENT_PATH = '/app/v1/announcements'

/** Largest push request body. A notification is a few hundred bytes. */
const MAX_PUSH_BODY_BYTES = 64 * 1024

/** Headers that describe this hop rather than the request. */
const HOP_BY_HOP = new Set([
  'connection',
  'upgrade',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
])

/** Largest `Authorization: Bearer` prefix, so a huge header cannot be used to stall. */
const BEARER_PREFIX = 'bearer '

/** A running relay. */
export interface Relay {
  /** The port it actually bound, which differs from the config when 0 was asked for. */
  readonly port: number
  /** The private relay-to-relay port, or `null` when this relay has no such listener. */
  readonly internalPort: number | null
  /** Stop listening and close every tunnel. */
  close(): Promise<void>
}

/** Injectable dependencies, used by tests to keep clocks and networks still. */
export interface RelayDependencies {
  readonly now?: () => number
  readonly fetchImpl?: typeof fetch
  readonly passwordParams?: import('./accounts/passwords.js').ScryptParams
  readonly appstoreRoots?: readonly string[]
  /** The account CA for LAN device certificates; absent leaves LAN off. */
  readonly lanCA?: LanCA | null
  /** Where the offline stash lives; tests point it at a temporary directory. */
  readonly stashDataDir?: string
}

/** The headers worth carrying to the computer: everything that describes the request. */
function forwardableHeaders(request: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue
    if (isPrivateHeader(name)) continue
    if (typeof value === 'string') out[name] = value
    else if (Array.isArray(value)) out[name] = value.join(', ')
  }
  return out
}

/** Extract the bearer token from an upgrade request. */

/** The `x-mizar-client-id` header, when it is a non-empty string. */
function clientIdOf(request: IncomingMessage): string | null {
  const value = request.headers['x-mizar-client-id']
  return typeof value === 'string' && value !== '' ? value : null
}

/** A request body, or null when it is over the shared limit. */
async function bodyBytes(request: IncomingMessage): Promise<Buffer | null> {
  return readBody(request, 1 << 20)
}

/** A JSON request body, or null when it is absent or unparsable. */
async function bodyJson(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  const bytes = await bodyBytes(request)
  if (bytes === null || bytes.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization
  if (typeof header !== 'string') return null
  if (header.toLowerCase().startsWith(BEARER_PREFIX)) {
    return header.slice(BEARER_PREFIX.length).trim()
  }
  return null
}

/**
 * Build the APNs client, or say why push is off.
 *
 * @param config - the `apns` block, which is present but may be unusable.
 * @param log - where to report.
 * @returns the client, or `null` when its key could not be read.
 */
function createApnsOrWarn(
  config: NonNullable<RelayConfig['apns']>,
  log: (message: string) => void,
): ApnsClient | null {
  try {
    return new ApnsClient(config, log)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(
      `relay: push is off — the configured Apple key could not be read (${message}). ` +
        'Replace apns.key in relay.config.json with the .p8 Apple gave you, or remove the apns block.',
    )
    return null
  }
}

/**
 * Build the FCM client, or say why push to Android is off.
 *
 * Same rule as APNs: a malformed service account costs push, not the tunnel.
 *
 * @param config - the `fcm` block, which is present but may be unusable.
 * @param log - where to report.
 * @returns the client, or `null` when its key could not be read.
 */
function createFcmOrWarn(
  config: NonNullable<RelayConfig['fcm']>,
  log: (message: string) => void,
): FcmClient | null {
  try {
    return new FcmClient(config, log)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(
      `relay: push to Android is off — the configured FCM service account could not be read (${message}). ` +
        'Replace fcm.serviceAccount / fcm.serviceAccountFile in relay.config.json with the JSON Firebase gave you, or remove the fcm block.',
    )
    return null
  }
}

/**
 * How often each bridged phone socket is pinged, in ms — and, twice over, how
 * long it may stay silent before the relay drops it.
 *
 * The tunnels have an application-level ping and the phones used to have
 * nothing, and the gap showed in the field: a phone that is only waiting for
 * the computer's answer sends nothing, so a proxy that closes idle connections
 * — nginx's sixty-second read-timeout default — kills the leg mid-request, and
 * the phone spends its own request timeout reconnecting for an answer that was
 * never coming down the old socket. Thirty seconds feeds every standard proxy
 * comfortably.
 *
 * The ping is protocol-level rather than a frame: every WebSocket peer answers
 * it below the application (iOS's `URLSessionWebSocketTask` and Android's
 * OkHttp both do), so it costs the phone nothing and says nothing to the Mizar
 * protocol this relay declines to interpret.
 */
function phoneKeepaliveMs(): number {
  return Math.max(
    1_000,
    Number(process.env['MIZAR_RELAY_PHONE_KEEPALIVE']) || 30_000,
  )
}

/**
 * Start the relay.
 *
 * @param config - the resolved configuration.
 * @param log - where to report.
 * @returns the running relay.
 */
export async function startRelay(
  config: RelayConfig,
  log: (message: string) => void = console.log,
  deps: RelayDependencies = {},
): Promise<Relay> {
  const rooms = new RoomRegistry()
  /** Live tunnels per source address. Not a security boundary, a resource one. */
  const tunnelsPerIp = new Map<string, number>()
  // `ws` defaults to a 100 MiB payload, so the configured limits were applied
  // only after the whole frame had been allocated. The bound here is the
  // largest legitimate frame: a tunnel HTTP body or a bridged message, with the
  // base64/JSON wrapper's headroom.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Math.max(config.maxBodyBytes, config.maxMessageBytes) * 2,
  })
  /** The data-plane abuse limits, resolved once and used by the meter and the probe. */
  const abuse: AbuseLimits = resolveAbuse(config)
  /** Every room's notification endpoints. See `push.ts` for why this is memory. */
  const pushRegistry = new PushRegistry()
  // A key that will not parse is a configuration mistake, not a reason for the
  // tunnel to be down: the relay's whole job -- letting a phone reach a computer --
  // needs nothing from Apple or Google, and an operator who pasted a key with the
  // wrong newlines in it should be told so, not given a service that exits at start-up.
  //
  // Measured on the shipped bundle: the example config's placeholder key made
  // `createPrivateKey` throw `ERR_OSSL_UNSUPPORTED` out of `startRelay`, so a
  // fresh install following the deployment notes never listened at all. The FCM
  // service account goes through the same guard for the same reason.
  const apns =
    config.apns === null ? null : createApnsOrWarn(config.apns, log)
  const fcm = config.fcm === null ? null : createFcmOrWarn(config.fcm, log)
  /** Whether this relay can notify anybody at all, on any platform. */
  const pushEnabled = apns !== null || fcm !== null
  /** Phone sockets waiting for the computer to accept their upgrade. */
  // The upgrade socket is a Duplex, not a net.Socket: `ws` accepts whatever the
  // HTTP server hands over, and typing it as a Socket made every use of it an error.
  const waiting = new Set<{ socket: Duplex; timer: NodeJS.Timeout }>()
  /** Phone sockets (or in-flight upgrades) held by each room, for the per-room cap. */
  const phoneSlots = new Map<string, number>()

  // The account service and the traffic ledger are created before the HTTP
  // server so every route below closes over the same instance. A relay with
  // accounts disabled still has a ledger when it is configured to report to the
  // account relay; it simply keeps it in memory and stores no files.
  const accountsConfig = config.accounts
  if (accountsConfig?.enabled === true && parseHash(accountsConfig.adminPasswordHash) === null) {
    throw new Error(
      'accounts.enabled requires a valid adminPasswordHash; run the installer or the account CLI to generate one',
    )
  }
  // `loadConfig` already refuses this, but a caller can hand `startRelay` a
  // config it built itself -- and a gate with no store would report itself as
  // enforcing while letting everybody through.
  if (accountsConfig !== null && accountsConfig.paidGate.mode !== 'off' && !accountsConfig.enabled) {
    throw new Error(
      `accounts.paidGate.mode is "${accountsConfig.paidGate.mode}" but accounts.enabled is false; ` +
        'the gate has no account store to verify against',
    )
  }
  const accountStore =
    accountsConfig?.enabled === true
      ? await AccountStore.open({
          dataDir: accountsConfig.dataDir,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          ...(deps.passwordParams === undefined ? {} : { passwordParams: deps.passwordParams }),
          ...(deps.appstoreRoots === undefined ? {} : { appstoreRoots: deps.appstoreRoots }),
          gravatar: accountsConfig.gravatar,
          apple: {
            audiences: accountsConfig.appleAudiences,
            keysURL: accountsConfig.appleKeysURL,
          },
          appstore: {
            bundleId: accountsConfig.appstore.bundleId,
            productId: accountsConfig.appstore.productId,
            allowSandbox: accountsConfig.appstore.allowSandbox,
          },
          log,
        })
      : null
  // Mail. A `service` process owns the transport (主力0); the account relay owns
  // only a client that posts to it. Both can be absent: the tunnel never needs
  // mail to move a byte.
  const mailConfig = config.mail ?? null
  const mailService =
    mailConfig !== null && mailConfig.role === 'service'
      ? await MailService.open({
          dataDir: accountsConfig?.dataDir ?? './data',
          transport:
            mailConfig.transport === 'smtp'
              ? new SmtpMailTransport({
                  host: mailConfig.smtp.host,
                  port: mailConfig.smtp.port,
                  secure: mailConfig.smtp.secure,
                  user: mailConfig.smtp.user,
                  password: mailConfig.smtp.password,
                  from: mailConfig.from.address,
                  replyTo: mailConfig.contact,
                  log,
                })
              : new TencentMailTransport({
                  secretId: mailConfig.tencent.secretId,
                  secretKey: mailConfig.tencent.secretKey,
                  region: mailConfig.tencent.region,
                  from: `${mailConfig.from.name} <${mailConfig.from.address}>`,
                  replyTo: mailConfig.contact,
                }),
          templateIds: mailConfig.tencent.templateIds,
          limits: mailConfig.limits,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })
      : null
  const mailClient =
    mailConfig !== null && mailConfig.role === 'client'
      ? new MailClient({ url: mailConfig.service.url, token: mailConfig.service.token })
      : null

  // Codes live on the account relay, next to the accounts they protect.
  const verification =
    accountStore === null || accountsConfig === null
      ? null
      : await VerificationCodes.open({
          dataDir: accountsConfig.dataDir,
          secret:
            accountsConfig.internalSecret !== ''
              ? accountsConfig.internalSecret
              : accountsConfig.adminPasswordHash,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })

  // The traffic policy. It records warnings even when mail is unavailable, so a
  // deployment without a sender still bans after three warnings -- it just
  // cannot tell the person why.
  const enforcement =
    accountStore === null
      ? null
      : new Enforcement({
          store: accountStore,
          mail: mailClient,
          contact: mailConfig?.contact ?? 'shirazunagisa@icloud.com',
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })

  const traffic = await TrafficLedger.open({
    dataDir: accountsConfig?.enabled === true ? accountsConfig.dataDir : null,
    relayId: accountsConfig?.reportId === undefined || accountsConfig.reportId === ''
      ? `relay-${config.role}`
      : accountsConfig.reportId,
    role: config.role,
    reportTo: accountsConfig?.reportTo ?? '',
    internalSecret: accountsConfig?.internalSecret ?? '',
    alertBytesPerDay: abuse.trafficAlertBytesPerDay,
    alertGrowthFactor: abuse.trafficAlertGrowthFactor,
    spikeFloorFor: (identity: string): number => {
      if (accountStore !== null && identity.startsWith('account:')) {
        const plan = accountStore.planForSessionHash(identity.slice('account:'.length))
        if (plan === 'paid') {
          return abuse.trafficSpikeMinBytesPaid ?? 1024 * 1024 * 1024
        }
      }
      return SPIKE_MIN_BYTES
    },
    // The plan-aware ceiling needs the account store; a free relay keeps the
    // flat threshold. `onAnomaly` is wired either way, so the callback does not
    // silently vanish with the store: on the account relay enforcement turns it
    // into a warning or a ban, and -- where it cannot act, because the identity
    // is a `guest:`/`anon:` header rather than an account -- it now says so in
    // the log instead of returning silently. On a free relay (no store, no
    // enforcement) the ledger's own ANOMALY line and the healthz `anomalies`
    // count are the surface.
    onAnomaly: (anomaly) => {
      enforcement?.observe(anomaly)
    },
    ...(accountStore === null
      ? {}
      : {
          // Free accounts keep the 500 MB ceiling even when their traffic was
          // reported by the free relay; paid accounts get 5 GB.
          thresholdFor: (identity: string): number => {
            const plan = identity.startsWith('account:')
              ? accountStore.planForSessionHash(identity.slice('account:'.length))
              : null
            return plan === 'paid'
              ? (abuse.trafficAlertBytesPerDayPaid ?? 5 * 1024 * 1024 * 1024)
              : abuse.trafficAlertBytesPerDay
          },
        }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    log,
  })
  accountStore?.setTrafficRemover((hashes) => {
    for (const hash of hashes) traffic.remove(`account:${hash}`)
  })

  // The paid gate. It is built only when the relay both owns the account store
  // and was told to gate; `loadConfig` refuses the combination of "enforce" and
  // "no store", so a misconfiguration is a startup failure rather than a
  // protection that reports itself as on and is not. The gate registers its own
  // invalidation hook with the store, so a refund or a sign-out reaches it
  // without this file having to remember to connect the two.
  const gateConfig = accountsConfig?.paidGate ?? null
  const paidGate =
    accountStore === null || gateConfig === null || gateConfig.mode === 'off'
      ? null
      : new PaidGate({
          store: accountStore,
          mode: gateConfig.mode,
          allowUnaccounted: gateConfig.allowUnaccounted,
          allowFreeAccounts: gateConfig.allowFreeAccounts === true,
          cacheTtlMs: gateConfig.cacheTtlMs,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })

  // The paid gate's production posture. `observe` and `allowUnaccounted` are
  // rollout tools that silently give away the bandwidth this relay sells, so a
  // paid relay that runs either way is a billing hole wearing a config file.
  // `strict` turns that from a warning into a start-up refusal; without it the
  // problems are named loudly and the relay still starts, because a rollout
  // that cannot be watched is not a rollout.
  const gateProblems = gateStartupChecks(config)
  if (gateProblems.length > 0) {
    const strict = gateConfig?.strict === true
    for (const problem of gateProblems) {
      log(`relay: ${strict ? 'REFUSING TO START' : 'WARNING'} — ${problem}`)
    }
    if (strict) {
      throw new Error(
        `the paid gate is not enforcing and paidGate.strict is on:\n  - ${gateProblems.join('\n  - ')}`,
      )
    }
  }

  // The data-plane meter. One instance, keyed by the same identity keys the
  // traffic ledger uses, so a caller cannot get a fresh budget by rotating
  // headers and the two agree on who spent what.
  const freeBytesPerDay = abuse.bytesPerDayFree > 0 ? abuse.bytesPerDayFree : abuse.bytesPerDay
  const quota = new DataQuota({
    requestsPerMinute: abuse.requestsPerMinute,
    ...(abuse.burst > 0 ? { burst: abuse.burst } : {}),
    bytesPerDay: abuse.bytesPerDay,
    // Both plans ride this meter once the account relay carries free accounts.
    // The ceiling is chosen at admission from the store, so a free account can
    // never spend the paid allowance and the bytes are still charged to an
    // identity that cannot be rotated.
    ...(accountStore === null
      ? {}
      : {
          bytesPerDayFor: (identity: string): number => {
            if (!identity.startsWith('account:')) return freeBytesPerDay
            return accountStore.planForSessionHash(identity.slice('account:'.length)) === 'paid'
              ? abuse.bytesPerDay
              : freeBytesPerDay
          },
        }),
    onExhausted: (identity: string, bytes: number, day: string) => {
      // Recorded for the report as well as for the policy: a free relay's
      // account lives on the account relay, and it can only warn if the
      // spending is reported.
      traffic.noteExhausted(identity, day, bytes)
      enforcement?.observe({ identity, bytes, day, reason: 'quota' })
    },
    ...(deps.now === undefined ? {} : { now: deps.now }),
    log,
  })

  // The address meter, the second half of the data-plane budget. The identity
  // meter is only as strong as the identity, and on a free relay the identity
  // is whatever `x-mizar-client-id` the phone chose to send -- a script can
  // mint a new one per request and collect a fresh 500 MiB each time. This
  // meter is keyed by the address group (an IPv6 peer is aggregated to its
  // /64), which the caller cannot rotate its way out of, so the ceiling on
  // "one household" becomes a ceiling again.
  //
  // It only bounds callers the paid gate did NOT vouch for. A verified account
  // already has an identity that cannot be forged and an enforcement chain
  // that can ban it; charging the shared address budget as well would let one
  // heavy user spend a whole NAT's allowance.
  const ipQuota = new DataQuota({
    requestsPerMinute: abuse.requestsPerMinutePerIp,
    // The burst is shared with the identity meter's tuning knob: one knob per
    // concern, and an operator who sizes the address bucket is sizing the same
    // kind of bucket.
    ...(abuse.burst > 0 ? { burst: abuse.burst } : {}),
    bytesPerDay: abuse.bytesPerDayPerIp,
    onExhausted: (group: string, bytes: number, day: string) => {
      // An address has no account to warn and no report row to write -- the
      // ledger's keys are identities, and inventing `ip:` keys there would
      // corrupt the account relay's view. The log and the healthz counters are
      // the whole surface, which is the honest one: this limit answers "where
      // is the bandwidth going", not "who is spending it".
      log(
        `relay: address ${group} spent its ${Math.round(abuse.bytesPerDayPerIp / (1024 * 1024))}MiB ` +
          `daily budget on ${day} (${Math.round(bytes / (1024 * 1024))}MiB); refusing its requests until the day turns over`,
      )
    },
    ...(deps.now === undefined ? {} : { now: deps.now }),
    log,
  })

  /**
   * The address meter's key for one caller, or `null` when the caller is out
   * of its scope.
   *
   * @param peer - the source address {@link clientAddress} resolved.
   * @param verifiedHash - the token hash the paid gate verified, or `null`.
   * @returns the key, or `null` for a gate-verified account.
   */
  function addressKey(peer: string, verifiedHash: string | null): string | null {
    return verifiedHash === null ? `ip:${addressGroup(peer)}` : null
  }

  /**
   * Spend against the meters one request owes: its identity budget, and --
   * unless the gate vouched for the identity -- its address budget.
   *
   * The identity meter runs first on purpose. The address budget is shared by
   * everyone behind one NAT, so it must only be spent by traffic the caller's
   * own budget also approved: with the reverse order a caller whose identity
   * budget is gone could still drain the shared address budget with requests
   * doomed to be refused, locking their household out for the day at no cost.
   * The cost of this order is the opposite and small -- when the address meter
   * refuses, the caller's own budget has already counted bytes that never
   * moved, which just makes their day end slightly early.
   *
   * @param ipKey - from {@link addressKey}, or `null` to skip the address meter.
   * @param identityKey - the traffic ledger's identity key.
   * @param bytes - payload bytes about to be carried, `0` for a bare request.
   * @returns the first refusal, or an allowance.
   */
  function admitBytes(ipKey: string | null, identityKey: string, bytes: number): QuotaDecision {
    const decision = quota.admit(identityKey, bytes)
    if (!decision.allowed || ipKey === null) return decision
    return ipQuota.admit(ipKey, bytes)
  }

  /**
   * The same two meters for one already-established socket's frame.
   *
   * Deliberately **not** {@link admitBytes}: a frame is not a request. The
   * request bucket prices the two things a request costs -- a tunnel round trip
   * and a map lookup -- and a frame on a socket that is already open costs
   * neither. Charging the bucket per frame put a hard ceiling of five frames a
   * second on every bridged phone (300/min, burst 50), dropped everything past
   * it without telling the phone, and left the request it belonged to waiting
   * out its full timeout. That ceiling sat far below the relay's actual uplink,
   * which is why the servers looked idle while transfers crawled.
   *
   * The byte budget is still charged, in the same identity-then-address order as
   * {@link admitBytes} and for the same reason: the bytes are what the operator
   * pays for, and they are the thing that must not be free. What is *not* free
   * either is a flood of tiny frames: `carry` has its own bucket, twenty times
   * the request rate, as a circuit breaker. A real socket does not approach it.
   *
   * @param ipKey - from {@link addressKey}, or `null` to skip the address meter.
   * @param identityKey - the traffic ledger's identity key.
   * @param bytes - payload bytes about to be carried.
   * @returns the first refusal, or an allowance.
   */
  function admitFrameBytes(ipKey: string | null, identityKey: string, bytes: number): QuotaDecision {
    const decision = quota.carry(identityKey, bytes)
    if (!decision.allowed || ipKey === null) return decision
    return ipQuota.carry(ipKey, bytes)
  }

  /**
   * Record bytes already carried against both meters. Same order and same
   * reason as {@link admitBytes}.
   *
   * @param ipKey - from {@link addressKey}, or `null` to skip the address meter.
   * @param identityKey - the traffic ledger's identity key.
   * @param bytes - payload bytes carried.
   */
  function chargeBytes(ipKey: string | null, identityKey: string, bytes: number): void {
    quota.charge(identityKey, bytes)
    if (ipKey !== null) ipQuota.charge(ipKey, bytes)
  }

  /** Who one request is metered as. */
  interface RequestAdmission {
    readonly ipKey: string | null
    readonly identityKey: string
  }

  /**
   * Work out who is paying for a request and admit it.
   *
   * Shared by the tunnel replay path and the offline stash so both meter the
   * same way: a gate-verified account hash when there is one, then the same
   * header/address fallback, then the identity meter before the address meter.
   * Duplicating this for the stash would be a second copy of the one rule that
   * decides who pays.
   *
   * @param request - the request being priced.
   * @param room - the room from the path.
   * @param bytes - body bytes about to be carried, `0` for a bare request.
   * @param verifiedHash - the token hash the paid gate verified, or `null`.
   * @returns the identity to charge and the admission decision.
   */
  function admitRequest(
    request: IncomingMessage,
    room: string,
    bytes: number,
    verifiedHash: string | null,
  ): { admission: RequestAdmission; decision: QuotaDecision } {
    const peer = clientAddress(request.socket.remoteAddress, request.headers, config.trustProxy !== false)
    const identity =
      verifiedHash === null
        ? identityFor(request.headers, {
            room,
            peer,
            userAgent: request.headers['user-agent'] ?? '',
          })
        : { kind: 'account' as const, hash: verifiedHash, key: `account:${verifiedHash}` }
    const ipKey = addressKey(peer, verifiedHash)
    return {
      admission: { ipKey, identityKey: identity.key },
      decision: admitBytes(ipKey, identity.key, bytes),
    }
  }

  /** Answer a request the data-plane meter refused. */
  function refuseQuota(response: ServerResponse, decision: QuotaDecision): void {
    response.setHeader('retry-after', String(decision.retryAfterSeconds ?? 60))
    response.setHeader('x-mizar-quota', decision.reason ?? 'rate')
    writeJson(response, 429, {
      error: 'QUOTA_EXCEEDED',
      message:
        decision.reason === 'budget'
          ? 'this account has spent its daily traffic allowance'
          : 'too many requests from this account',
    })
  }

  /**
   * The shared secret every internal caller presents.
   *
   * `internal.secret` when the private listener exists; the account block's
   * secret otherwise, which is what a deployment had before the listener did.
   */
  const internalSecret =
    config.internal?.secret !== undefined && config.internal.secret !== ''
      ? config.internal.secret
      : (accountsConfig?.internalSecret ?? '')

  // MARK: - Announcements and surveys

  /**
   * The announcement store, on the relay that owns accounts.
   *
   * A free relay has nobody to address a banner to, so it has no store: the
   * socket endpoint answers 404 there and the admin page does not exist.
   */
  const announcements =
    accountsConfig?.enabled === true
      ? await AnnouncementStore.open({
          dataDir: join(accountsConfig.dataDir, 'announcements'),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })
      : null

  /**
   * The survey store, on the origin relay.
   *
   * The account relay forwards answers here and keeps only the completion flag,
   * because the reward is an entitlement and the answers are the operator's
   * data. Only one of the two processes has `surveys.enabled`.
   */
  const surveys =
    config.surveys?.enabled === true
      ? await SurveyStore.open({
          dataDir: config.surveys.dataDir,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })
      : null

  /**
   * The account relay's wire to the origin store.
   *
   * `surveys.upstreamURL` is the private listener's address on the origin
   * relay, so answers never cross the public internet.
   */
  const surveyClient =
    config.surveys?.upstreamURL !== undefined &&
    config.surveys.upstreamURL !== '' &&
    internalSecret !== ''
      ? new SurveyClient({
          upstreamURL: config.surveys.upstreamURL,
          secret: internalSecret,
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })
      : null

  /** The sockets waiting for the next banner. */
  const announcementSockets = new Set<WebSocket>()

  /** Send one JSON frame to every phone holding an announcement socket. */
  function broadcastAnnouncement(payload: unknown): void {
    const text = JSON.stringify(payload)
    for (const socket of announcementSockets) {
      try {
        if (socket.readyState === 1) socket.send(text)
      } catch {
        announcementSockets.delete(socket)
      }
    }
  }

  if (announcements !== null) {
    announcements.onCreated = (announcement) => {
      broadcastAnnouncement({ type: 'announcement', announcement })
      log(`relay: announcement sent — ${announcement.id} (${announcement.title})`)
    }
  }

  /** Whether a request on the private listener proved it is one of ours. */
  function internalAuthorized(request: IncomingMessage): boolean {
    if (internalSecret === '') return false
    const presented = bearerToken(request)
    return presented !== null && secretsEqual(presented, internalSecret)
  }

  /**
   * Answer one relay-to-relay request.
   *
   * Only reachable on the private listener when one is configured; on a
   * deployment without one it is reached on the public listener, exactly as
   * before the private link existed. Every path here is authenticated: the
   * shared secret for the data endpoints, the mail service's own token for mail.
   */
  async function handleInternal(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsed = new URL(request.url ?? '/', 'http://relay.invalid')
    const path = parsed.pathname

    if (path === '/internal/v1/traffic') {
      await handleTrafficReport(request, response)
      return
    }
    if (path === MAIL_PATH) {
      if (mailService === null || mailConfig === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      await handleMailRequest(request, response, path, {
        service: mailService,
        token: mailConfig.service.token,
        allowFrom: mailConfig.service.allowFrom,
        log,
      })
      return
    }
    if (path.startsWith('/internal/v1/surveys')) {
      if (surveys === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      if (!internalAuthorized(request)) {
        writeJson(response, 401, { error: 'the internal secret is required' })
        return
      }
      if (path === '/internal/v1/surveys' && request.method === 'GET') {
        writeJson(response, 200, { surveys: surveys.active() })
        return
      }
      if (path === '/internal/v1/surveys/answers' && request.method === 'POST') {
        const raw = await readBody(request, 256 * 1024)
        if (raw === null) {
          writeJson(response, 413, { error: 'answer too large' })
          return
        }
        const body = parseJsonObject(raw.toString('utf8'))
        if (
          body === null ||
          typeof body.surveyId !== 'string' ||
          typeof body.userId !== 'string' ||
          !Array.isArray(body.answers)
        ) {
          writeJson(response, 400, { error: 'surveyId, userId and answers are required' })
          return
        }
        try {
          const stored = await surveys.submit({
            surveyId: body.surveyId,
            userId: body.userId,
            accountHash: typeof body.accountHash === 'string' ? body.accountHash : '',
            answers: body.answers as never,
          })
          writeJson(response, 200, { ok: true, submittedAt: stored.submittedAt })
        } catch (error) {
          if (error instanceof SurveyError) {
            writeJson(response, 400, { error: error.code, message: error.message })
          } else {
            writeJson(response, 500, { error: 'the survey store refused that answer' })
          }
        }
        return
      }
      if (path === '/internal/v1/surveys/definitions' && request.method === 'POST') {
        const raw = await readBody(request, 256 * 1024)
        const body = raw === null ? null : parseJsonObject(raw.toString('utf8'))
        if (body === null) {
          writeJson(response, 400, { error: 'a JSON object is required' })
          return
        }
        try {
          const survey = await surveys.create({
            ...(typeof body.id === 'string' ? { id: body.id } : {}),
            title: String(body.title ?? ''),
            summary: typeof body.summary === 'string' ? body.summary : '',
            rewardDays: typeof body.rewardDays === 'number' ? body.rewardDays : 7,
            questions: Array.isArray(body.questions) ? (body.questions as never) : [],
            minutes: typeof body.minutes === 'number' ? body.minutes : null,
          })
          writeJson(response, 200, { ok: true, survey })
        } catch (error) {
          if (error instanceof SurveyError) {
            writeJson(response, 400, { error: error.code, message: error.message })
          } else {
            writeJson(response, 500, { error: 'the survey could not be stored' })
          }
        }
        return
      }
      if (path === '/internal/v1/surveys/close' && request.method === 'POST') {
        const raw = await readBody(request, 4 * 1024)
        const body = raw === null ? null : parseJsonObject(raw.toString('utf8'))
        if (body === null || typeof body.id !== 'string') {
          writeJson(response, 400, { error: 'id is required' })
          return
        }
        writeJson(response, 200, { ok: await surveys.close(body.id) })
        return
      }
      if (path === '/internal/v1/surveys/responses' && request.method === 'GET') {
        const surveyId = parsed.searchParams.get('surveyId') ?? undefined
        writeJson(response, 200, {
          responses: surveys.responses(surveyId),
          counts: surveys.list().map((survey) => ({
            id: survey.id,
            title: survey.title,
            answers: surveys.countFor(survey.id),
          })),
        })
        return
      }
      writeJson(response, 404, { error: 'not found' })
      return
    }
    if (path === '/internal/v1/invites') {
      if (accountStore === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      if (!internalAuthorized(request)) {
        writeJson(response, 401, { error: 'the internal secret is required' })
        return
      }
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed' })
        return
      }
      const raw = await readBody(request, 8 * 1024)
      const body = raw === null ? null : parseJsonObject(raw.toString('utf8'))
      if (body === null) {
        writeJson(response, 400, { error: 'a JSON object is required' })
        return
      }
      try {
        const invite = await accountStore.createInvite({
          ...(typeof body.code === 'string' && body.code.trim() !== '' ? { code: body.code } : {}),
          days: typeof body.days === 'number' ? body.days : 30,
          maxUses: typeof body.maxUses === 'number' ? body.maxUses : 1000,
          oncePerAccount: body.oncePerAccount !== false,
          expiresAt:
            typeof body.expiresDays === 'number' && body.expiresDays > 0
              ? Date.now() + Math.min(3650, body.expiresDays) * 86_400_000
              : null,
        })
        writeJson(response, 200, { ok: true, invite })
      } catch (error) {
        writeJson(response, 400, {
          error: 'INVALID_INPUT',
          message: error instanceof Error ? error.message : 'the invite could not be created',
        })
      }
      return
    }
    if (path === '/internal/v1/announcements') {
      if (announcements === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      if (!internalAuthorized(request)) {
        writeJson(response, 401, { error: 'the internal secret is required' })
        return
      }
      if (request.method === 'GET') {
        writeJson(response, 200, { announcements: announcements.active() })
        return
      }
      if (request.method === 'POST') {
        const raw = await readBody(request, 16 * 1024)
        const body = raw === null ? null : parseJsonObject(raw.toString('utf8'))
        if (body === null) {
          writeJson(response, 400, { error: 'a JSON object is required' })
          return
        }
        try {
          const created = await announcements.create({
            title: String(body.title ?? ''),
            body: String(body.body ?? ''),
            symbol: typeof body.symbol === 'string' ? body.symbol : undefined,
            tone: body.tone === 'notice' ? 'notice' : 'info',
            buttonLabel: typeof body.buttonLabel === 'string' ? body.buttonLabel : null,
            buttonTarget: typeof body.buttonTarget === 'string' ? body.buttonTarget : null,
            minutes: typeof body.minutes === 'number' ? body.minutes : null,
          })
          writeJson(response, 200, { ok: true, announcement: created })
        } catch (error) {
          if (error instanceof AnnouncementError) {
            writeJson(response, 400, { error: 'INVALID_INPUT', message: error.message })
          } else {
            writeJson(response, 500, { error: 'the announcement could not be stored' })
          }
        }
        return
      }
      writeJson(response, 405, { error: 'method not allowed' })
      return
    }
    writeJson(response, 404, { error: 'not found' })
  }

  /**
   * Answer a request the paid gate refused.
   *
   * `402` is the one a phone acts on: it means "sign in with a paying account",
   * which is a different screen from `401` ("your session is gone"). `Retry-After`
   * is deliberately absent -- waiting does not help a free account.
   */
  function refuseGate(response: ServerResponse, decision: GateDecision & { allowed: false }): void {
    response.setHeader('x-mizar-gate', decision.code)
    writeJson(response, decision.status, { error: decision.code, message: decision.message })
  }

  /**
   * Answer a WebSocket upgrade the paid gate refused.
   *
   * A raw response rather than `wss.handleUpgrade`: the point is to never
   * complete the handshake. The phone's URLSession surfaces the status code of a
   * failed upgrade, which is how the app can tell "this server is for paid
   * accounts" from "the network is down" instead of showing one message for both.
   */
  function refuseUpgrade(socket: Duplex, decision: GateDecision & { allowed: false }): void {
    const body = JSON.stringify({ error: decision.code, message: decision.message })
    const reason =
      decision.status === 402 ? 'Payment Required' : decision.status === 403 ? 'Forbidden' : 'Unauthorized'
    socket.write(
      `HTTP/1.1 ${decision.status} ${reason}\r\n` +
        'content-type: application/json; charset=utf-8\r\n' +
        `content-length: ${Buffer.byteLength(body)}\r\n` +
        'cache-control: no-store\r\n' +
        `x-mizar-gate: ${decision.code}\r\n` +
        'connection: close\r\n\r\n' +
        body,
    )
    socket.destroy()
  }

  /**
   * Which account and device each connected tunnel belongs to.
   *
   * A tunnel authenticates with the static credential that derives its room; the
   * account session that rides alongside is what lets a phone of the same
   * account find it. An unauthenticated tunnel simply has no entry here.
   */
  const hostPresence = new Map<
    string,
    { userId: string; deviceId: string; tunnel: import('./tunnel.js').Tunnel }
  >()

  /**
   * The account service this relay defers to, when it keeps no store of its own.
   *
   * A relay with `requireSession` but `enabled: false` is the second half of a
   * deployment: it carries the tunnels, the origin relay carries the accounts.
   * Sessions are verified by asking that origin, never by reading its files.
   */
  const upstreamAccountURL = accountsConfig?.upstreamURL ?? null

  /** Verify a session against the origin relay. */
  const verifyUpstream = async (
    token: string,
    deviceId: string | null,
  ): Promise<PublicUser | null> => {
    if (upstreamAccountURL === null) return null
    try {
      const response = await fetch(`${upstreamAccountURL}/me`, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(deviceId === null ? {} : { 'x-mizar-client-id': deviceId }),
        },
      })
      if (!response.ok) return null
      const body = (await response.json()) as { user?: PublicUser }
      return body.user ?? null
    } catch {
      return null
    }
  }

  /** Verify a session: locally when this relay owns accounts, upstream when it does not. */
  const verifySession = async (token: string, deviceId: string | null): Promise<PublicUser | null> => {
    if (accountStore !== null) {
      try {
        return (await accountStore.me(token, deviceId)) as unknown as PublicUser
      } catch {
        return null
      }
    }
    return verifyUpstream(token, deviceId)
  }

  /** The signed-in user, or null after writing a 401. */
  const requireUser = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<PublicUser | null> => {
    const token = bearerToken(request)
    const deviceId = clientIdOf(request)
    const user = token === null ? null : await verifySession(token, deviceId)
    if (user === null) {
      writeJson(response, 401, {
        error: 'SIGN_IN_REQUIRED',
        message: 'sign in with an account this relay knows',
      })
      return null
    }
    return user
  }

  /**
   * The two account doors every room request walks through.
   *
   * Extracted from `handleHttp` unchanged so the stash can reuse it from its own
   * branch. The order the two run in is not important to either, but the fact
   * that *both* run is: the mailbox holds conversation data and gets no more
   * exemption from the sign-in and paid gates than a live request does.
   *
   * @param request - the request.
   * @param response - where a refusal is written.
   * @param split - the room path, for the gate's own exemptions.
   * @returns the gate decision, or `null` after a refusal was written.
   */
  async function roomGate(
    request: IncomingMessage,
    response: ServerResponse,
    split: { readonly room: string; readonly path: string },
  ): Promise<{ readonly decision: GateDecision | null } | null> {
    // A relay that carries no anonymous traffic refuses the request before it
    // reads anything. This is separate from the paid gate: it is about having an
    // account at all, not about what that account pays.
    if (accountsConfig?.requireSession === true) {
      const session = request.headers['x-mizar-session']
      const deviceId = request.headers['x-mizar-client-id']
      const valid =
        typeof session === 'string' &&
        session !== '' &&
        (await verifySession(
          session,
          typeof deviceId === 'string' ? deviceId : null,
        )) !== null
      if (!valid) {
        writeJson(response, 401, {
          error: 'SIGN_IN_REQUIRED',
          message: 'this relay carries no anonymous traffic; sign in first',
        })
        return null
      }
    }

    // The paywall, before a single byte is read from the body: an unpaid caller
    // should cost the relay a header parse and a map lookup, not a megabyte.
    // `/hello` and `/pair` are exempt -- they are the handshake a phone needs
    // *before* it has an account, and neither carries conversation traffic.
    const gateDecision =
      paidGate === null || isGateExempt(split.path) ? null : paidGate.authorize(request.headers)
    if (gateDecision !== null && !gateDecision.allowed) {
      refuseGate(response, gateDecision)
      return null
    }
    return { decision: gateDecision }
  }

  /**
   * The closed-relay gate: which accounts this instance carries at all.
   *
   * A lab relay exists to be used by one person, so it refuses everyone else at
   * the door instead of relying on a secret path. The check resolves the phone's
   * session against the account service (upstream when this relay owns no
   * accounts) and compares the email on the answer; a session that cannot be
   * resolved is a refusal, never a pass.
   *
   * @param request - the request whose session header is being checked.
   * @returns whether the caller may use this relay.
   */
  const devAllowed = async (request: IncomingMessage, path: string): Promise<boolean> => {
    const emails = config.devAccess?.allowedEmails
    if (emails === undefined || emails.length === 0) return true
    // The pre-pairing handshake is exempt for the same reason the paywall
    // exempts it: the phone has no device yet, so it cannot have been told
    // anything by this computer. The code it presents is what closes that gap.
    if (isGateExempt(path)) return true
    const session = request.headers['x-mizar-session']
    if (typeof session !== 'string' || session === '') return false
    const user = await verifySession(session, clientIdOf(request))
    const email = user?.email?.trim().toLowerCase()
    return email !== undefined && email !== '' && emails.includes(email)
  }

  /** `GET /account/v1/desktops` — the user's computers, by whether they are here. */
  const serveLocalDesktops = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const user = await requireUser(request, response)
    if (user === null) return
    const online = new Map<string, string>()
    for (const [room, host] of hostPresence) {
      if (host.userId === user.id) online.set(host.deviceId, room)
    }
    writeJson(
      response,
      200,
      desktopDirectory(user.devices ?? [], online, user.removedDesktopIds ?? []),
    )
  }

  /** `POST /account/v1/connect` — ask a computer for a token for this phone. */
  const serveLocalBootstrapRead = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const user = await requireUser(request, response)
    if (user === null) return
    const body = await bodyJson(request)
    const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : null
    const engine = typeof body?.engine === 'string' ? body.engine : ''
    if (deviceId === null || engine === '') {
      writeJson(response, 400, {
        error: 'BAD_REQUEST',
        message: 'deviceId and engine are required',
      })
      return
    }
    if (!isBootstrapReadEngine(engine)) {
      writeJson(response, 400, {
        error: 'INVALID_INPUT',
        message: 'bootstrap-read engine is not recognized',
      })
      return
    }
    const host = [...hostPresence.values()].find(
      (entry) => entry.userId === user.id && entry.deviceId === deviceId && entry.tunnel.alive,
    )
    if (host === undefined) {
      writeJson(response, 409, {
        error: 'DESKTOP_OFFLINE',
        message: 'that computer is not connected',
      })
      return
    }
    if (!host.tunnel.supportsBootstrapRead) {
      writeJson(response, 426, {
        error: 'DESKTOP_NEEDS_UPDATE',
        message: 'that computer does not support read-only bootstrap provisioning',
      })
      return
    }
    const phoneId = callerDeviceId(clientIdOf(request), user) ?? 'phone'
    const phone = (user.devices ?? []).find((device) => device.id === phoneId)
    const room = [...hostPresence.entries()].find(([, entry]) => entry === host)?.[0] ?? ''
    try {
      const token = await host.tunnel.provisionBootstrapRead(
        user.id,
        phoneId,
        phone?.name ?? 'Phone',
        engine,
        2 * 60_000,
      )
      writeJson(response, 200, {
        room,
        token,
        mode: 'bootstrap-read',
        expiresInMs: 2 * 60_000,
      })
    } catch (error) {
      log(`relay: bootstrap-read failed — ${error instanceof Error ? error.message : String(error)}`)
      writeJson(response, 503, {
        error: 'PROVISION_FAILED',
        message: 'the computer did not answer',
      })
    }
  }

  const serveLocalConnect = async (
    request: IncomingMessage,
    response: ServerResponse,
    parsedUrl: URL,
  ): Promise<void> => {
    const user = await requireUser(request, response)
    if (user === null) return
    const body = await bodyJson(request)
    const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : null
    if (deviceId === null) {
      writeJson(response, 400, { error: 'BAD_REQUEST', message: 'deviceId is required' })
      return
    }
    const host = [...hostPresence.values()].find(
      (entry) => entry.userId === user.id && entry.deviceId === deviceId && entry.tunnel.alive,
    )
    if (host === undefined) {
      writeJson(response, 409, { error: 'DESKTOP_OFFLINE', message: 'that computer is not connected' })
      return
    }
    // The caller id is the token slot the computer revokes and re-issues. A
    // request without the header (iOS 0.9.9 and earlier) must not collapse
    // every phone on the account into one slot: this relay verifies the
    // session upstream, and `/me` marks the session's own device `current`
    // when the request names none.
    const phoneId = callerDeviceId(clientIdOf(request), user) ?? 'phone'
    const phone = (user.devices ?? []).find((device) => device.id === phoneId)
    const engine = typeof body?.engine === 'string' ? body.engine : undefined
    const requestedPeer = body?.kind === 'peer'
    if (requestedPeer && phone !== undefined && phone.platform === 'ios') {
      writeJson(response, 403, { error: 'PEER_REQUIRES_DESKTOP', message: 'a phone cannot act as a peer' })
      return
    }
    const peer = requestedPeer || (phone !== undefined && phone.platform !== 'ios')
    if (peer && user.plan !== 'paid') {
      writeJson(response, 402, {
        error: 'PAID_REQUIRED',
        message: 'remote delegation over the relay requires the paid plan',
      })
      return
    }
    const room = [...hostPresence.entries()].find(([, entry]) => entry === host)?.[0] ?? ''
    try {
      const token = await host.tunnel.provision(user.id, phoneId, phone?.name ?? 'Phone', engine, peer)
      writeJson(response, 200, { room, token })
    } catch (error) {
      log(`relay: connect failed — ${error instanceof Error ? error.message : String(error)}`)
      writeJson(response, 503, { error: 'PROVISION_FAILED', message: 'the computer did not answer' })
    }
    void parsedUrl
  }

  /** Forward an account request this relay does not own to the origin service. */
  const proxyToUpstream = async (
    request: IncomingMessage,
    response: ServerResponse,
    parsedUrl: URL,
  ): Promise<void> => {
    const suffix = parsedUrl.pathname.slice('/account/v1'.length)
    const target = new URL(`${upstreamAccountURL}${suffix}${parsedUrl.search}`)
    const headers: Record<string, string> = {}
    for (const name of ['authorization', 'content-type', 'accept', 'x-mizar-client-id', 'user-agent']) {
      const value = request.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    const body = await bodyBytes(request)
    try {
      const upstream = await fetch(target, {
        method: request.method,
        headers,
        ...(body === null || request.method === 'GET' ? {} : { body }),
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      const contentType = upstream.headers.get('content-type') ?? 'application/json'
      response.writeHead(upstream.status, {
        'content-type': contentType,
        'content-length': String(bytes.length),
        'cache-control': 'no-store',
      })
      response.end(bytes)
    } catch (error) {
      log(`relay: account upstream unreachable — ${error instanceof Error ? error.message : String(error)}`)
      writeJson(response, 502, { error: 'UPSTREAM_UNAVAILABLE', message: 'the account service did not answer' })
    }
  }

  const accountApi =
    accountStore === null
      ? null
      : new AccountApi({
          store: accountStore,
          trustProxy: config.trustProxy,
          surveys: surveyClient,
          hosts: {
            onlineRooms(userId) {
              const rooms = new Map<string, string>()
              for (const [room, host] of hostPresence) {
                if (host.userId === userId) rooms.set(host.deviceId, room)
              }
              return rooms
            },
            async provision(userId, hostDeviceId, phone) {
              for (const [room, host] of hostPresence) {
                if (host.userId !== userId || host.deviceId !== hostDeviceId) continue
                if (!host.tunnel.alive) continue
                try {
                  const token = await host.tunnel.provision(
                    userId,
                    phone.id,
                    phone.name,
                    phone.engine,
                    phone.peer === true,
                  )
                  return { room, token }
                } catch (error) {
                  log(
                    `relay: ${hostDeviceId} did not mint a token — ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  )
                  return null
                }
              }
              return null
            },
            supportsBootstrapRead(userId, hostDeviceId) {
              return [...hostPresence.values()].some(
                (host) =>
                  host.userId === userId
                  && host.deviceId === hostDeviceId
                  && host.tunnel.alive
                  && host.tunnel.supportsBootstrapRead,
              )
            },
            async provisionBootstrapRead(userId, hostDeviceId, phone, ttlMs) {
              for (const [room, host] of hostPresence) {
                if (host.userId !== userId || host.deviceId !== hostDeviceId) continue
                if (!host.tunnel.alive) continue
                try {
                  const token = await host.tunnel.provisionBootstrapRead(
                    userId,
                    phone.id,
                    phone.name,
                    phone.engine,
                    ttlMs,
                  )
                  return { room, token }
                } catch (error) {
                  log(
                    `relay: ${hostDeviceId} did not mint a bootstrap-read token — ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  )
                  return null
                }
              }
              return null
            },
            /**
             * A device left the roster: make it true on the tunnels too.
             *
             * Two things have to happen, and they are not exclusive. A removed
             * computer's own tunnel cannot stay: the socket *is* the device's
             * presence, and a device the account has removed but the relay
             * still lists as online is a lie the phone keeps seeing. Separately,
             * every computer the account still has may hold a pairing token for
             * the removed device -- minted for a phone, or a `peer:` token for
             * another computer -- and only the computers can drop those. So the
             * notice goes to all surviving tunnels whichever kind was removed.
             */
            onDeviceRemoved(userId, device) {
              let closed = false
              for (const [room, host] of hostPresence) {
                if (host.userId !== userId || host.deviceId !== device.id) continue
                host.tunnel.close(4401, 'device removed')
                hostPresence.delete(room)
                closed = true
              }
              if (closed) {
                log(`relay: ${device.id} was removed from ${userId}; its tunnel is closed`)
              }
              // Unconditional, and after the close above: the removed tunnel is
              // no longer in `hostPresence`, so the computers that are told are
              // exactly the ones that still need to forget the device.
              let told = 0
              for (const host of hostPresence.values()) {
                if (host.userId !== userId) continue
                if (!host.tunnel.alive) continue
                // An anonymous literal rather than a typed binding: `notify`
                // takes a plain record, and an interface only describes it.
                host.tunnel.notify({
                  t: 'device-revoked',
                  account: userId,
                  device: device.id,
                  platform: device.platform,
                } satisfies TunnelDeviceRevoked)
                told += 1
              }
              if (told > 0) {
                log(`relay: ${device.id} was removed from ${userId}; ${told} paired computer(s) were told`)
              }
            },
          },
          notificationsEnabled: accountsConfig?.appstore.notificationsEnabled ?? true,
          lanCA: deps.lanCA ?? lanCaFromEnvironment(),
          ...(accountsConfig?.github === undefined || accountsConfig.github === null
            ? {}
            : { github: accountsConfig.github }),
          ...(accountsConfig?.appleWeb === undefined || accountsConfig.appleWeb === null
            ? {}
            : { appleWeb: accountsConfig.appleWeb }),
          ...(accountsConfig?.publicBaseURL === undefined
            ? {}
            : { publicBaseURL: accountsConfig.publicBaseURL }),
          // Verification is on only when this relay can actually send: a
          // deployment without a mail client keeps the pre-verification
          // behaviour rather than refusing every registration.
          verification: mailClient === null ? null : verification,
          mail: mailClient,
          ...(mailConfig === null ? {} : { contact: mailConfig.contact }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          log,
        })
  const adminApi =
    accountStore === null || accountsConfig === null
      ? null
      : new AdminApi({
          store: accountStore,
          traffic,
          passwordHash: accountsConfig.adminPasswordHash,
          role: config.role,
          dataDir: accountsConfig.dataDir,
          publicBaseURL: accountsConfig.publicBaseURL,
          bundleId: accountsConfig.appstore.bundleId,
          productId: accountsConfig.appstore.productId,
          version: RELAY_VERSION,
          trustProxy: config.trustProxy,
          paidGate: paidGate?.mode ?? 'off',
          announcements,
          surveys: surveyClient,
          ...(deps.now === undefined ? {} : { now: deps.now }),
        })

  /**
   * The self-hosting surface: a computer directory, a setup page and updates.
   *
   * `null` on the official deployment, whose accounts answer "which computers are
   * online". A self-hosted relay has no accounts by design, so the relay keeps the
   * directory itself. Both secrets arrive as scrypt hashes; a plaintext one is a
   * configuration mistake that would be silently unusable, so it is refused at
   * start-up.
   */
  const clock = deps.now ?? Date.now
  const selfHost = config.selfHost ?? null
  if (selfHost !== null && selfHost.pinHash !== '' && parseHash(selfHost.pinHash) === null) {
    throw new Error(
      'selfHost.pinHash is not a scrypt hash; regenerate it with the installer or the self-host CLI',
    )
  }
  if (
    selfHost !== null &&
    selfHost.updateTokenHash !== '' &&
    parseHash(selfHost.updateTokenHash) === null
  ) {
    throw new Error(
      'selfHost.updateTokenHash is not a scrypt hash; regenerate it with the installer or the self-host CLI',
    )
  }
  const desktops = new DesktopDirectory()
  const updateMonitor =
    selfHost === null
      ? null
      : new UpdateMonitor({
          repo: selfHost.githubRepo,
          dataDir: selfHost.dataDir,
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          updateScript: selfHost.updateScript,
        })
  const selfHostApi =
    selfHost === null || updateMonitor === null
      ? null
      : createSelfHostApi({
          config: selfHost,
          directory: desktops,
          isLive: (room) => rooms.get(room)?.alive === true,
          trustProxy: config.trustProxy !== false,
          monitor: updateMonitor,
          now: clock,
          log,
        })
  if (selfHost !== null) {
    log(
      `relay: self-hosted mode — setup page on /, ${selfHost.pinHash === '' ? 'open computer list' : 'computer list needs the server PIN'}` +
        (selfHost.updateTokenHash === '' ? ', page updates off' : ', page updates need the update token'),
    )
  }

  // The offline stash. Its data directory follows the relay's other stores, and
  // it is created on every deployment rather than behind a switch: the clients
  // probe it by asking for it, and a relay that answers 404 is simply one with
  // no mailbox. A self-hosted relay has no account service but must still carry
  // the mailbox, which is why this is not under `accounts.enabled`.
  let stash: StashStore | null = null
  /** Bundles dropped by the most recent stash sweep (start-up sweep included). */
  let stashSwept = 0
  try {
    stash = await StashStore.open({
      dataDir: deps.stashDataDir ?? accountsConfig?.dataDir ?? selfHost?.dataDir ?? './data',
      now: clock,
      log,
    })
    // Clean up once at start-up, then keep the filesystem bounded.
    const startupSweep = await stash.sweep()
    stashSwept = startupSweep.expired + startupSweep.evicted
  } catch (error) {
    // A mailbox that cannot be opened is a feature that is off, not a relay
    // that cannot carry tunnels. The clients already treat 404 as "this relay
    // has no stash" and fall back silently.
    const code = (error as { code?: string }).code ?? 'store'
    log(`stash: off — the mailbox directory could not be opened (${code})`)
    stash = null
  }
  let stashSweeper: NodeJS.Timeout | null = null
  if (stash !== null) {
    const mailbox = stash
    const recordStashSweep = (result: { expired: number; evicted: number }): void => {
      stashSwept = result.expired + result.evicted
    }
    // Unref'd so a test or a `node -e` that starts a relay can still exit.
    stashSweeper = setInterval(() => {
      void mailbox
        .sweep()
        .then((result) => {
          recordStashSweep(result)
          if (result.expired > 0 || result.evicted > 0) {
            log(`stash: dropped ${result.expired} expired and ${result.evicted} over-limit bundle(s)`)
          }
        })
        .catch(() => log('stash: the periodic cleanup failed'))
    }, 60_000)
    stashSweeper.unref?.()
  }

  const server: Server = createServer((request, response) => {
    void handleHttp(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  /** Answer one phone HTTP request by replaying it over its room's tunnel. */
  async function handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? '/'
    if (url === '/healthz') {
      writeJson(response, 200, {
        ok: true,
        rooms: rooms.size,
        inFlight: rooms.inFlight,
        pushDevices: pushRegistry.deviceCount,
        // Either-or, and left that way so the grep an operator already has
        // ("push":true) keeps meaning "this relay can notify somebody". `fcm`
        // is the new half and says which one.
        push: pushEnabled,
        fcm: fcm !== null,
        version: TUNNEL_PROTOCOL_VERSION,
        // The build this relay runs, distinct from the tunnel protocol above.
        // An update check compares this with the published release tag.
        product: 'dsh-mizar-relay',
        relayVersion: RELAY_VERSION,
        // The self-hosting surface. A client's "verify connectivity" step reads
        // `product` and `pinRequired` to decide what to ask for; the official
        // deployment reports zeroes here and keeps its own account discovery.
        selfHost: selfHost !== null,
        pinRequired: selfHost !== null && selfHost.pinHash !== '',
        setupPage: selfHost !== null,
        updateEnabled: selfHost !== null && selfHost.updateTokenHash !== '',
        role: config.role,
        accounts: accountStore !== null,
        // `off` when this relay carries anybody, which is every free relay and
        // every paid one that has not opted in. A monitoring check can read this
        // one field and know whether the paywall is actually up.
        paidGate: paidGate?.mode ?? 'off',
        // The two ways a paywall ships open, spelled out so a monitor can alert
        // on either without parsing the config. `gateEnforced` is the single
        // boolean that is true only when both are right.
        paidGateAllowUnaccounted: accountsConfig?.paidGate.allowUnaccounted ?? false,
        // Whether a signed-in free account is carried, at the free allowance.
        // `gateEnforced` stays about the paywall: free callers are metered, not
        // waved through, so this does not turn it off.
        paidGateAllowFree: accountsConfig?.paidGate.allowFreeAccounts ?? false,
        gateEnforced:
          paidGate?.mode === 'enforce' && (accountsConfig?.paidGate.allowUnaccounted ?? false) === false,
        // The data-plane meters, so an operator can see refusals climbing
        // without reading logs. `entries` is the number of identities being
        // metered; the `ip` half is keyed by source address (IPv6 aggregated to
        // its /64) and is what catches a caller rotating its claimed identity.
        quota: {
          entries: quota.stats.entries,
          refusedRate: quota.stats.refusedRate,
          refusedBudget: quota.stats.refusedBudget,
          ip: {
            entries: ipQuota.stats.entries,
            refusedRate: ipQuota.stats.refusedRate,
            refusedBudget: ipQuota.stats.refusedBudget,
          },
        },
        // Traffic anomalies the ledger has recorded (any identity, up to its
        // 200-entry window), so a monitor can alert on abuse without reading
        // logs. On a free relay these are guest/anon callers -- there is no
        // account to warn, so this count and the address budget's refusals are
        // the whole response.
        anomalies: traffic.anomalies().length,
        // Whether this relay can mail, and what is waiting. `null` on a relay
        // that neither sends nor asks the other one to.
        mail: mailService?.status ?? (mailClient === null ? null : { role: 'client' }),
        stashCount: stash?.totals().count ?? 0,
        stashBytes: stash?.totals().bytes ?? 0,
        stashSwept,
      })
      return
    }

    // The self-hosted surface. Both paths are reserved on every deployment: the
    // official relay answers 404 rather than letting `/` or `/selfhost/v1/...`
    // fall through to a room and disappear into a computer that never asked for
    // it.
    if (url === '/' || url === '/setup' || url.startsWith('/setup?')) {
      if (selfHost === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      writeHtml(response, 200, renderSetupPage(selfHost), SETUP_CSP)
      return
    }
    if (url.startsWith('/selfhost/v1/')) {
      if (selfHostApi === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      await selfHostApi(request, response, new URL(url, 'http://relay.invalid').pathname)
      return
    }

    // The plugin's notification API. Handled before the room paths because it is
    // not part of the tunnel: these requests are answered here, not replayed to
    // a computer.
    if (url.startsWith(PUSH_PREFIX)) {
      await handlePush(request, response, url.slice(PUSH_PREFIX.length).split('?')[0] ?? '')
      return
    }

    // The account API and the admin UI are answered here, never replayed to a
    // computer. The paths are reserved whether or not this relay serves them, so
    // a free relay answers 404 instead of leaking the request into a room.
    const parsedUrl = new URL(url, 'http://relay.invalid')
    // The anonymous dataset. Both paths are reserved on every deployment: a
    // relay that does not serve them answers 404 instead of letting the request
    // fall through to a room.
    if (parsedUrl.pathname === '/dataset/v1/ingest') {
      const dataset = config.dataset ?? null
      if (dataset?.enabled !== true || config.role !== 1 || accountStore === null) {
        writeJson(response, 404, { error: 'not found' })
      } else if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        writeJson(response, 405, { error: 'method not allowed' })
      } else {
        await handleDatasetIngest(request, response, {
          store: accountStore,
          dataDir: dataset.dataDir,
          maxBatchBytes: dataset.maxBatchBytes,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          log,
        })
      }
      return
    }
    if (parsedUrl.pathname === '/dataset/v1/receive') {
      const dataset = config.dataset ?? null
      if (dataset?.enabled !== true || config.role !== 0) {
        writeJson(response, 404, { error: 'not found' })
      } else if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        writeJson(response, 405, { error: 'method not allowed' })
      } else {
        await handleDatasetReceive(request, response, {
          dataDir: dataset.dataDir,
          secret: dataset.secret,
          maxArchiveBytes: dataset.maxArchiveBytes,
          log,
        })
      }
      return
    }
    // Relay-to-relay traffic. On a deployment with a private listener this path
    // does not exist publicly at all: the whole point is that it stops crossing
    // the internet, and a 404 is how a public request learns that.
    if (parsedUrl.pathname.startsWith('/internal/v1/')) {
      if ((config.internal?.port ?? 0) > 0) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      await handleInternal(request, response)
      return
    }
    // The polling twin of the announcement socket. Served here rather than in
    // the account API so it is answered by the relay that owns the store; the
    // account relay forwards it upstream like every other account path.
    if (parsedUrl.pathname === '/account/v1/announcements' && request.method === 'GET') {
      if (announcements === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      const user = await requireUser(request, response)
      if (user === null) return
      writeJson(response, 200, { announcements: announcements.active() })
      return
    }
    if (parsedUrl.pathname.startsWith('/account/v1/')) {
      if (accountApi !== null) {
        await accountApi.handle(request, response, parsedUrl)
        return
      }
      if (upstreamAccountURL === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      // A relay that keeps no accounts owns exactly two answers: which of the
      // signed-in user's computers are connected *here*, and how to reach one.
      // Everything else (sign-in, /me, invites) belongs to the origin service.
      if (parsedUrl.pathname === '/account/v1/desktops' && request.method === 'GET') {
        await serveLocalDesktops(request, response)
        return
      }
      if (parsedUrl.pathname === '/account/v1/bootstrap-read' && request.method === 'POST') {
        await serveLocalBootstrapRead(request, response)
        return
      }
      if (parsedUrl.pathname === '/account/v1/connect' && request.method === 'POST') {
        await serveLocalConnect(request, response, parsedUrl)
        return
      }
      await proxyToUpstream(request, response, parsedUrl)
      return
    }
    if (parsedUrl.pathname === '/admin' || parsedUrl.pathname.startsWith('/admin/')) {
      if (adminApi === null) {
        writeJson(response, 404, { error: 'not found' })
      } else {
        await adminApi.handle(request, response, parsedUrl)
      }
      return
    }

    const split = splitRoomPath(url)
    if (split === null) {
      writeJson(response, 404, { error: 'not found' })
      return
    }

    // The offline stash is answered here, *before* the tunnel's alive check.
    // A phone pulls precisely when its computer is offline, so the check that
    // makes an absent computer a 404 would also make a full mailbox a 404. The
    // two gates still run first, in the same order and with the same answers as
    // the replay path below.
    if (split.path.startsWith('/stash/v1/')) {
      if (stash === null) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      const gates = await roomGate(request, response, split)
      if (gates === null) return
      const verifiedHash =
        gates.decision !== null && gates.decision.allowed && gates.decision.tokenHash !== ''
          ? gates.decision.tokenHash
          : null
      await handleStash(
        {
          store: stash,
          maxBodyBytes: config.maxBodyBytes,
          now: clock,
          log,
          tunnelRoomOf,
          admit: (stashRequest, stashResponse, room, bytes) => {
            const { admission, decision } = admitRequest(stashRequest, room, bytes, verifiedHash)
            if (!decision.allowed) {
              refuseQuota(stashResponse, decision)
              return null
            }
            return admission
          },
          charge: (meter, bytes) => chargeBytes(meter.ipKey, meter.identityKey, bytes),
        },
        request,
        response,
        split,
        parsedUrl.searchParams,
      )
      return
    }

    // A closed instance answers only its owner's account. This runs before the
    // room's existence is looked at, so a stranger cannot even learn whether a
    // computer is online here.
    if (!(await devAllowed(request, split.path))) {
      writeJson(response, 401, {
        error: 'SIGN_IN_REQUIRED',
        message: 'this relay carries one account only',
      })
      return
    }

    // The same answer whether the room is empty or was never issued. Distinguishing
    // them would let anyone enumerate which computers are currently online.
    const tunnel = rooms.get(split.room)
    if (tunnel === undefined || !tunnel.alive) {
      writeJson(response, 404, { error: 'not found' })
      return
    }

    const gates = await roomGate(request, response, split)
    if (gates === null) return
    const gateDecision = gates.decision

    // A token the gate verified is a better identity than the `x-mizar-account`
    // hash the phone claims: one cannot be spoofed, the other can, and the hash
    // is what decides which account pays for these bytes.
    const verifiedHash =
      gateDecision !== null && gateDecision.allowed && gateDecision.tokenHash !== ''
        ? gateDecision.tokenHash
        : null
    const body = await readBody(request, config.maxBodyBytes)
    if (body === null) {
      writeJson(response, 413, { error: 'request body too large' })
      return
    }

    // The data-plane meter, charged before the bytes are replayed. `admit` costs
    // a map lookup and refuses an over-quota caller here rather than after the
    // megabyte has crossed the uplink; the byte count is the request body plus
    // the answer the relay already knows it will carry.
    const { admission, decision } = admitRequest(request, split.room, body.length, verifiedHash)
    if (!decision.allowed) {
      refuseQuota(response, decision)
      return
    }
    const ipKey = admission.ipKey
    const identityKey = admission.identityKey

    try {
      const result = await tunnel.request(
        request.method ?? 'GET',
        split.path,
        forwardableHeaders(request),
        body.length === 0 ? null : body.toString('base64'),
      )
      // The cap is on the wire in both directions. It used to bound the phone's
      // request only, so whatever a computer answered was allocated and written
      // through unmeasured -- and in open-registration mode anybody may be a computer.
      const carried = result.body === null ? 0 : Buffer.byteLength(result.body, 'base64')
      if (carried > config.maxBodyBytes) {
        log(
          `relay: refused a ${Math.round(carried / 1024)}KB answer from room ${split.room} — ` +
            `over the ${Math.round(config.maxBodyBytes / 1024)}KB body cap`,
        )
        writeJson(response, 502, {
          error: 'the computer answered with more than this relay carries',
          detail: `${carried} bytes`,
        })
        return
      }
      const payload = result.body === null ? Buffer.alloc(0) : Buffer.from(result.body, 'base64')
      traffic.record(identityKey, body.length, carried)
      // The answer's bytes were not known at admission time, so they are charged
      // after the fact. The budget still refuses the *next* request once it is
      // spent; nothing already delivered is recalled.
      chargeBytes(ipKey, identityKey, carried)
      response.writeHead(result.status, {
        ...result.headers,
        'content-length': String(payload.length),
      })
      response.end(payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeJson(response, 502, { error: 'the computer did not answer', detail: message })
    }
  }

  /**
   * Accept one traffic report from another relay.
   *
   * This is the only account-ish route without a user session: it is
   * authenticated by the shared internal secret, carries no personal data beyond
   * the already-hashed identity keys, and is small and idempotent (counters add).
   */
  async function handleTrafficReport(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      accountsConfig === null ||
      accountsConfig.internalSecret === '' ||
      request.method !== 'POST'
    ) {
      writeJson(response, 404, { error: 'not found' })
      return
    }
    const presented = bearerToken(request)
    if (presented === null || !secretsEqual(presented, accountsConfig.internalSecret)) {
      writeJson(response, 401, { error: 'the internal secret is required' })
      return
    }
    const raw = await readBody(request, 1024 * 1024)
    if (raw === null) {
      writeJson(response, 413, { error: 'report too large' })
      return
    }
    const parsed = parseJsonObject(raw.toString('utf8'))
    if (parsed === null) {
      writeJson(response, 400, { error: 'a JSON object is required' })
      return
    }
    const relayId = typeof parsed['relayId'] === 'string' ? parsed['relayId'] : ''
    const role = parsed['role']
    const entries = parsed['entries'] ?? []
    const exhaustedRaw = parsed['exhausted'] ?? []
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(relayId) || (role !== 0 && role !== 1) || !Array.isArray(entries)) {
      writeJson(response, 400, { error: 'relayId, role and entries are required' })
      return
    }
    if (!Array.isArray(exhaustedRaw)) {
      writeJson(response, 400, { error: 'exhausted must be an array' })
      return
    }
    if (entries.length > 500 || exhaustedRaw.length > 500) {
      writeJson(response, 413, { error: 'at most 500 entries per report' })
      return
    }
    const clean = entries.flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return []
      const record = entry as Record<string, unknown>
      const identity = record['identity']
      const day = record['day']
      const bytesIn = record['in']
      const bytesOut = record['out']
      if (!isValidIdentity(identity) || !isValidDay(day)) return []
      if (typeof bytesIn !== 'number' || typeof bytesOut !== 'number') return []
      if (!Number.isFinite(bytesIn) || !Number.isFinite(bytesOut) || bytesIn < 0 || bytesOut < 0) return []
      return [{ identity, day, in: bytesIn, out: bytesOut }]
    })
    const cleanExhausted = exhaustedRaw.flatMap((item) => {
      if (typeof item !== 'object' || item === null) return []
      const record = item as Record<string, unknown>
      const identity = record['identity']
      const day = record['day']
      const bytes = record['bytes']
      if (!isValidIdentity(identity) || !isValidDay(day)) return []
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return []
      return [{ identity, day, bytes }]
    })
    traffic.ingest({
      relayId,
      role,
      entries: clean,
      exhausted: cleanExhausted,
    })
    writeJson(response, 200, { ok: true, accepted: clean.length, exhausted: cleanExhausted.length })
  }

  /**
   * The room a request's tunnel credential owns, or `null` when it presents
   * nothing this relay accepts.
   *
   * The same rule as the tunnel upgrade: any well-formed credential on an open
   * relay, only a configured one otherwise. Extracted because push, the stash
   * and the device-revocation endpoint all need it and a fourth inline copy is
   * where the rules start to disagree.
   *
   * @param request - the request.
   * @returns the room, or `null`.
   */
  function tunnelRoomOf(request: IncomingMessage): string | null {
    const presented = bearerToken(request)
    if (presented === null || presented.length < 16) return null
    if (config.tokens.length > 0 && !config.tokens.some((token) => secretsEqual(token, presented))) {
      return null
    }
    return deriveRoom(presented)
  }

  /**
   * Answer one push request.
   *
   * Authenticated by the tunnel credential, and the room is derived from it --
   * the same derivation the tunnel upgrade uses, so a computer can only ever register
   * a token against its own room. The phone never calls this: it hands its token
   * to the computer over the authenticated Mizar protocol, and the computer brings it
   * here. That is what keeps a second trust relationship out of the design.
   *
   * @param request - the request.
   * @param response - the response to fill.
   * @param path - the endpoint, with the prefix removed.
   */
  async function handlePush(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
  ): Promise<void> {
    const room = tunnelRoomOf(request)
    if (room === null) {
      writeJson(response, 401, { error: 'a tunnel credential is required' })
      return
    }

    const raw = await readBody(request, MAX_PUSH_BODY_BYTES)
    if (raw === null) {
      writeJson(response, 413, { error: 'request body too large' })
      return
    }
    let parsed: unknown = null
    if (raw.length > 0) {
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch {
        parsed = null
      }
    }

    switch (path) {
      case 'register': {
        const device = readDevice(parsed)
        if (device === null) {
          writeJson(response, 400, {
            error:
              'deviceId and a token valid for its platform are required, and a hex liveActivityToken when one is sent',
          })
          return
        }
        // The registry is in memory and a room only exists once a device is
        // registered, so this is what bounds it: a room already known keeps
        // working (its computer re-announces every reconnect), a new one past the
        // limit does not.
        if (!pushRegistry.has(room) && pushRegistry.roomCount >= config.maxRooms) {
          log(`push: refused a room — already holding ${config.maxRooms} of them`)
          writeJson(response, 429, { error: 'this relay holds as many push rooms as it may have' })
          return
        }
        if (!pushRegistry.register(room, device)) {
          writeJson(response, 429, { error: 'this room has as many devices as it may have' })
          return
        }
        log(
          `push: registered ${device.deviceId} (${device.platform}, ${device.environment ?? 'n/a'}) for room ${room}`,
        )
        writeJson(response, 200, {
          ok: true,
          devices: pushRegistry.devices(room).length,
          enabled: pushEnabled,
          activitySnapshotNeeded: pushRegistry.needsActivitySnapshot(room),
        })
        return
      }

      case 'unregister': {
        const deviceId = (parsed as { deviceId?: unknown } | null)?.deviceId
        if (typeof deviceId !== 'string' || deviceId === '') {
          writeJson(response, 400, { error: 'deviceId is required' })
          return
        }
        const removed = pushRegistry.unregister(room, deviceId)
        writeJson(response, 200, { ok: true, removed, devices: pushRegistry.devices(room).length })
        return
      }

      case 'notify': {
        const notification = readNotification(parsed)
        if (notification === null) {
          writeJson(response, 400, { error: 'title and body are required' })
          return
        }
        const outcome = await deliver({ registry: pushRegistry, apns, fcm, log }, room, notification)
        writeJson(response, 200, { ok: true, ...outcome })
        return
      }

      case 'activity': {
        // A Live Activity started from the computer rather than from the phone.
        // The plugin names the rows and the phase; the relay decides which token
        // each one is addressed to, because only it holds the tokens.
        const activity = readActivity(parsed)
        if (activity === null) {
          writeJson(response, 400, {
            error: 'phase must be "start" or "update", with one or two rows carrying a sessionId and runningSince',
          })
          return
        }
        const outcome = await deliverActivity({ registry: pushRegistry, apns, fcm, log }, room, activity)
        writeJson(response, 200, { ok: true, ...outcome })
        return
      }

      case 'status': {
        // Deliberately no tokens: this is the endpoint an operator curls to find
        // out why their phone is silent, and a diagnostic that leaks credentials
        // is not a diagnostic.
        writeJson(response, 200, {
          ok: true,
          devices: pushRegistry.devices(room).map((device) => ({
            deviceId: device.deviceId,
            platform: device.platform,
            androidPushVersion: device.androidPushVersion,
            environment: device.environment,
            locale: device.locale,
            // Read-only, and the first thing to check when one kind of
            // notification is missing on a phone that gets the others: it says
            // what this device asked not to be sent.
            mutedKinds: device.mutedKinds,
            registeredAt: device.registeredAt,
          })),
          enabled: pushEnabled,
        })
        return
      }

      default:
        writeJson(response, 404, { error: 'not found' })
    }
  }

  /**
   * Accept a phone's announcement socket.
   *
   * Authenticated with the same session token the data plane uses. The socket
   * carries no conversation and is not a room: it exists only to hand the phone
   * a banner the moment one is created. A phone that cannot hold a socket polls
   * `/account/v1/announcements` instead; the two answer with the same objects.
   *
   * @param request - the upgrade request.
   * @param socket - the raw socket, before `ws` takes it.
   * @param head - bytes already read from the socket.
   */
  async function handleAnnouncementUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const refuse = (status: number, reason: string): void => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`)
      socket.destroy()
    }
    if (announcements === null) {
      refuse(404, 'Not Found')
      return
    }
    const parsed = new URL(request.url ?? '/', 'http://relay.invalid')
    const header = request.headers['x-mizar-session']
    const headerToken = Array.isArray(header) ? header[0] : header
    const queryToken = parsed.searchParams.get('session')
    const token =
      (typeof headerToken === 'string' && headerToken.trim() !== '' ? headerToken.trim() : null) ??
      (queryToken !== null && queryToken.trim() !== '' ? queryToken.trim() : null) ??
      bearerToken(request)
    const user = token === null ? null : await verifySession(token, clientIdOf(request))
    if (user === null) {
      refuse(401, 'Unauthorized')
      return
    }
    wss.handleUpgrade(request, socket, head, (phone: WebSocket) => {
      announcementSockets.add(phone)
      phone.on('close', () => announcementSockets.delete(phone))
      phone.on('error', () => announcementSockets.delete(phone))
      try {
        phone.send(JSON.stringify({ type: 'snapshot', announcements: announcements.active() }))
      } catch {
        announcementSockets.delete(phone)
        phone.terminate()
      }
    })
  }

  server.on('upgrade', (request, socket, head) => {
    const url = request.url ?? '/'

    if (url === ANNOUNCEMENT_PATH || url.startsWith(`${ANNOUNCEMENT_PATH}?`)) {
      void handleAnnouncementUpgrade(request, socket, head)
      return
    }

    if (url === TUNNEL_PATH || url.startsWith(`${TUNNEL_PATH}?`)) {
      handleTunnelUpgrade(request, socket, head)
      return
    }

    // The room socket is the only branch that may need an account answer, so it
    // is the only one lifted into an async function. A caller that fails the
    // check is answered and dropped; nothing upstream is disturbed.
    void handleRoomUpgrade(request, socket, head).catch(() => {
      if (!socket.destroyed) socket.destroy()
    })
  })

  /**
   * One phone's session socket, after the two fixed endpoints were ruled out.
   *
   * Asynchronous because the closed-relay gate resolves a session against the
   * account service, and a refusal has to happen before a slot is taken or the
   * computer is asked to open anything.
   */
  async function handleRoomUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const split = splitRoomPath(request.url ?? '/')
    if (split === null) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }

    if (!(await devAllowed(request, split.path))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const tunnel = rooms.get(split.room)
    if (tunnel === undefined || !tunnel.alive) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }

    // The session socket is where every conversation byte goes, so this is the
    // gate that matters most. It runs before a slot is taken or the computer is
    // disturbed: an unpaid caller never causes a `ws-open` to be sent upstream.
    const gateDecision =
      paidGate === null || isGateExempt(split.path) ? null : paidGate.authorize(request.headers)
    if (gateDecision !== null && !gateDecision.allowed) {
      refuseUpgrade(socket, gateDecision)
      return
    }

    const peer = clientAddress(request.socket.remoteAddress, request.headers, config.trustProxy !== false)
    const verifiedHash =
      gateDecision !== null && gateDecision.allowed && gateDecision.tokenHash !== ''
        ? gateDecision.tokenHash
        : null
    const identity =
      verifiedHash === null
        ? identityFor(request.headers, {
            room: split.room,
            peer,
            userAgent: request.headers['user-agent'] ?? '',
          })
        : { kind: 'account' as const, hash: verifiedHash, key: `account:${verifiedHash}` }
    const ipKey = addressKey(peer, verifiedHash)

    // `maxClientsPerRoom` is the only bound on how many sockets one room holds,
    // and it counts the ones still waiting for the computer as well as the bridged
    // ones: the upgrade is deferred, so a room with a slow computer would otherwise
    // accept every socket that arrived before the first answer.
    const held = phoneSlots.get(split.room) ?? 0
    if (held >= config.maxClientsPerRoom) {
      log(
        `relay: refused a phone socket for room ${split.room} — ` +
          `${config.maxClientsPerRoom} already open`,
      )
      socket.write('HTTP/1.1 429 Too Many Requests\r\nretry-after: 5\r\n\r\n')
      socket.destroy()
      return
    }

    // The data-plane meter, charged one request for the upgrade itself. The
    // frames are then charged individually in `bridgePhone`, which is where the
    // real bytes are. Checking here means a caller that has spent its request
    // budget cannot even take a phone slot.
    const quotaDecision = admitBytes(ipKey, identity.key, 0)
    if (!quotaDecision.allowed) {
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          `retry-after: ${quotaDecision.retryAfterSeconds ?? 60}\r\n` +
          `x-mizar-quota: ${quotaDecision.reason ?? 'rate'}\r\n` +
          'connection: close\r\n\r\n',
      )
      socket.destroy()
      return
    }

    phoneSlots.set(split.room, held + 1)
    // One release per socket, on whichever of its events comes first. The raw
    // Duplex outlives the upgrade -- `ws` wraps it rather than replacing it --
    // so this covers a socket that never completed the handshake too.
    let slotReleased = false
    const releaseSlot = (): void => {
      if (slotReleased) return
      slotReleased = true
      const remaining = (phoneSlots.get(split.room) ?? 1) - 1
      if (remaining <= 0) phoneSlots.delete(split.room)
      else phoneSlots.set(split.room, remaining)
    }
    socket.once('close', releaseSlot)
    socket.once('error', releaseSlot)

    // The raw socket is left unanswered until the computer says yes. Answering first
    // and closing afterwards would show the phone a socket that opened and died,
    // which reads as a bug in the app rather than as an unreachable computer.
    const entry = {
      socket,
      timer: setTimeout(() => {
        waiting.delete(entry)
        socket.write('HTTP/1.1 504 Gateway Timeout\r\n\r\n')
        socket.destroy()
      }, config.requestTimeoutMs),
    }
    entry.timer.unref?.()
    waiting.add(entry)

    /** The phone went away before the computer answered. */
    const onSocketGone = (): void => {
      clearTimeout(entry.timer)
      waiting.delete(entry)
      // Tell the computer as well. `ws` does not call back for a socket that is
      // already destroyed when the upgrade completes, so a stream the computer
      // opened after the phone left would otherwise keep its local socket and
      // its map entry until the tunnel reconnects.
      opened.stream?.close(1001, 'the phone went away')
    }
    socket.on('close', onSocketGone)
    socket.on('error', onSocketGone)

    // Held in an object rather than a `let` so the callbacks below can read them
    // without TypeScript narrowing each to the `null` it had at closure-creation
    // time -- neither can exist before the call that creates it returns.
    //
    // The phone socket arrives asynchronously, which is what makes this necessary:
    // the stream's handlers are fixed when it opens and the socket they must talk
    // to does not exist yet -- and, for data coming back, will not exist for
    // another round trip. A first version of this left `onMessage` empty with a
    // comment explaining that the computer "does not send before the upgrade
    // completes", which was true and beside the point: the handler is permanent,
    // and so the computer's answers had nowhere to go for the life of the stream.
    const opened: { stream: TunnelStream | null; phone: WebSocket | null } = {
      stream: null,
      phone: null,
    }
    opened.stream = tunnel.openStream(split.path, forwardableHeaders(request), {
      onOpened: () => {
        const stream = opened.stream
        if (stream === null) return
        clearTimeout(entry.timer)
        waiting.delete(entry)
        socket.removeListener('close', onSocketGone)
        socket.removeListener('error', onSocketGone)
        // The phone can leave while the computer is still dialling its local
        // listener. `ws` silently destroys an unusable socket during the upgrade
        // and never calls back, so asking first is the only way to avoid a
        // stream nobody can close.
        if (socket.destroyed || !socket.writable) {
          stream.close(1001, 'the phone went away')
          return
        }
        wss.handleUpgrade(request, socket, head, (phone: WebSocket) => {
          opened.phone = phone
          bridgePhone(phone, stream, identity, ipKey)
        })
      },
      onError: (message) => {
        clearTimeout(entry.timer)
        waiting.delete(entry)
        log(`relay: stream refused for room ${split.room}: ${message}`)
        // Before the upgrade there is still an HTTP request to answer, and saying
        // 502 is far more useful than a socket that opens and immediately dies.
        // After it, the phone socket is the only thing left to close.
        if (opened.phone !== null) {
          opened.phone.close(1011, 'the computer dropped the stream')
        } else if (!socket.destroyed) {
          socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
          socket.destroy()
        }
      },
      onMessage: (data, binary) => {
        // The last hop before the phone, and the only place that knows the
        // phone's limit. iOS's `URLSessionWebSocketTask` refuses any message
        // over one mebibyte and **closes the socket** -- so forwarding an
        // oversized frame does not deliver an answer, it kills the connection:
        //
        //   input message size 4959085 exceeds maximum message size 1048576
        //   Read completed with an error Message too long
        //
        // The plugin guards its own output too, but a plugin older than this
        // relay is a normal state during an upgrade, and a limit that depends on
        // the far end having been upgraded is not a limit.
        if (data.length > config.maxMessageBytes) {
          log(
            `relay: refusing a ${Math.round(data.length / 1024)}KB frame for room ${split.room} — ` +
              'the phone would drop the connection instead',
          )
          return
        }
        traffic.record(identity.key, 0, data.length)
        // Computer -> phone bytes spend the same daily budget. A refusal here
        // used to drop the frame and keep the socket, which is the worst of the
        // two: the request it answered then waits out its full 60 s timeout and
        // the app never learns the allowance is gone (it only reads the close
        // reason). Close with the reason instead -- the day is over for this
        // identity either way.
        const decision = admitFrameBytes(ipKey, identity.key, data.length)
        if (!decision.allowed) {
          const reason =
            decision.reason === 'budget' ? 'traffic allowance spent' : 'frame rate exceeded'
          opened.phone?.close(1008, reason)
          opened.stream?.close(1008, reason)
          return
        }
        // A phone that has stopped reading must not grow the relay's memory
        // without bound. The tunnel side has always had this cap; the phone side
        // did not.
        const phone = opened.phone
        if (phone === null) return
        if (phone.bufferedAmount > 8 * 1024 * 1024) {
          log(`relay: closing a phone in room ${split.room} — it stopped reading`)
          phone.close(1011, 'the phone stopped reading')
          opened.stream?.close(1011, 'the phone stopped reading')
          return
        }
        phone.send(data, { binary })
      },
      onClose: (code, reason) => {
        clearTimeout(entry.timer)
        waiting.delete(entry)
        opened.phone?.close(saneCloseCode(code), reason)
      },
    })

    if (opened.stream === null) {
      clearTimeout(entry.timer)
      waiting.delete(entry)
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        socket.destroy()
      }
    }
  }

  /** Move bytes between a phone WebSocket and its tunnel stream. */
  function bridgePhone(
    phone: WebSocket,
    stream: TunnelStream,
    identity: ReturnType<typeof identityFor>,
    ipKey: string | null,
  ): void {
    // The phone joins the keepalive round here. Its silence is measured from
    // now rather than from the epoch, so a socket that never answers is dropped
    // on the round after the one that first pings it.
    phones.set(phone, Date.now())
    phone.on('pong', () => phones.set(phone, Date.now()))
    phone.on('message', (data: Buffer, isBinary: boolean) => {
      if (data.length > config.maxMessageBytes) {
        phone.close(1009, 'message too large')
        stream.close(1009, 'message too large')
        return
      }
      // Phone -> computer bytes spend the budget too. A *budget* refusal closes
      // the socket: the day is genuinely over for this account. A *rate*
      // refusal is the frame-flood breaker (see `admitFrameBytes`), and it
      // closes too, with its own sentence: dropping the frame while keeping the
      // socket up is what used to make a refused request look like a hung one
      // for the next sixty seconds.
      const decision = admitFrameBytes(ipKey, identity.key, data.length)
      if (!decision.allowed) {
        if (decision.reason === 'budget') {
          phone.close(1008, 'traffic allowance spent')
          stream.close(1008, 'traffic allowance spent')
        } else {
          phone.close(1008, 'frame rate exceeded')
          stream.close(1008, 'frame rate exceeded')
        }
        return
      }
      traffic.record(identity.key, data.length, 0)
      // A refused write is not delivery. Closing is the only signal left after
      // the frame is gone: the alternative is the phone waiting out a timeout
      // (or an upload discovering a gap chunks later).
      if (!stream.send(Buffer.isBuffer(data) ? data : Buffer.from(String(data)), isBinary)) {
        phone.close(1011, 'the tunnel could not carry the frame')
        stream.close(1011, 'the tunnel could not carry the frame')
      }
    })
    phone.on('close', (code: number, reason: Buffer) => {
      // The phone's code is forwarded, and a `close` handler is given reserved
      // codes like 1006 that must not be sent on. Replaying one unexamined took
      // the plugin down with a TypeError.
      phones.delete(phone)
      stream.close(saneCloseCode(code), reason.toString('utf8'))
    })
    phone.on('error', () => {
      phones.delete(phone)
      stream.close(1011, 'phone socket error')
    })
  }

  /** Authenticate and attach a computer's tunnel. */
  function handleTunnelUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Self-registration. A relay that issued credentials would need an operator
    // to hand them out and a user to type them, which is the configuration this
    // design exists to remove -- so any well-formed credential is accepted and
    // the room is derived from it.
    //
    // That is safe for the reason the room is derived rather than chosen: the
    // room is 60 bits of a hash of a secret this computer generated locally, so
    // knowing one tells you nothing about any other. What the relay must guard
    // is not who may connect but how many may, which is what the limits below
    // are for.
    const presented = bearerToken(request)
    if (presented === null || presented.length < 16) {
      log('relay: tunnel refused — a credential of at least 16 characters is required')
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    if (accountsConfig?.requireSession === true) {
      const session = request.headers['x-mizar-session']
      const deviceId = request.headers['x-mizar-client-id']
      if (typeof session !== 'string' || session === '' || typeof deviceId !== 'string' || deviceId === '') {
        log('relay: tunnel refused — this relay requires a signed-in desktop')
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
    }

    if (config.tokens.length > 0 && !config.tokens.some((token) => secretsEqual(token, presented))) {
      log('relay: tunnel refused — this relay only accepts its configured credentials')
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    // Behind the documented nginx deployment every tunnel arrives from
    // 127.0.0.1, and counting the proxy would turn this per-address limit into a
    // global one: four computers online and the fifth refused. The headers are
    // read only when the peer is loopback, so a relay exposed directly keeps
    // counting the real peer. See client-address.ts.
    //
    // The count is per address *group* (an IPv6 peer is aggregated to its /64),
    // so privacy-address rotation inside one subscriber's delegation cannot
    // mint fresh allowances. See `addressGroup`.
    const peer = clientAddress(
      request.socket.remoteAddress,
      request.headers,
      config.trustProxy !== false,
    )
    const peerKey = addressGroup(peer)
    if (tunnelsPerIp.get(peerKey) !== undefined && (tunnelsPerIp.get(peerKey) ?? 0) >= config.maxTunnelsPerIp) {
      log(`relay: tunnel refused — ${peer} already has ${config.maxTunnelsPerIp} tunnels`)
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n')
      socket.destroy()
      return
    }

    const room = deriveRoom(presented)
    if (rooms.get(room) === undefined && rooms.size >= config.maxRooms) {
      log(`relay: tunnel refused — already serving ${config.maxRooms} rooms`)
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      socket.destroy()
      return
    }

    wss.handleUpgrade(request, socket, head, (host: WebSocket) => {
      tunnelsPerIp.set(peerKey, (tunnelsPerIp.get(peerKey) ?? 0) + 1)
      // The computer says on its upgrade whether it can read framed `ws-msg`.
      // A build older than this header keeps the JSON + base64 spelling, which
      // is what makes a relay deployment and a desktop update independent.
      const binaryFrames = request.headers['x-mizar-tunnel-frames'] === 'binary'
      const tunnelFeatures = String(request.headers['x-mizar-tunnel-features'] ?? '')
        .split(',')
        .map((feature) => feature.trim())
      const bootstrapRead = tunnelFeatures.includes(BOOTSTRAP_READ_FEATURE)
      const tunnel = new Tunnel(
        {
          send: (text) => host.send(text),
          ...(binaryFrames ? { sendBytes: (data: Buffer) => host.send(data) } : {}),
          close: (code, reason) => host.close(code, reason),
          on: (event, listener) => host.on(event, listener as never),
          get bufferedAmount() {
            return host.bufferedAmount
          },
        },
        config.requestTimeoutMs,
        8 * 1024 * 1024,
        binaryFrames,
        bootstrapRead,
      )

      const displaced = rooms.register(room, tunnel)
      pushRegistry.setRoomAvailable(room, false)
      displaced?.close(4000, 'replaced by a newer tunnel')

      // The self-hosted computer directory. Registered before the account half
      // because a self-hosted relay has no account half at all: the headers the
      // computer sent on the upgrade are the whole of what a phone's list knows
      // about it.
      let desktopTicket: number | null = null
      if (selfHost !== null) {
        const entry = readDeviceHeaders(request.headers, room, clock())
        desktopTicket = desktops.register(entry)
        log(`relay: ${room} is listed as "${entry.name}" (${entry.platform})`)
      }

      // The account half of this tunnel: optional today, required by the relay
      // that has no anonymous traffic. A rejected session closes the socket so a
      // signed-out desktop cannot linger as an online-but-unreachable device.
      const session = request.headers['x-mizar-session']
      const accountDevice = request.headers['x-mizar-client-id']
      if (
        (accountStore !== null || upstreamAccountURL !== null) &&
        typeof session === 'string' &&
        session !== '' &&
        typeof accountDevice === 'string' &&
        accountDevice !== ''
      ) {
        void verifySession(session, accountDevice)
          .then((user) => {
            if (user === null) throw new Error('session refused')
            hostPresence.set(room, { userId: user.id, deviceId: accountDevice, tunnel })
            log(`relay: ${accountDevice} is online for ${user.id}`)
          })
          .catch(() => {
            log('relay: tunnel presented an account session the account service refused')
            host.close(4401, 'account session rejected')
          })
      } else if (accountStore !== null || upstreamAccountURL !== null) {
        // A tunnel with no account headers costs the operator a mystery: the
        // computer is connected and still not in the phone's list.
        log('relay: tunnel connected without an account session — it will not appear in /desktops')
      }
      log(
        `relay: tunnel for room ${room} connected${displaced ? ' (replaced a stale one)' : ''}` +
          (binaryFrames ? ' with binary ws-msg' : ''),
      )

      let released = false
      host.on('close', () => {
        if (!released) {
          released = true
          const remaining = (tunnelsPerIp.get(peerKey) ?? 1) - 1
          if (remaining <= 0) tunnelsPerIp.delete(peerKey)
          else tunnelsPerIp.set(peerKey, remaining)
        }
        const wasCurrent = rooms.remove(room, tunnel)
        if (hostPresence.get(room)?.tunnel === tunnel) hostPresence.delete(room)
        // Only the ticket this tunnel registered may remove the row: a room
        // that was displaced by a newer tunnel must keep showing the newer one.
        if (desktopTicket !== null) desktops.unregister(room, desktopTicket)
        if (wasCurrent) {
          pushRegistry.setRoomAvailable(room, false)
          void deliverActivityPresence({ registry: pushRegistry, apns, log }, room)
            .catch(() => log(`push: could not update unavailable room ${room}`))
          log(`relay: tunnel for room ${room} disconnected`)
        }
      })

      host.send(
        JSON.stringify({
          t: 'welcome',
          room,
          protocolVersion: TUNNEL_PROTOCOL_VERSION,
          // Said back so the computer knows this relay will read binary frames
          // before it sends any. Both directions are on or off together: a
          // half-negotiated direction would be a framing bug waiting to happen.
          ...(binaryFrames ? { wsMsgBinary: true } : {}),
          ...(bootstrapRead ? { features: [BOOTSTRAP_READ_FEATURE] } : {}),
        }),
      )
    })
  }

  /**
   * Keep every computer awake, and drop the ones that stop answering.
   *
   * The ping is what turns a half-open tunnel into a disconnect the relay can
   * act on. Without it a computer whose process died keeps a socket that accepts
   * writes, and every phone request pays a full timeout to discover it.
   */
  let pingCounter = 0
  const interval = Math.max(5_000, Math.floor(config.tunnelIdleMs / 3))
  const sweeper = setInterval(() => {
    for (const room of rooms.rooms) {
      const tunnel = rooms.get(room)
      if (tunnel === undefined || !tunnel.alive) continue
      if (!tunnel.responsiveWithin(config.tunnelIdleMs)) {
        log(`relay: tunnel for room ${room} stopped answering; dropping it`)
        tunnel.close(4001, 'no pong within the idle window')
        rooms.remove(room, tunnel)
        continue
      }
      pingCounter += 1
      tunnel.ping(`p${pingCounter}`)
    }
  }, interval)
  sweeper.unref?.()

  /**
   * Keep every phone awake, and drop the ones that stop answering.
   *
   * The sibling of the tunnel sweeper above, one hop closer to the operator.
   * The value carried per socket is the last time it gave any sign of life: a
   * pong, mostly, since the ping asks for one, and any unsolicited pong counts
   * too. A phone whose answer is more than two intervals old is not a slow
   * phone — a live one answers within a round trip — it is a socket only this
   * side still believes in, one that holds its stream, and the computer's local
   * end of it, open for nothing. Terminating it is what lets both ends clean up
   * instead of waiting out a timeout that never fires.
   */
  const keepaliveMs = phoneKeepaliveMs()
  const phones = new Map<WebSocket, number>()
  const phoneSweeper = setInterval(() => {
    const now = Date.now()
    for (const [phone, lastAnswer] of phones) {
      if (now - lastAnswer > keepaliveMs * 2) {
        log('relay: a phone stopped answering its keepalive; dropping it')
        phones.delete(phone)
        phone.terminate()
        continue
      }
      phone.ping()
    }
  }, keepaliveMs)
  phoneSweeper.unref?.()

  // Awaited so the returned port is the real one. Binding port 0 is how the
  // tests avoid colliding with a relay someone is actually running, and a
  // synchronous read of `server.address()` happens before the bind completes --
  // it would report the requested 0 rather than the assigned port.
  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : config.port)
    })
  })
  log(`relay: listening on ${config.host}:${boundPort}`)

  // The private relay-to-relay listener. Bound to one address on purpose: a
  // port opened on every interface is not a private link, and the endpoints
  // behind it carry survey answers and traffic reports.
  let internalServer: Server | null = null
  let internalBoundPort: number | null = null
  const internalConfig = config.internal ?? null
  if (internalConfig !== null) {
    const privateServer = createServer((request, response) => {
      const url = request.url ?? '/'
      if (!url.startsWith('/internal/v1/')) {
        writeJson(response, 404, { error: 'not found' })
        return
      }
      void handleInternal(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    internalServer = privateServer
    internalBoundPort = await new Promise<number>((resolve, reject) => {
      privateServer.once('error', reject)
      privateServer.listen(internalConfig.port, internalConfig.host, () => {
        const address = privateServer.address()
        resolve(typeof address === 'object' && address !== null ? address.port : internalConfig.port)
      })
    })
    log(`relay: internal listener on ${internalConfig.host}:${internalBoundPort}`)
  }
  log(
    config.tokens.length === 0
      ? 'relay: open registration — any plugin may register a room'
      : `relay: ${config.tokens.length} configured credential(s)`,
  )
  if (paidGate !== null) {
    log(
      paidGate.mode === 'enforce'
        ? 'relay: paid gate is enforcing — only paying accounts are carried' +
            (gateConfig?.allowUnaccounted === true ? ' (unaccounted phones allowed)' : '')
        : 'relay: paid gate is observing — refusals are counted and logged, nothing is blocked',
    )
  }

  const probe = startProbe(config, log)
  // The direct path's address discovery. Same reply limits as the probe: both
  // answer a source address nobody verified, so both are bounded the same way.
  const stunLimits = resolveAbuse(config)
  const stun = startStunServer({
    port: config.stunPort,
    limits: {
      repliesPerSecond: stunLimits.probeRepliesPerSecond,
      repliesPerSecondPerSource: stunLimits.probeRepliesPerSecondPerSource,
    },
    log,
  })

  return {
    port: boundPort,
    internalPort: internalBoundPort,
    close: async () => {
      clearInterval(sweeper)
      if (stashSweeper !== null) clearInterval(stashSweeper)
      await traffic.close()
      await mailService?.close()
      await accountStore?.close()
      for (const entry of waiting) clearTimeout(entry.timer)
      waiting.clear()
      rooms.closeAll()
      // The banner sockets are not rooms: nothing closes them when a phone
      // goes away, and `wss.close` waits for every one of them.
      for (const socket of announcementSockets) {
        try {
          socket.terminate()
        } catch {
          // Already gone.
        }
      }
      announcementSockets.clear()
      apns?.close()
      fcm?.close()
      probe?.close()
      stun?.close()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (internalServer !== null) {
        await new Promise<void>((resolve) => internalServer?.close(() => resolve()))
      }
    },
  }
}

/**
 * The UDP endpoint probe.
 *
 * This is the relay being useful with the one thing a computer behind a campus
 * firewall cannot do for itself: it has a public address, so it can tell each
 * peer where that peer appears from the outside. That is the whole of STUN for
 * this purpose, in about twenty lines, and it means no third-party service is
 * needed for hole punching.
 *
 * The reply is JSON rather than RFC 5389, because the only consumer is this
 * project's own code and a readable answer is worth more here than
 * interoperability with a browser.
 *
 * It is also the relay's one spoofable surface: UDP source addresses can be
 * forged, so an unthrottled responder is a reflection amplifier pointed at
 * whoever an attacker names. Two limits keep it from being one -- a per-source
 * cap for the ordinary case and a global cap that a distributed spoof cannot
 * walk past -- plus a hard bound on how large a reply grows, so the
 * amplification factor stays near one instead of near the ratio an attacker
 * would choose.
 *
 * @param config - the relay configuration.
 * @param log - where to report.
 * @returns the socket, or `null` when the probe is disabled.
 */
function startProbe(config: RelayConfig, log: (message: string) => void): UdpSocket | null {
  if (config.probePort <= 0) return null
  const abuse = resolveAbuse(config)
  const socket = createSocket('udp4')
  // The same guard the STUN responder uses: the two are the relay's only
  // services that answer an unverified source address, so the protection
  // against being used as a reflector lives in one place and is tested once.
  const guard = new UdpGuard({
    repliesPerSecond: abuse.probeRepliesPerSecond,
    repliesPerSecondPerSource: abuse.probeRepliesPerSecondPerSource,
  })

  socket.on('message', (data: Buffer, from) => {
    // Any payload earns an answer; the peer wants its own address back, not a
    // handshake.
    if (!guard.allow(from.address)) return

    // The token is echoed so a peer can match an answer to its own probe. It is
    // capped and the reply is otherwise fixed-size, which is what keeps the
    // amplification factor near one: a request of any size earns at most this
    // many bytes back, so the reflector is not worth an attacker's bandwidth.
    const MAX_ECHO_BYTES = 32
    const echoed = data.length > 0 && data.length <= MAX_ECHO_BYTES ? data.toString('utf8') : null
    const reply = JSON.stringify({
      address: from.address,
      port: from.port,
      token: echoed,
    })
    const payload = Buffer.from(reply, 'utf8')
    // A final hard bound, independent of the fields above: under one MTU and
    // always smaller than a maximal request, so the reply can never be the
    // larger half of the exchange.
    if (payload.length > 512) return
    socket.send(payload, from.port, from.address)
  })
  socket.on('error', (error) => log(`relay: probe socket error: ${error.message}`))
  socket.bind(config.probePort, '0.0.0.0', () => {
    log(`relay: endpoint probe on udp/${config.probePort}`)
  })
  return socket
}

/**
 * Start from configuration, or exit with the reason.
 *
 * A config error is a start-up failure, not a runtime one: a relay with no
 * tokens accepts nothing, and one with a typo'd port is not running where anyone
 * expects. Failing loudly beats being up and useless.
 */
export function main(): void {
  let config: RelayConfig
  try {
    config = loadConfig()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
    return
  }

  void startRelay(config)
    .then((relay) => {
      const shutdown = (signal: string): void => {
        console.log(`relay: ${signal}, shutting down`)
        void relay.close().then(() => process.exit(0))
      }
      process.on('SIGTERM', () => shutdown('SIGTERM'))
      process.on('SIGINT', () => shutdown('SIGINT'))
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}

// Run when invoked directly, stay importable when a test wants a relay.
//
// Compare URLs, not file names: on Windows `process.argv[1]` is
// `D:\...\lib\index.js`, so splitting on '/' leaves the whole path and
// `endsWith` never matches — `node lib/index.js` then exits 0 without
// listening, which looks exactly like a crashed deploy.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
