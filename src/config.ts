/**
 * Relay configuration.
 *
 * Deliberately a file rather than a database: this relay serves one operator and
 * a handful of computers, and a token list that fits in a text file is easier to
 * audit than a schema. Everything here has an environment-variable override so a
 * container deployment does not need a writable filesystem.
 *
 * @module dsh-mizar-relay/config
 */
import { readFileSync } from 'node:fs'
import type { ApnsConfig } from './apns.js'
import type { FcmConfig } from './fcm.js'

/** How the relay is configured. */
/** Which accounts a closed (laboratory) relay carries. */
export interface DevAccessConfig {
  /** Lowercase account emails. An empty list means "not a closed relay". */
  readonly allowedEmails: readonly string[]
}

export interface RelayConfig {
  /** Port the plain-HTTP server listens on. TLS is the reverse proxy's job. */
  /**
   * A closed relay's guest list, by account email.
   *
   * Absent on every normal instance: a relay that carries the public opens its
   * rooms to anyone the paywall allows. A lab relay sets this so that only the
   * named accounts may reach its rooms at all; the check resolves the phone's
   * session against the account service and compares the email on the answer.
   */
  readonly devAccess?: DevAccessConfig | null
  readonly port: number
  /** Interface to bind. Loopback by default, because nginx sits in front. */
  readonly host: string
  /**
   * Tunnel credentials to accept, or empty to accept any.
   *
   * Empty is the normal mode, and the one that makes the plugin configurable by
   * doing nothing: a relay issues no credentials, every plugin invents its own
   * on first run, and the room is derived from whatever it presents. There is
   * nothing for an operator to hand out and nothing for a user to type.
   *
   * Non-empty restricts the relay to a known set, which is what a self-hoster
   * running a private relay wants. The check is a string comparison against a
   * list, so it is not a defence against a determined attacker -- it is a way to
   * keep one's own relay private.
   */
  readonly tokens: readonly string[]
  /**
   * Whether a local reverse proxy's `X-Real-IP` / `X-Forwarded-For` may say
   * which computer a tunnel belongs to.
   *
   * The documented deployment puts nginx in front and the relay on loopback, so
   * every tunnel then arrives from `127.0.0.1`: without this, the per-address
   * limit below counts the proxy and becomes a global cap. Only a connection
   * whose TCP peer is loopback is ever attributed to a header, so a relay
   * exposed directly cannot be talked out of its real peer.
   */
  readonly trustProxy: boolean
  /**
   * Tunnels allowed from one address.
   *
   * The relay is open, so without this a single host can register rooms until
   * the process runs out of memory. Four is generous for one household and far
   * below what a script would want.
   */
  readonly maxTunnelsPerIp: number
  /** Rooms served at once. Bounds memory regardless of how connections arrive. */
  readonly maxRooms: number
  /** Largest request body the relay will carry, in bytes. */
  readonly maxBodyBytes: number
  /**
   * Largest single WebSocket message the relay will carry, in bytes.
   *
   * Below iOS's hard limit of one mebibyte, because exceeding it does not
   * truncate the message -- it closes the socket, and the operator loses the
   * connection rather than the answer.
   */
  readonly maxMessageBytes: number
  /** Concurrent client connections allowed per room. */
  readonly maxClientsPerRoom: number
  /** How long a phone request waits for the computer before it is failed, in ms. */
  readonly requestTimeoutMs: number
  /** How long a tunnel may go without a pong before it is dropped, in ms. */
  readonly tunnelIdleMs: number
  /** UDP port for the endpoint probe, or 0 to disable. */
  readonly probePort: number
  /**
   * UDP port for the STUN responder, or `0` to disable it.
   *
   * Standard 3478 on purpose: it is the one port a restricted network is most
   * likely to recognise as STUN and let out, and clients are configured with an
   * explicit address anyway, so there is nothing to gain from being unusual.
   */
  readonly stunPort: number
  /**
   * How to reach Apple, or `null` when this relay does not send notifications.
   *
   * `null` is the default and a perfectly good deployment: everything except
   * notifications works without it, and a self-hoster who does not want a signing
   * key on their server should not have to have one.
   */
  readonly apns: ApnsConfig | null
  /**
   * How to reach Google, or `null` when this relay does not notify Androids.
   *
   * Independent of {@link apns} in both directions: a relay may serve only
   * iPhones, only Androids, or both, and neither key is required for the
   * tunnel to work. See {@link readFcm}.
   */
  readonly fcm: FcmConfig | null
  /**
   * Which kind of relay this is: `0` carries free traffic, `1` carries paid
   * traffic. The value is a label used by the account backend and the traffic
   * report; it never rejects a connection. Existing deployments load as `0`.
   */
  readonly role: 0 | 1
  /**
   * The account service, or `null` when this relay keeps no user state.
   *
   * Exactly one relay in a deployment (the paid/high-bandwidth one) enables
   * this. A free relay leaves it off and reports its traffic to the account
   * relay over `/internal/v1/traffic`.
   */
  readonly accounts: AccountsConfig | null
  /**
   * Anonymous session-data sharing, or `null` when this relay takes no part.
   *
   * The account relay (role 1) accepts batches at `/dataset/v1/ingest` and
   * flushes them to the free relay at 04:00. The free relay (role 0) accepts
   * that daily archive at `/dataset/v1/receive` and keeps it for training. A
   * relay with no block does neither, which is the right default: the feature
   * is an operator decision, not something a version upgrade turns on.
   */
  readonly dataset?: DatasetConfig | null
  /**
   * Data-plane abuse limits. Optional on the type so a hand-written config or
   * an older test fixture keeps compiling; `loadConfig` always fills it, and
   * {@link resolveAbuse} fills the defaults when a caller left it out.
   */
  readonly abuse?: AbuseLimits
  /**
   * Transactional mail, or `null` when this relay sends none.
   *
   * The free relay runs the SMTP/API sender (`role: "service"`); the account
   * relay runs a client that posts to it (`role: "client"`). A relay that does
   * neither leaves it out. Optional on the type so the many hand-built configs
   * in tests and embedders keep compiling.
   */
  readonly mail?: MailConfig | null
  /**
   * The private relay-to-relay listener, or `null` when this relay has none.
   *
   * Optional so the many hand-built configs in tests keep compiling; an absent
   * block means "serve every internal endpoint on the public listener", which
   * is the behaviour before this existed.
   */
  readonly internal?: InternalConfig | null
  /** The survey store, or `null` when this relay takes no part in surveys. */
  readonly surveys?: SurveysConfig | null
  /**
   * Self-hosting support: the desktop directory, the setup page and updates.
   *
   * Absent on the official deployment, which has accounts instead. A relay that
   * runs on a user's own server has no account service to tell a phone which
   * computers are online -- so the relay itself keeps a directory of the rooms
   * that are currently connected, guarded by one server PIN.
   */
  readonly selfHost?: SelfHostConfig | null
}

/**
 * What a self-hosted relay needs beyond the tunnel itself.
 *
 * One PIN and one update token, both stored as scrypt hashes: the installer
 * prints each once, and the server never keeps the plaintext. The setup page and
 * the update endpoint are the only things they guard, so a compromised PIN
 * reveals the computer list, not the computers themselves -- pairing still needs
 * the code each computer shows.
 */
export interface SelfHostConfig {
  /**
   * Hash of the server PIN, or `''` to leave the computer list open.
   *
   * Empty is a deliberate choice rather than a missing value: a relay on a
   * private network may be happy to show its room list, and the pairing code is
   * what actually authorises a phone.
   */
  readonly pinHash: string
  /**
   * Hash of the token that may trigger an update from the setup page, or `''`
   * when the page must not be able to start one.
   *
   * The update itself runs as root, so this is the one credential on the relay
   * that is worth guessing at: an empty value turns the endpoint off rather than
   * leaving it open.
   */
  readonly updateTokenHash: string
  /** The public origin the page prints and the update check reports. */
  readonly publicURL: string
  /** Whether the daily timer may install a release without being asked. */
  readonly autoUpdate: boolean
  /**
   * The updater script installed beside the app, or `''` when there is none.
   *
   * The setup page can only start an update when this is a path the service is
   * allowed to execute; the installer writes it.
   */
  readonly updateScript: string
  /** The GitHub repository releases are published to, `owner/name`. */
  readonly githubRepo: string
  /** Where `update-state.json` lives; the app's data directory. */
  readonly dataDir: string
}

/** What this relay does with mail. */
export type MailRole = 'service' | 'client' | 'off'

/** How the mail service reaches the outside world. */
export type MailTransportKind = 'smtp' | 'tencent-ses'

/** One transactional mail configuration. */
export interface MailConfig {
  readonly role: MailRole
  readonly transport: MailTransportKind
  /** Where clients post, and who may call the service. */
  readonly service: {
    readonly url: string
    readonly token: string
    readonly allowFrom: readonly string[]
  }
  readonly smtp: {
    readonly host: string
    readonly port: number
    readonly secure: boolean
    readonly user: string
    readonly password: string
  }
  readonly tencent: {
    readonly secretId: string
    readonly secretKey: string
    readonly region: string
    readonly templateIds: {
      readonly verification: number
      readonly warning: number
      readonly banned: number
    }
  }
  readonly from: { readonly address: string; readonly name: string }
  /** The appeal address printed in a ban mail and shown by the phone. */
  readonly contact: string
  readonly limits: { readonly perRecipientPerHour: number; readonly globalPerHour: number }
}

/** Gravatar lookup policy. */
export interface GravatarConfig {
  /** Whether to try Gravatar at all before falling back to a generated avatar. */
  readonly enabled: boolean
  /**
   * Base URLs to try in order. A deployment in China needs a mirror in front:
   * the official host is unreachable there and every registration would pay
   * the timeout before falling back.
   */
  readonly baseURLs: readonly string[]
}

/** StoreKit / App Store subscription verification policy. */
export interface AppStoreConfig {
  /** Bundle id Apple signs into every transaction. */
  readonly bundleId: string
  /** The auto-renewable subscription product id. */
  readonly productId: string
  /** Whether sandbox transactions are accepted (they are on a test server). */
  readonly allowSandbox: boolean
  /** Whether App Store Server Notifications V2 are accepted. */
  readonly notificationsEnabled: boolean
}

/**
 * What the paid gate does with a request that is not from a paying account.
 *
 * `observe` exists for a rollout: it counts and logs the refusals it *would*
 * have made and lets the request through, so an operator can watch a new build
 * of the app reach every phone before the gate starts rejecting anything.
 */
export type PaidGateMode = 'off' | 'observe' | 'enforce'

/** How the paid relay decides who may use its bandwidth. */
export interface PaidGateConfig {
  /** Whether the gate runs, counts only, or refuses. */
  readonly mode: PaidGateMode
  /**
   * Whether a phone with no account at all is allowed through.
   *
   * Off by default: the point of the gate is that the paid relay carries paying
   * accounts. It exists because a client that cannot sign in yet (Android
   * today) would otherwise be locked out of a relay its computer is attached
   * to.
   */
  readonly allowUnaccounted: boolean
  /**
   * Whether a signed-in *free* account may use this relay, at the free plan's
   * allowance.
   *
   * Off by default: the paid relay exists to carry paying traffic. It is on
   * from 0.9.9, when every phone -- free plan included -- is routed here, and
   * the anti-abuse machinery is what keeps the paid lane protected instead of
   * the paywall: the gate still refuses revoked, disabled and anonymous
   * callers, the byte budget is still chosen per plan at admission (see
   * `abuse.bytesPerDayFree`), and the traffic ledger's warnings and bans still
   * apply to both plans. A free account is not a paid one: it does not become
   * a paying caller by being let in.
   */
  readonly allowFreeAccounts?: boolean
  /** How long a verified entitlement may be reused, in ms. */
  readonly cacheTtlMs: number
  /**
   * Refuse to start a paid relay whose gate is not actually protecting it.
   *
   * The rollout modes are deliberate and useful, which is exactly why they are
   * also the way a paywall ships turned off: `observe` counts instead of
   * refusing, and `allowUnaccounted` waves through callers with no account. A
   * relay that calls itself the paid one and runs either way is billing its
   * owners for bandwidth it gives away. When this is on, that combination is a
   * start-up failure instead of a log line an operator has to notice.
   */
  readonly strict?: boolean
}

/**
 * The data-plane abuse limits, and the traffic anomaly threshold.
 *
 * These are the knobs that turn the relay from "records every byte of a theft"
 * into "refuses the theft as it happens". They are optional on
 * {@link RelayConfig} so a hand-written config or an older test fixture keeps
 * working; {@link resolveAbuse} fills the safe defaults when the block is
 * absent. The defaults enforce rather than observe -- a limit that defaults to
 * off is a limit nobody turns on.
 */
export interface AbuseLimits {
  /** Sustained data-plane requests per minute per identity. `0` disables. */
  readonly requestsPerMinute: number
  /** Burst allowance for the request bucket; `0` picks a derived default. */
  readonly burst: number
  /** Carried bytes per identity per UTC day, for a paid account. `0` disables. */
  readonly bytesPerDay: number
  /**
   * The same ceiling for a free account, when the relay carries both plans.
   *
   * The account relay's `bytesPerDay` is the paid plan's 5 GiB; a free account
   * that is let in (see `paidGate.allowFreeAccounts`) must not spend it. `0`
   * falls back to `bytesPerDay`, which is what a relay that only carries paid
   * traffic wants -- one number, no second plan.
   */
  readonly bytesPerDayFree: number
  /**
   * Sustained data-plane requests per minute per source address. `0` disables.
   *
   * The identity limits above are per *identity*, and on a free relay the
   * identity is whatever the phone claims -- a `guest:` id is a header, free to
   * invent and rotate. This limit is the answer: keyed by the address group
   * (IPv6 aggregated to its /64), it does not move when the header does.
   */
  readonly requestsPerMinutePerIp: number
  /** Carried bytes per source address per UTC day. `0` disables. */
  readonly bytesPerDayPerIp: number
  /** Global UDP probe replies per second. Bounds a spoofed-source reflector. */
  readonly probeRepliesPerSecond: number
  /** UDP probe replies per source address per second. */
  readonly probeRepliesPerSecondPerSource: number
  /** Per-identity bytes in one day that raises a traffic anomaly. `0` disables. */
  readonly trafficAlertBytesPerDay: number
  /** The same threshold for a paid account; free accounts use the field above. */
  readonly trafficAlertBytesPerDayPaid: number
  /**
   * The spike floor for a paid account, when a 100MiB day is not anomalous.
   *
   * Free identities keep the 100MiB floor; a paid one gets this larger floor so
   * a single long sync does not earn a warning while its 5GiB ceiling still
   * guards the lane. Optional for configs written before the field existed.
   */
  readonly trafficSpikeMinBytesPaid?: number
  /** Day-over-day growth multiple that raises a spike anomaly. */
  readonly trafficAlertGrowthFactor: number
}

/** The `abuse` block as it appears in the config file; every field optional. */
export interface AbuseFileConfig {
  readonly requestsPerMinute?: number
  readonly burst?: number
  readonly bytesPerDay?: number
  readonly bytesPerDayFree?: number
  readonly requestsPerMinutePerIp?: number
  readonly bytesPerDayPerIp?: number
  readonly probeRepliesPerSecond?: number
  readonly probeRepliesPerSecondPerSource?: number
  readonly trafficAlertBytesPerDay?: number
  readonly trafficAlertBytesPerDayPaid?: number
  readonly trafficSpikeMinBytesPaid?: number
  readonly trafficAlertGrowthFactor?: number
}

/**
 * The enforced defaults for {@link AbuseLimits}.
 *
 * One identity may move 500 MiB a day and make 300 requests a minute -- the
 * free plan's allowance, which is far below what saturates an uplink. A paid
 * relay raises `bytesPerDay` to 5 GiB in its own config; its warning threshold
 * for paid accounts is `trafficAlertBytesPerDayPaid`, while free accounts it
 * aggregates from the free relay stay on the 500 MiB default.
 *
 * The per-address limits sit well above the per-identity ones on purpose. One
 * address legitimately carries several identities -- a household of phones
 * behind one NAT, a CGNAT pool -- so an address budget that equals one
 * identity's budget would throttle the innocent. What they exist to stop is
 * *rotation*: a script that mints a fresh `guest:` id per request and would
 * otherwise be unbounded. Four identities' worth is enough for a household and
 * still a hard ceiling a rotating abuser cannot walk past.
 */
export const DEFAULT_ABUSE: AbuseLimits = {
  requestsPerMinute: 300,
  burst: 0,
  bytesPerDay: 500 * 1024 * 1024,
  // A relay that has not been told about a second plan has only one ceiling:
  // `bytesPerDay`. This is the fallback that says so.
  bytesPerDayFree: 0,
  requestsPerMinutePerIp: 1200,
  bytesPerDayPerIp: 4 * 500 * 1024 * 1024,
  probeRepliesPerSecond: 200,
  probeRepliesPerSecondPerSource: 5,
  trafficAlertBytesPerDay: 500 * 1024 * 1024,
  trafficAlertBytesPerDayPaid: 5 * 1024 * 1024 * 1024,
  trafficSpikeMinBytesPaid: 1024 * 1024 * 1024,
  trafficAlertGrowthFactor: 8,
}

/**
 * The relay-to-relay channel.
 *
 * 主力0 and 主力1 sit in one private network (10.0.0.0/22). Everything they say
 * to each other -- traffic reports, mail, survey answers, the archive -- used to
 * cross the public internet through nginx; this is the listener that carries it
 * over the private link instead, on a port the public vhost does not expose.
 *
 * Off unless `port` and `host` are both set, which keeps tests and single-host
 * deployments working unchanged: with no internal block the same endpoints are
 * still served on the public listener, exactly as before this existed.
 */
export interface InternalConfig {
  /** Shared secret every internal caller presents as a bearer token. */
  readonly secret: string
  /** The private address to bind, e.g. `10.0.0.6`. */
  readonly host: string
  /** The private port, e.g. `8790`. */
  readonly port: number
}

/**
 * Where the questionnaires live.
 *
 * The origin relay (主力0) owns the definitions and the answers -- it is the
 * store the operator reads, and it keeps no accounts. The account relay (主力1)
 * knows who may fill one in and who has already been paid for it, and reaches
 * 主力0 over {@link InternalConfig}.
 */
export interface SurveysConfig {
  /** Role 0: serve the internal survey endpoints from `dataDir`. */
  readonly enabled: boolean
  /** Where `definitions.json` and `responses.jsonl` live. */
  readonly dataDir: string
  /** Role 1: the origin relay's internal base URL, e.g. `http://10.0.0.12:8790`. */
  readonly upstreamURL: string
}

/** How this relay takes part in anonymous session-data sharing. */
export interface DatasetConfig {
  /** Whether the role's endpoint is served. */
  readonly enabled: boolean
  /** Where cached batches (role 1) or received archives (role 0) live. */
  readonly dataDir: string
  /** Role 1: where the 04:00 flush posts its archive. */
  readonly receiveURL: string
  /** Shared HMAC secret: role 1 signs, role 0 verifies. */
  readonly secret: string
  /** Largest batch a desktop may POST, in bytes. */
  readonly maxBatchBytes: number
  /** Largest daily archive role 0 will accept, in bytes. */
  readonly maxArchiveBytes: number
}

/**
 * The `dataset` block as it appears in the config file; every field optional so
 * an operator can set only what differs from the defaults.
 */
interface DatasetFileConfig {
  readonly enabled?: boolean
  readonly dataDir?: string
  readonly receiveURL?: string
  readonly secret?: string
  readonly maxBatchBytes?: number
  readonly maxArchiveBytes?: number
}

/**
 * Resolve the dataset block.
 *
 * Secrets come from the environment first, for the same reason mail does: the
 * config file is a deployment artefact that gets copied between machines, and a
 * shared HMAC secret in it is one more copy to leak. An absent block is `null`
 * -- not "enabled with defaults" -- so upgrading a relay never starts accepting
 * user content by itself.
 */
function readDataset(
  env: NodeJS.ProcessEnv,
  file: DatasetFileConfig | null,
): DatasetConfig | null {
  if (file === null) return null
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const enabled = flag(pick(env['MIZAR_DATASET_ENABLED'], file.enabled, true))
  return {
    enabled,
    dataDir: pick(env['MIZAR_DATASET_DIR'], file.dataDir, './data'),
    receiveURL: pick(env['MIZAR_DATASET_RECEIVE_URL'], file.receiveURL, ''),
    secret: pick(env['MIZAR_DATASET_SECRET'], file.secret, ''),
    maxBatchBytes: Number(
      pick(env['MIZAR_DATASET_MAX_BATCH'], file.maxBatchBytes, 1 * 1024 * 1024),
    ),
    maxArchiveBytes: Number(
      pick(env['MIZAR_DATASET_MAX_ARCHIVE'], file.maxArchiveBytes, 512 * 1024 * 1024),
    ),
  }
}

/** What the account service needs to run. */
export interface AccountsConfig {
  /** Whether this relay serves accounts/admin/traffic aggregation. */
  readonly enabled: boolean
  /** Where `accounts.json`/`invites.json`/`traffic.json` live. */
  readonly dataDir: string
  /** scrypt hash of the admin password, generated by the installer. */
  readonly adminPasswordHash: string
  /** Shared secret for relay-to-relay traffic reports. */
  readonly internalSecret: string
  /** Where to POST traffic batches (a free relay points at the account relay). */
  readonly reportTo: string
  /** This relay's id in the traffic report. */
  readonly reportId: string
  /** How the paid relay treats a phone that is not paying for it. */
  readonly paidGate: PaidGateConfig
  /**
   * An account service this relay defers to instead of keeping its own store.
   *
   * The second relay in a deployment (`requireSession` on, `enabled` off) holds
   * no accounts: it asks the origin relay's `/account/v1/me` whether a session
   * is real. Two processes must never open the same `accounts.json`, so sharing
   * an account database is done over HTTP, not over a file.
   */
  readonly upstreamURL: string | null
  /**
   * Whether every remote caller must be signed in.
   *
   * A relay with this on carries no anonymous traffic at all: the tunnel and the
   * room both require a session, which is what "the free relay needs an account
   * too" means on the wire. Off by default so an existing free relay keeps
   * working until it is deliberately flipped.
   */
  readonly requireSession: boolean
  /** Gravatar lookup policy. */
  readonly gravatar: GravatarConfig
  /** Apple identity-token audiences (the bundle id). */
  readonly appleAudiences: readonly string[]
  /** Apple JWKS endpoint. */
  readonly appleKeysURL: string
  /** App Store subscription policy. */
  readonly appstore: AppStoreConfig
  /** Public origin used in admin/docs, without a trailing slash. */
  readonly publicBaseURL: string
  /** GitHub sign-in, or `null` when it is off. */
  readonly github: GitHubConfig | null
  /** Sign in with Apple for the website, or `null` when it is off. */
  readonly appleWeb: AppleWebConfig | null
}

/** The file-shaped `github` object, where every field is optional. */
export interface GitHubFileConfig {
  readonly enabled?: boolean
  readonly clientId?: string
  readonly clientSecret?: string
  readonly callbackURL?: string
}

/** The GitHub sign-in policy, resolved. */
export interface AppleWebConfig {
  /** The Services ID Apple issues for web sign-in; also an accepted audience. */
  readonly servicesId: string
}

export interface GitHubConfig {
  readonly enabled: boolean
  readonly clientId: string
  readonly clientSecret: string
  readonly callbackURL: string
}

/** The file-shaped `accounts` object, where every field is optional. */
export interface AccountsFileConfig {
  readonly enabled?: boolean
  readonly dataDir?: string
  readonly adminPasswordHash?: string
  readonly internalSecret?: string
  readonly reportTo?: string
  readonly reportId?: string
  readonly gravatar?: {
    readonly enabled?: boolean
    readonly baseURLs?: readonly string[]
  }
  readonly appleAudiences?: readonly string[]
  readonly appleWeb?: { readonly servicesId?: string }
  readonly appleKeysURL?: string
  readonly requireSession?: boolean
  readonly upstreamURL?: string
  readonly paidGate?: {
    /** `true`/`false` are accepted as shorthand for `enforce`/`off`. */
    readonly mode?: PaidGateMode | boolean
    readonly allowUnaccounted?: boolean
    readonly allowFreeAccounts?: boolean
    readonly cacheTtlMs?: number
    /**
     * Refuse to start when the gate is not actually protecting a paid relay.
     * See {@link gateStartupChecks}.
     */
    readonly strict?: boolean
  }
  readonly appstore?: {
    readonly bundleId?: string
    readonly productId?: string
    readonly allowSandbox?: boolean
    readonly notificationsEnabled?: boolean
  }
  readonly publicBaseURL?: string
  readonly github?: GitHubFileConfig
}

/**
 * The `fcm` object as it appears in the config file.
 *
 * A superset of {@link FcmConfig}: the file may carry the whole service-account
 * JSON, either inline or as a path to the downloaded file, which is the shape
 * a Firebase console actually hands out. The individual fields are for a
 * deployment that would rather keep them apart -- a container's secret store
 * usually mounts them that way.
 */
export interface FcmFileConfig {
  /** The service-account JSON, whole, inline. `\n` is unescaped for you. */
  readonly serviceAccount?: string
  /** Or a path to the downloaded service-account JSON. */
  readonly serviceAccountFile?: string
  /** The Firebase project id, when not read from the service account. */
  readonly projectId?: string
  /** The service account's address, when not read from the service account. */
  readonly clientEmail?: string
  /** The service account's private key PEM, when not read from the service account. */
  readonly privateKey?: string
  /** The Android notification channel the app created. */
  readonly channelId?: string
  /** Override Google's origins. Tests only. */
  readonly authority?: string
}

/** Where the config file lives unless overridden. */
export const DEFAULT_CONFIG_PATH = 'relay.config.json'

/**
 * Read configuration from a file plus the environment.
 *
 * Environment wins, so a container can override a mounted file without rewriting
 * it. An empty value is treated as absent rather than as an empty string, which
 * is what an unset Docker variable looks like.
 *
 * The only failure that stops this is a config file that exists and cannot be
 * parsed; an absent file is normal, because every value has an environment
 * override and a default. An empty token list is not an error either -- it is
 * the self-registration mode the relay ships in.
 *
 * @param path - the config file path.
 * @param env - the environment to read overrides from.
 * @returns the resolved configuration.
 * @throws when a config file is present but unreadable, so a typo in it is not
 *   silently served by the defaults.
 */
export function loadConfig(
  path: string = DEFAULT_CONFIG_PATH,
  env: NodeJS.ProcessEnv = process.env,
): RelayConfig {
  let file: Partial<RelayConfig> = {}
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as Partial<RelayConfig>
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
    // No file is fine: everything may come from the environment.
  }

  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)

  const rawTokens = pick(env['MIZAR_RELAY_TOKENS'], file.tokens?.join(','), '')
  const tokens = rawTokens
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token !== '')

  // Resolved before the object below because the paid gate's default depends on
  // it: only the paid relay gates, and only when it also owns the account store.
  const role = readRole(pick(env['MIZAR_RELAY_ROLE'], file.role, 0))

  // A closed relay names its accounts in one comma-separated value. Empty means
  // the instance is open, which is what every production relay is.
  const devEmails = pick(
    env['MIZAR_DEV_ALLOWED_EMAILS'],
    ((file as { devAccess?: { allowedEmails?: string[] } }).devAccess?.allowedEmails ?? []).join(','),
    '',
  )
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== '')
  const devAccess = devEmails.length === 0 ? null : { allowedEmails: devEmails }

  return {
    port: Number(pick(env['MIZAR_RELAY_PORT'], file.port, 8787)),
    host: pick(env['MIZAR_RELAY_HOST'], file.host, '127.0.0.1'),
    tokens,
    trustProxy: flag(pick(env['MIZAR_RELAY_TRUST_PROXY'], file.trustProxy, true)),
    maxTunnelsPerIp: Number(pick(env['MIZAR_RELAY_MAX_TUNNELS_PER_IP'], file.maxTunnelsPerIp, 4)),
    maxRooms: Number(pick(env['MIZAR_RELAY_MAX_ROOMS'], file.maxRooms, 10_000)),
    maxBodyBytes: Number(pick(env['MIZAR_RELAY_MAX_BODY'], file.maxBodyBytes, 4 * 1024 * 1024)),
    maxMessageBytes: Number(
      pick(env['MIZAR_RELAY_MAX_MESSAGE'], file.maxMessageBytes, 900 * 1024),
    ),
    maxClientsPerRoom: Number(pick(env['MIZAR_RELAY_MAX_CLIENTS'], file.maxClientsPerRoom, 8)),
    requestTimeoutMs: Number(pick(env['MIZAR_RELAY_REQUEST_TIMEOUT'], file.requestTimeoutMs, 30_000)),
    tunnelIdleMs: Number(pick(env['MIZAR_RELAY_TUNNEL_IDLE'], file.tunnelIdleMs, 90_000)),
    probePort: Number(pick(env['MIZAR_RELAY_PROBE_PORT'], file.probePort, 8788)),
    stunPort: Number(pick(env['MIZAR_RELAY_STUN_PORT'], file.stunPort, 3478)),
    apns: readApns(env, file.apns ?? null),
    fcm: readFcm(env, (file.fcm ?? null) as FcmFileConfig | null),
    role,
    devAccess,
    accounts: readAccounts(env, (file.accounts ?? null) as AccountsFileConfig | null, role),
    dataset: readDataset(env, (file.dataset ?? null) as DatasetFileConfig | null),
    abuse: readAbuse(env, (file.abuse ?? null) as AbuseFileConfig | null),
    mail: readMail(env, (file.mail ?? null) as MailFileConfig | null),
    internal: readInternal(env, (file.internal ?? null) as InternalFileConfig | null),
    surveys: readSurveys(env, (file.surveys ?? null) as SurveysFileConfig | null),
    selfHost: readSelfHost(env, (file.selfHost ?? null) as SelfHostFileConfig | null),
  }
}

/** The `selfHost` block as it appears in the config file; every field optional. */
interface SelfHostFileConfig {
  readonly pinHash?: string
  readonly updateTokenHash?: string
  readonly publicURL?: string
  readonly autoUpdate?: boolean
  readonly updateScript?: string
  readonly githubRepo?: string
  readonly dataDir?: string
}

/** The repository the official bundle publishes its releases to. */
export const DEFAULT_GITHUB_REPO = 'ShirazuNagisa/DSH-Mizar-Relay'

/**
 * Resolve the self-hosting block.
 *
 * A block in the file turns it on; so does `MIZAR_SELF_HOST=1`, which a
 * container can set without a writable config. No block and no flag means the
 * relay behaves exactly as it did before this existed, which is what the official
 * deployment needs: its accounts already answer "which computers are online",
 * and its operators do not want a public room list as a side effect.
 */
function readSelfHost(
  env: NodeJS.ProcessEnv,
  file: SelfHostFileConfig | null,
): SelfHostConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const enabled = flag(pick(env['MIZAR_SELF_HOST'], file === null ? undefined : true, false))
  if (!enabled) return null
  return {
    pinHash: pick(env['MIZAR_SELF_HOST_PIN_HASH'], file?.pinHash, ''),
    updateTokenHash: pick(env['MIZAR_SELF_HOST_UPDATE_TOKEN_HASH'], file?.updateTokenHash, ''),
    publicURL: pick(env['MIZAR_SELF_HOST_PUBLIC_URL'], file?.publicURL, '').replace(/\/+$/, ''),
    autoUpdate: flag(pick(env['MIZAR_SELF_HOST_AUTO_UPDATE'], file?.autoUpdate, false)),
    updateScript: pick(env['MIZAR_SELF_HOST_UPDATE_SCRIPT'], file?.updateScript, ''),
    githubRepo: pick(env['MIZAR_SELF_HOST_GITHUB_REPO'], file?.githubRepo, DEFAULT_GITHUB_REPO),
    dataDir: pick(env['MIZAR_SELF_HOST_DATA_DIR'], file?.dataDir, './data'),
  }
}

/** The `internal` block as it appears in the config file. */
interface InternalFileConfig {
  readonly secret?: string
  readonly host?: string
  readonly port?: number
}

/**
 * Resolve the private listener.
 *
 * Both halves are required: a port without an address would bind every
 * interface, which is the one thing this must not do, and an address without a
 * secret would hand the internal endpoints to whoever finds the port.
 */
function readInternal(env: NodeJS.ProcessEnv, file: InternalFileConfig | null): InternalConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const rawPort = Number(pick(env['MIZAR_INTERNAL_PORT'], file?.port, 0))
  const port = Number.isFinite(rawPort) ? Math.floor(rawPort) : 0
  if (port < 0) return null
  const host = pick(env['MIZAR_INTERNAL_HOST'], file?.host, '')
  // No block at all is port 0 and no host. A test asks for port 0 *with* a
  // host, which binds an ephemeral loopback port -- reachable by the test and
  // by nothing else.
  if (host === '' && port === 0) return null
  if (host === '') {
    throw new Error('internal.port is set but internal.host is empty; bind one private address, not every interface')
  }
  const secret = pick(env['MIZAR_INTERNAL_SECRET'], file?.secret, '')
  if (secret === '') {
    throw new Error('internal.port is set but internal.secret is empty; the private listener would be open')
  }
  return { secret, host, port }
}

/** The `surveys` block as it appears in the config file. */
interface SurveysFileConfig {
  readonly enabled?: boolean
  readonly dataDir?: string
  readonly upstreamURL?: string
}

/** Resolve the survey block; `null` when this relay takes no part. */
function readSurveys(env: NodeJS.ProcessEnv, file: SurveysFileConfig | null): SurveysConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const enabled = flag(pick(env['MIZAR_SURVEYS_ENABLED'], file?.enabled, false))
  const dataDir = pick(env['MIZAR_SURVEYS_DIR'], file?.dataDir, './data/surveys')
  const upstreamURL = pick(env['MIZAR_SURVEYS_UPSTREAM'], file?.upstreamURL, '').replace(/\/+$/, '')
  if (!enabled && upstreamURL === '') return null
  return { enabled, dataDir, upstreamURL }
}

/** The `mail` block as it appears in the config file; every field optional. */
interface MailFileConfig {
  readonly role?: MailRole
  readonly transport?: MailTransportKind
  readonly service?: {
    readonly url?: string
    readonly token?: string
    readonly allowFrom?: readonly string[]
  }
  readonly smtp?: {
    readonly host?: string
    readonly port?: number
    readonly secure?: boolean
    readonly user?: string
  }
  readonly tencent?: {
    readonly secretId?: string
    readonly region?: string
    readonly templateIds?: {
      readonly verification?: number
      readonly warning?: number
      readonly banned?: number
    }
  }
  readonly from?: { readonly address?: string; readonly name?: string }
  readonly contact?: string
  readonly limits?: { readonly perRecipientPerHour?: number; readonly globalPerHour?: number }
}

/**
 * Resolve the mail block.
 *
 * Secrets are read from the environment first so a config file can be committed
 * without a password in it. An absent block is `null`: no mail, no editor.
 */
function readMail(env: NodeJS.ProcessEnv, file: MailFileConfig | null): MailConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const role = pick(env['MIZAR_MAIL_ROLE'], file?.role, 'off')
  if (role === 'off') return null
  const transport = pick(env['MIZAR_MAIL_TRANSPORT'], file?.transport, 'tencent-ses')
  const allowFrom = (env['MIZAR_MAIL_ALLOW_FROM'] ?? file?.service?.allowFrom?.join(',') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  const config: MailConfig = {
    role,
    transport,
    service: {
      url: (env['MIZAR_MAIL_SERVICE_URL'] ?? file?.service?.url ?? '').replace(/\/+$/, ''),
      token: env['MIZAR_MAIL_SERVICE_TOKEN'] ?? file?.service?.token ?? '',
      allowFrom,
    },
    smtp: {
      host: env['MIZAR_SMTP_HOST'] ?? file?.smtp?.host ?? '',
      port: Number(pick(env['MIZAR_SMTP_PORT'], file?.smtp?.port, 465)),
      secure: flag(pick(env['MIZAR_SMTP_SECURE'], file?.smtp?.secure, true)),
      user: env['MIZAR_SMTP_USER'] ?? file?.smtp?.user ?? '',
      password: env['MIZAR_SMTP_PASSWORD'] ?? '',
    },
    tencent: {
      secretId: env['MIZAR_TENCENT_SECRET_ID'] ?? file?.tencent?.secretId ?? '',
      secretKey: env['MIZAR_TENCENT_SECRET_KEY'] ?? '',
      region: env['MIZAR_TENCENT_REGION'] ?? file?.tencent?.region ?? 'ap-hongkong',
      templateIds: {
        verification: Number(
          pick(
            env['MIZAR_TENCENT_TEMPLATE_VERIFICATION'],
            file?.tencent?.templateIds?.verification,
            0,
          ),
        ),
        warning: Number(
          pick(env['MIZAR_TENCENT_TEMPLATE_WARNING'], file?.tencent?.templateIds?.warning, 0),
        ),
        banned: Number(
          pick(env['MIZAR_TENCENT_TEMPLATE_BANNED'], file?.tencent?.templateIds?.banned, 0),
        ),
      },
    },
    from: {
      address: env['MIZAR_MAIL_FROM_ADDRESS'] ?? file?.from?.address ?? 'noreply@shirazu-nagisa.com',
      name: env['MIZAR_MAIL_FROM_NAME'] ?? file?.from?.name ?? 'DSH-Mizar',
    },
    contact: env['MIZAR_MAIL_CONTACT'] ?? file?.contact ?? 'shirazunagisa@icloud.com',
    limits: {
      perRecipientPerHour: Number(
        pick(env['MIZAR_MAIL_PER_RECIPIENT_HOUR'], file?.limits?.perRecipientPerHour, 5),
      ),
      globalPerHour: Number(
        pick(env['MIZAR_MAIL_GLOBAL_HOUR'], file?.limits?.globalPerHour, 200),
      ),
    },
  }
  if (role === 'client') {
    if (config.service.url === '' || config.service.token === '') {
      throw new Error('mail.role is "client" but mail.service.url/token are missing')
    }
  }
  if (role === 'service') {
    if (config.transport === 'tencent-ses') {
      const missing = [
        config.tencent.secretId === '' ? 'secretId' : '',
        config.tencent.secretKey === '' ? 'secretKey' : '',
        config.tencent.templateIds.verification === 0 ? 'templateIds.verification' : '',
        config.tencent.templateIds.warning === 0 ? 'templateIds.warning' : '',
        config.tencent.templateIds.banned === 0 ? 'templateIds.banned' : '',
      ].filter((value) => value !== '')
      if (missing.length > 0) {
        throw new Error(`mail service (tencent-ses) is missing: ${missing.join(', ')}`)
      }
    } else if (config.smtp.host === '' || config.smtp.user === '' || config.smtp.password === '') {
      throw new Error('mail service (smtp) needs host, user and MIZAR_SMTP_PASSWORD')
    }
  }
  return config
}

/**
 * Resolve the data-plane abuse limits.
 *
 * An absent block is the normal state for every deployment that predates the
 * limits, so it resolves to {@link DEFAULT_ABUSE} rather than to "no limits":
 * a limit that defaults to off is a limit nobody turns on. `0` is the explicit
 * way to disable one of them, which an operator has to type.
 */
function readAbuse(env: NodeJS.ProcessEnv, file: AbuseFileConfig | null): AbuseLimits {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const num = (fromEnv: string | undefined, fromFile: number | undefined, fallback: number): number => {
    const value = Number(pick(fromEnv, fromFile, fallback))
    return Number.isFinite(value) && value >= 0 ? value : fallback
  }
  return {
    requestsPerMinute: num(
      env['MIZAR_ABUSE_REQUESTS_PER_MINUTE'],
      file?.requestsPerMinute,
      DEFAULT_ABUSE.requestsPerMinute,
    ),
    burst: num(env['MIZAR_ABUSE_BURST'], file?.burst, DEFAULT_ABUSE.burst),
    bytesPerDay: num(env['MIZAR_ABUSE_BYTES_PER_DAY'], file?.bytesPerDay, DEFAULT_ABUSE.bytesPerDay),
    bytesPerDayFree: num(
      env['MIZAR_ABUSE_BYTES_PER_DAY_FREE'],
      file?.bytesPerDayFree,
      DEFAULT_ABUSE.bytesPerDayFree,
    ),
    requestsPerMinutePerIp: num(
      env['MIZAR_ABUSE_REQUESTS_PER_MINUTE_PER_IP'],
      file?.requestsPerMinutePerIp,
      DEFAULT_ABUSE.requestsPerMinutePerIp,
    ),
    bytesPerDayPerIp: num(
      env['MIZAR_ABUSE_BYTES_PER_DAY_PER_IP'],
      file?.bytesPerDayPerIp,
      DEFAULT_ABUSE.bytesPerDayPerIp,
    ),
    probeRepliesPerSecond: num(
      env['MIZAR_ABUSE_PROBE_REPLIES_PER_SECOND'],
      file?.probeRepliesPerSecond,
      DEFAULT_ABUSE.probeRepliesPerSecond,
    ),
    probeRepliesPerSecondPerSource: num(
      env['MIZAR_ABUSE_PROBE_REPLIES_PER_SOURCE'],
      file?.probeRepliesPerSecondPerSource,
      DEFAULT_ABUSE.probeRepliesPerSecondPerSource,
    ),
    trafficAlertBytesPerDay: num(
      env['MIZAR_ABUSE_TRAFFIC_ALERT_BYTES'],
      file?.trafficAlertBytesPerDay,
      DEFAULT_ABUSE.trafficAlertBytesPerDay,
    ),
    trafficAlertBytesPerDayPaid: num(
      env['MIZAR_ABUSE_TRAFFIC_ALERT_BYTES_PAID'],
      file?.trafficAlertBytesPerDayPaid,
      DEFAULT_ABUSE.trafficAlertBytesPerDayPaid,
    ),
    trafficSpikeMinBytesPaid: num(
      env['MIZAR_ABUSE_TRAFFIC_SPIKE_MIN_BYTES_PAID'],
      file?.trafficSpikeMinBytesPaid,
      DEFAULT_ABUSE.trafficSpikeMinBytesPaid ?? 1024 * 1024 * 1024,
    ),
    trafficAlertGrowthFactor: num(
      env['MIZAR_ABUSE_TRAFFIC_ALERT_GROWTH'],
      file?.trafficAlertGrowthFactor,
      DEFAULT_ABUSE.trafficAlertGrowthFactor,
    ),
  }
}

/**
 * Fill the abuse limits for a config that was built by hand.
 *
 * `loadConfig` always produces them, but tests and embedders construct
 * `RelayConfig` literals. Rather than making the field required -- which would
 * break every one of those literals for a block most of them do not care about
 * -- the relay asks for its limits through this and gets the enforced defaults.
 */
export function resolveAbuse(config: RelayConfig): AbuseLimits {
  return config.abuse ?? DEFAULT_ABUSE
}

/**
 * Whether a paid relay's gate is actually protecting it.
 *
 * The two ways a paywall ships open are `observe` (counts and lets through) and
 * `allowUnaccounted` (waves callers with no account through). Both are
 * deliberate rollout tools and both silently give away the bandwidth the relay
 * is supposed to sell, so this is the check that turns either one from a log
 * line into a start-up refusal when the operator asks for it with
 * `paidGate.strict`.
 *
 * @param config - the resolved configuration.
 * @returns the problems found, empty when the gate is enforcing. Each string is
 *   specific enough to act on without reading the code.
 */
export function gateStartupChecks(config: RelayConfig): string[] {
  const accounts = config.accounts
  if (accounts === null) return []
  if (!accounts.enabled) {
    // requireSession without any account service cannot verify anybody, so it
    // would either refuse every caller or check nothing. Both are wrong. An
    // upstream service (a second relay deferring to the first) is a real answer,
    // and then a local store is exactly what this relay must not have.
    if (!accounts.requireSession) return []
    return accounts.upstreamURL === null
      ? ['accounts.requireSession needs accounts.enabled or accounts.upstreamURL: there is no service to check a session against.']
      : []
  }
  // A free relay (role 0) is not supposed to gate -- it has no paid users to
  // gate for -- so its gate state is not a problem, whatever it is.
  if (config.role !== 1) return []
  const problems: string[] = []
  const gate = accounts.paidGate
  if (gate.mode === 'off') {
    problems.push(
      'paidGate.mode is "off": this relay calls itself the paid one and carries every caller, ' +
        'paying or not. Set paidGate.mode="enforce" (or delete the paidGate block, which defaults to enforce).',
    )
  } else if (gate.mode === 'observe') {
    problems.push(
      'paidGate.mode is "observe": the gate counts refusals but lets them through, which is a ' +
        'rollout tool and not a paywall. Switch to "enforce" once the phones have been watched.',
    )
  }
  if (gate.allowUnaccounted) {
    problems.push(
      'paidGate.allowUnaccounted is true: any caller with no account at all is carried for free. ' +
        'Turn it off unless a client that cannot sign in yet has to reach this relay.',
    )
  }
  return problems
}

/**
 * Read the relay role.
 *
 * Only `0` (free) and `1` (paid) are meaningful. A typo must not silently turn
 * a paid relay into a free one or the other way around, so anything else is a
 * startup failure rather than a default.
 *
 * @param value - the file or environment value.
 * @returns the role.
 * @throws when the value is not 0 or 1.
 */
function readRole(value: unknown): 0 | 1 {
  const parsed = Number(value)
  if (parsed !== 0 && parsed !== 1) {
    throw new Error(`role must be 0 (free relay) or 1 (paid relay), got ${String(value)}`)
  }
  return parsed
}

/**
 * Resolve the account service configuration.
 *
 * An absent block is the normal state for every relay that is not the account
 * relay, and for every deployment older than accounts. It stays `null` rather
 * than becoming a block full of defaults so the rest of the process can ask one
 * question -- "does this relay serve accounts?" -- and the answer is exactly
 * the operator's.
 *
 * @param env - the environment.
 * @param file - the `accounts` object from the config file, when present.
 * @param role - the relay's role, which decides the paid gate's default.
 * @returns the configuration, or `null` when accounts are not configured.
 */
function readAccounts(
  env: NodeJS.ProcessEnv,
  file: AccountsFileConfig | null,
  role: 0 | 1,
): AccountsConfig | null {
  // A relay that carries one account's traffic without owning a store still
  // needs this block: it is where the upstream account service is named. An
  // environment that sets only `MIZAR_ACCOUNTS_UPSTREAM` therefore counts as
  // the section, instead of needing an otherwise-empty file to exist.
  if (file === null) {
    const upstream = (env['MIZAR_ACCOUNTS_UPSTREAM'] ?? '').trim()
    if (upstream === '') return null
    file = {}
  }
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)
  const commaList = (value: string, fallback: readonly string[]): readonly string[] => {
    if (value === '') return fallback
    const list = value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
    return list.length === 0 ? fallback : list
  }

  const gravatar = file.gravatar ?? {}
  const appstore = file.appstore ?? {}
  const enabled = flagOr(pick(env['MIZAR_ACCOUNTS_ENABLED'], file.enabled, false), false)
  const publicBaseURL = pick(env['MIZAR_ACCOUNT_PUBLIC_BASE_URL'], file.publicBaseURL, '')
  const githubFile = file.github ?? {}
  const githubEnabled = flagOr(pick(env['MIZAR_GITHUB_ENABLED'], githubFile.enabled, false), false)
  const githubClientId = pick(env['MIZAR_GITHUB_CLIENT_ID'], githubFile.clientId, '')
  const githubClientSecret = pick(env['MIZAR_GITHUB_CLIENT_SECRET'], githubFile.clientSecret, '')
  // The callback lives on the same origin the accounts surface does, so a
  // deployment that already told the relay its public origin gets the right
  // default; the manual still pins the exact URL in the OAuth App.
  const githubCallbackURL = pick(
    env['MIZAR_GITHUB_CALLBACK_URL'],
    githubFile.callbackURL,
    publicBaseURL === '' ? '' : `${publicBaseURL}/account/v1/github/callback`,
  )
  if (githubEnabled) {
    const missing: string[] = []
    if (githubClientId === '') missing.push('clientId')
    if (githubClientSecret === '') missing.push('clientSecret')
    if (githubCallbackURL === '') missing.push('callbackURL')
    if (missing.length > 0) {
      throw new Error(
        `accounts.github needs clientId, clientSecret and callbackURL; missing: ${missing.join(', ')}`,
      )
    }
  }
  const appleWebServicesId = pick(env['MIZAR_APPLE_SERVICES_ID'], file.appleWeb?.servicesId, '')
  if (githubFile.clientSecret !== undefined && githubFile.clientSecret !== '') {
    // The manual's rule: the secret lives in the environment file with mode 600,
    // not in a config file that is easier to copy or commit by accident.
    console.warn(
      'accounts.github.clientSecret is set in the config file; prefer MIZAR_GITHUB_CLIENT_SECRET in the environment',
    )
  }
  return {
    enabled,
    upstreamURL: (() => {
      const raw = pick(env['MIZAR_ACCOUNTS_UPSTREAM'], file.upstreamURL, '')
      return raw === '' ? null : raw.replace(/\/+$/, '')
    })(),
    dataDir: pick(env['MIZAR_ACCOUNTS_DATA_DIR'], file.dataDir, './data'),
    adminPasswordHash: pick(env['MIZAR_ADMIN_PASSWORD_HASH'], file.adminPasswordHash, ''),
    internalSecret: pick(env['MIZAR_ACCOUNT_INTERNAL_SECRET'], file.internalSecret, ''),
    reportTo: pick(env['MIZAR_ACCOUNT_REPORT_TO'], file.reportTo, ''),
    reportId: pick(env['MIZAR_ACCOUNT_REPORT_ID'], file.reportId, ''),
    paidGate: readPaidGate(env, file.paidGate ?? {}, role, enabled),
    requireSession: flagOr(
      pick(env['MIZAR_ACCOUNTS_REQUIRE_SESSION'], file.requireSession, false),
      false,
    ),
    gravatar: {
      enabled: flagOr(pick(env['MIZAR_ACCOUNTS_GRAVATAR'], gravatar.enabled, true), true),
      baseURLs: commaList(
        String(pick(env['MIZAR_GRAVATAR_BASE_URLS'], undefined as string | undefined, '')),
        gravatar.baseURLs ?? ['https://www.gravatar.com'],
      ),
    },
    appleAudiences: (() => {
      const audiences = commaList(
        String(pick(env['MIZAR_APPLE_AUDIENCES'], undefined as string | undefined, '')),
        file.appleAudiences ?? ['me.shirazu.dshmizar'],
      )
      return appleWebServicesId !== '' && !audiences.includes(appleWebServicesId)
        ? [...audiences, appleWebServicesId]
        : audiences
    })(),
    appleWeb: appleWebServicesId === '' ? null : { servicesId: appleWebServicesId },
    appleKeysURL: pick(
      env['MIZAR_APPLE_KEYS_URL'],
      file.appleKeysURL,
      'https://appleid.apple.com/auth/keys',
    ),
    appstore: {
      bundleId: pick(env['MIZAR_APPSTORE_BUNDLE_ID'], appstore.bundleId, 'me.shirazu.dshmizar'),
      productId: pick(
        env['MIZAR_APPSTORE_PRODUCT_ID'],
        appstore.productId,
        'me.shirazu.dshmizar.paid.monthly',
      ),
      allowSandbox: flagOr(pick(env['MIZAR_APPSTORE_ALLOW_SANDBOX'], appstore.allowSandbox, true), true),
      notificationsEnabled: flagOr(
        pick(env['MIZAR_APPSTORE_NOTIFICATIONS'], appstore.notificationsEnabled, true),
        true,
      ),
    },
    publicBaseURL,
    github: githubEnabled
      ? { enabled: true, clientId: githubClientId, clientSecret: githubClientSecret, callbackURL: githubCallbackURL }
      : null,
  }
}

/**
 * Resolve the paid gate.
 *
 * The default is the whole policy in one line: a relay that owns the account
 * store and calls itself the paid one gates, and everything else does not. A
 * free relay has no store to check against, so `enforce` there would be a
 * startup failure rather than a gate that silently lets everybody through --
 * a protection that reports itself as on and is not is worse than none.
 *
 * @param env - the environment.
 * @param file - the `paidGate` object from the config file, when present.
 * @param role - the relay's role.
 * @param accountsEnabled - whether the account store runs on this relay.
 * @returns the gate configuration.
 * @throws when the gate is asked to enforce without a store to enforce with.
 */
function readPaidGate(
  env: NodeJS.ProcessEnv,
  file: NonNullable<AccountsFileConfig['paidGate']>,
  role: 0 | 1,
  accountsEnabled: boolean,
): PaidGateConfig {
  const raw = env['MIZAR_PAID_GATE'] !== undefined && env['MIZAR_PAID_GATE'] !== ''
    ? env['MIZAR_PAID_GATE']
    : file.mode
  const fallback: PaidGateMode = accountsEnabled && role === 1 ? 'enforce' : 'off'
  const mode = parsePaidGateMode(raw, fallback)
  if (mode !== 'off' && !accountsEnabled) {
    throw new Error(
      `paidGate.mode is "${mode}" but accounts.enabled is false; ` +
        'the gate has no account store to verify against. Set accounts.enabled=true, ' +
        'or paidGate.mode="off".',
    )
  }
  const ttlRaw = Number(
    env['MIZAR_PAID_GATE_CACHE_TTL'] !== undefined && env['MIZAR_PAID_GATE_CACHE_TTL'] !== ''
      ? env['MIZAR_PAID_GATE_CACHE_TTL']
      : (file.cacheTtlMs ?? 60_000),
  )
  const cacheTtlMs = Number.isFinite(ttlRaw) ? Math.min(600_000, Math.max(0, Math.round(ttlRaw))) : 60_000
  return {
    mode,
    allowUnaccounted: flagOr(
      env['MIZAR_PAID_GATE_ALLOW_UNACCOUNTED'] !== undefined &&
        env['MIZAR_PAID_GATE_ALLOW_UNACCOUNTED'] !== ''
        ? env['MIZAR_PAID_GATE_ALLOW_UNACCOUNTED']
        : (file.allowUnaccounted ?? false),
      false,
    ),
    allowFreeAccounts: flagOr(
      env['MIZAR_PAID_GATE_ALLOW_FREE'] !== undefined && env['MIZAR_PAID_GATE_ALLOW_FREE'] !== ''
        ? env['MIZAR_PAID_GATE_ALLOW_FREE']
        : (file.allowFreeAccounts ?? false),
      false,
    ),
    cacheTtlMs,
    strict: flagOr(
      env['MIZAR_PAID_GATE_STRICT'] !== undefined && env['MIZAR_PAID_GATE_STRICT'] !== ''
        ? env['MIZAR_PAID_GATE_STRICT']
        : (file.strict ?? false),
      false,
    ),
  }
}

/**
 * Read a gate mode.
 *
 * Booleans are accepted because `"mode": true` is the shortest thing an
 * operator can write and means exactly what it looks like. Anything else that
 * is not a mode is an error: a typo must not quietly disable a paywall.
 *
 * @param value - the file or environment value.
 * @param fallback - the answer when nothing was set.
 * @returns the mode.
 * @throws when the value is not a mode.
 */
function parsePaidGateMode(value: unknown, fallback: PaidGateMode): PaidGateMode {
  if (value === undefined || value === '') return fallback
  if (typeof value === 'boolean') return value ? 'enforce' : 'off'
  const text = String(value).trim().toLowerCase()
  if (text === '1' || text === 'true' || text === 'yes' || text === 'on') return 'enforce'
  if (text === '0' || text === 'false' || text === 'no' || text === 'off') return 'off'
  if (text === 'observe' || text === 'enforce') return text
  throw new Error(`paidGate.mode must be off, observe or enforce, got ${String(value)}`)
}

/**
 * Read a boolean whose default may be `false`.
 *
 * {@link flag} defaults to true because the options it was written for are
 * on-by-default. Accounts are the other way round, and an absent variable must
 * mean "off" there.
 *
 * @param value - the file or environment value.
 * @param fallback - the answer when nothing was set.
 * @returns the resolved boolean.
 */
function flagOr(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback
  if (typeof value === 'boolean') return value
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase())
}

/**
 * Read a boolean that arrives as a JSON `true`/`false` or as an environment
 * string.
 *
 * `MIZAR_RELAY_TRUST_PROXY=0`, `false`, `no` and `off` all turn the option off;
 * anything else on non-empty turns it on. The point is that a container's
 * `MIZAR_RELAY_TRUST_PROXY=false` must not be read as a truthy string, which is
 * the way a plain `Boolean(...)` gets this wrong.
 */
function flag(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === undefined || value === '') return true
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase())
}

/**
 * Resolve the APNs half of the configuration.
 *
 * The `.p8` key arrives either inline or as a path, and inline is supported
 * because that is what a container's secret store usually gives you. The `\n`
 * unescaping is for the same place: a PEM pasted into an environment variable
 * has its newlines written as two characters, and a key that is nearly right is
 * one that fails at signing time with a message about PEM parsing rather than
 * about the environment.
 *
 * @param env - the environment.
 * @param file - the `apns` object from the config file, when present.
 * @returns the configuration, or `null` when this relay does not push.
 */
function readApns(
  env: NodeJS.ProcessEnv,
  file: Partial<ApnsConfig> | null,
): ApnsConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)

  const keyId = pick(env['MIZAR_APNS_KEY_ID'], file?.keyId, '')
  const teamId = pick(env['MIZAR_APNS_TEAM_ID'], file?.teamId, '')
  const topic = pick(env['MIZAR_APNS_TOPIC'], file?.topic, '')
  const inline = pick(env['MIZAR_APNS_KEY'], file?.key, '')
  const path = pick(env['MIZAR_APNS_KEY_FILE'], undefined, '')

  let key = inline.replace(/\\n/g, '\n')
  if (key === '' && path !== '') {
    try {
      key = readFileSync(path, 'utf8')
    } catch {
      // Treated as "not configured" rather than as a startup failure: a relay
      // that refuses to boot because a notification key is missing takes the
      // tunnel down with it, and the tunnel is the part that matters.
      return null
    }
  }

  if (key === '' || keyId === '' || teamId === '' || topic === '') return null

  const environment: string = pick(env['MIZAR_APNS_ENV'], undefined as string | undefined, 'production')
  return {
    key,
    keyId,
    teamId,
    topic,
    production: environment !== 'sandbox',
    ...(env['MIZAR_APNS_TIME_SENSITIVE'] === '1' ||
    env['MIZAR_APNS_TIME_SENSITIVE'] === 'true'
      ? { timeSensitive: true }
      : {}),
  }
}

/**
 * Resolve the FCM half of the configuration.
 *
 * The service account is the awkward part: Firebase hands out a JSON file whose
 * three interesting fields are exactly the three this client needs, so both
 * shapes are accepted -- the file (inline or by path) with the fields read out
 * of it, or the fields on their own, which wins when both are present. The `\n`
 * unescaping is for the same place it is in {@link readApns}: a PEM pasted into
 * an environment variable has its newlines written as two characters, and a key
 * that is nearly right fails at signing time with a message about RSA keys
 * rather than about the environment.
 *
 * Incomplete means `null`, not a startup failure. A relay that refuses to boot
 * because a notification credential is missing takes the tunnel down with it,
 * and the tunnel is the part that matters -- a missing or malformed service
 * account shows up as `"fcm": false` on `/healthz` and one log line per room
 * notified, rather than as a relay that is not running.
 *
 * @param env - the environment.
 * @param file - the `fcm` object from the config file, when present.
 * @returns the configuration, or `null` when this relay does not push to Android.
 */
function readFcm(env: NodeJS.ProcessEnv, file: FcmFileConfig | null): FcmConfig | null {
  const pick = <T>(fromEnv: string | undefined, fromFile: T | undefined, fallback: T): T =>
    fromEnv !== undefined && fromEnv !== '' ? (fromEnv as unknown as T) : (fromFile ?? fallback)

  const inline = pick(env['MIZAR_FCM_SERVICE_ACCOUNT'], file?.serviceAccount, '')
  const path = pick(env['MIZAR_FCM_SERVICE_ACCOUNT_FILE'], file?.serviceAccountFile, '')

  let account: Record<string, unknown> = {}
  if (inline !== '') {
    const parsed = parseServiceAccount(inline)
    if (parsed === null) return null
    account = parsed
  } else if (path !== '') {
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      // See the comment above: not configured, not a reason to stop the tunnel.
      return null
    }
    const parsed = parseServiceAccount(text)
    if (parsed === null) return null
    account = parsed
  }

  const projectId = pick(env['MIZAR_FCM_PROJECT_ID'], file?.projectId, text(account, 'project_id'))
  const clientEmail = pick(env['MIZAR_FCM_CLIENT_EMAIL'], file?.clientEmail, text(account, 'client_email'))
  const privateKey = pick(
    env['MIZAR_FCM_PRIVATE_KEY'],
    file?.privateKey,
    text(account, 'private_key'),
  ).replace(/\\n/g, '\n')
  const channelId = pick(env['MIZAR_FCM_CHANNEL_ID'], file?.channelId, '')
  const authority = pick(env['MIZAR_FCM_AUTHORITY'], file?.authority, '')

  if (projectId === '' || clientEmail === '' || privateKey === '') return null

  return {
    projectId,
    clientEmail,
    privateKey,
    ...(channelId === '' ? {} : { channelId }),
    ...(authority === '' ? {} : { authority }),
  }
}

/**
 * Parse a service-account JSON body.
 *
 * No unescaping here: `JSON.parse` already turns the `\n` inside the JSON's
 * `private_key` string into a real newline, and the one place a doubly-escaped
 * PEM still needs fixing is {@link readFcm}'s final `replace`, which sees the
 * extracted key whichever way it arrived.
 */
function parseServiceAccount(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** One string field of a service account, or `''` when it is not a string. */
function text(account: Record<string, unknown>, key: string): string {
  const value = account[key]
  return typeof value === 'string' ? value : ''
}
