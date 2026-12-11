/**
 * Where a room's phones can be reached.
 *
 * The relay's half of push, and deliberately the smaller half. It knows which
 * tokens belong to which room, which service each token belongs to, and how to
 * hand a notification to Apple or to Google; it does **not** know what a session
 * is, what an approval is, or when either deserves a notification. That
 * judgement stays on the computer, in the plugin, where the evidence is.
 *
 * ### Why the room comes from the credential
 *
 * A registration is authenticated by the same tunnel credential the computer already
 * presents, and the room is derived from it exactly as the tunnel's is. There is
 * therefore no way to register a token against somebody else's room, and no
 * second enrolment mechanism to get wrong -- which is the whole reason the phone
 * does not talk to this API directly.
 *
 * ### Why the registry is in memory
 *
 * A room's registrations are a cache of what the computer already knows, and the computer
 * re-announces all of them every time its tunnel reconnects. Persisting them
 * here would create a second copy of a fact that has an owner, and a relay that
 * restarted would then serve stale tokens forever with nothing to correct it.
 *
 * @module dsh-mizar-relay/push
 */
import type { ApnsClient, ApnsEnvironment, ApnsNotification, ApnsResult } from './apns.js'
import type { FcmAndroidV1Message, FcmClient, FcmMessage, FcmResult } from './fcm.js'
import { aggregateActivity, type ActivityHostSnapshot, type AggregatedActivityContentState } from './activity-aggregate.js'

/** Which push service a device's token belongs to. */
export type PushPlatform = 'ios' | 'android'

/** One device's push endpoint, as its app reported it. */
export interface PushDevice {
  readonly deviceId: string
  readonly token: string
  /** Which service the token belongs to, and therefore which client sends it. */
  readonly platform: PushPlatform
  /**
   * What kind of iOS install this is: phone, tablet, Mac Catalyst /
   * Designed-for-iPad, or simulator.
   *
   * Missing on older builds. A `mac` or `simulator` registration is kept for
   * diagnostics but must not receive alerts or Live Activity pushes: it shares
   * the Mac's notification centre rather than a phone's.
   */
  readonly deviceClass?: 'phone' | 'pad' | 'mac' | 'simulator'
  /**
   * Android's data-only wire capability.
   *
   * Missing means the registration predates the versioned Android protocol and
   * keeps receiving the legacy notification+data message.
   */
  readonly androidPushVersion?: 1
  /**
   * Which APNs the token belongs to, for an iOS device.
   *
   * `null` for Android, which has one service and one environment: FCM is not
   * run twice, so there is nothing for a phone to disagree with the relay
   * about. Kept as a nullable field rather than a second record shape because
   * everything else about a registration is the same on both platforms.
   */
  readonly environment: ApnsEnvironment | null
  /**
   * The activity push token, for an iOS device that has a Live Activity running.
   *
   * `null` when the phone has no activity, and always on Android, which has no
   * Live Activity even if its app sends the field. This is **not** the alert
   * token: ending an activity addresses a token iOS mints per activity, and it
   * is retired with the activity rather than with the install.
   */
  readonly liveActivityToken: string | null
  /** When ActivityKit last changed this token, including a transition to null. */
  readonly liveActivityTokenObservedAt?: number
  /**
   * The token that can *start* a Live Activity, for an iOS device.
   *
   * Not an activity token and not the phone's alert token: this one belongs to
   * the install, survives every card, and addresses the card that does not exist
   * yet. `null` until the app has reported one, and on Android always.
   */
  readonly liveActivityStartToken: string | null
  /** Live Activity wire version. Missing registrations continue to mean v1. */
  readonly liveActivityVersion?: 1 | 2
  /**
   * Notification kinds the operator switched off on this phone.
   *
   * The setting lives in the app, but the app is not asked before iOS draws a
   * banner while it is in the background -- so the only place the decision can
   * be applied is here, at the sender. Absent or unusable means "nothing
   * muted", never "refuse the device": a phone that loses its notifications
   * because its mute list was mangled is a worse outcome than an extra banner.
   */
  readonly mutedKinds: readonly string[]
  readonly locale: string
  readonly registeredAt: number
}

/** One notification, as the plugin described it. */
export interface PushRequest {
  readonly kind: string
  readonly title: string
  readonly body: string
  /**
   * Where the notification came from, shown under the title.
   *
   * A phone can be paired to more than one computer and a computer can have
   * several sessions waiting, so the title alone does not say which one the
   * banner is about. Empty when the computer has nothing useful to add.
   */
  readonly subtitle: string
  readonly sessionId: string | null
  readonly threadId: string
  readonly collapseId: string
  readonly timeSensitive: boolean
  /**
   * Whether the phone's Live Activity for this notification's session should end.
   *
   * Separate from the alert fan-out, because the two are suppressed for opposite
   * reasons: a phone whose app is on screen is skipped for an alert, and that is
   * exactly where a Live Activity that keeps counting is most visible. Off by
   * default: a relay that ended activities for every notification would dismiss
   * one that is still running.
   */
  readonly endLiveActivity: boolean
  /** Snapshot ordering metadata used to distinguish v2 end notifications. */
  readonly snapshotVersion?: 2
  readonly sentAt?: number
  readonly revision?: number
  /** Canonical host that produced this alert. */
  readonly hostId?: string
  /** Stable across retries of the same alert. */
  readonly eventId?: string
  /** Approval identity, when `kind` is approval. */
  readonly requestId?: string
  /** Question identity, when `kind` is question. */
  readonly callId?: string
  /** Terminal outcome for a completed turn. */
  readonly reason?: 'completed' | 'interrupted'
  /**
   * Android v1 devices authorized to receive this alert.
   *
   * Missing keeps the legacy broadcast behavior. `null` means the producer sent
   * a malformed audience and Android v1 must not receive the alert.
   */
  readonly androidAllowedDeviceIds?: readonly string[] | null
  /**
   * iOS devices authorized to receive this alert.
   *
   * Separate from `androidAllowedDeviceIds` on purpose: Android keeps its
   * current mechanism while iOS gets the engine-scope/peer filter. Missing keeps
   * the legacy broadcast behavior for old hosts; `null` means a malformed
   * audience and no iOS device receives it.
   */
  readonly iosAllowedDeviceIds?: readonly string[] | null
  /**
   * Devices the plugin has already decided are looking at the app.
   *
   * Empty means everybody. Skipped rather than refused: the plugin's evidence is
   * that an app reported itself on screen, which says nothing about whether the
   * token is still good, so a device dropped from the registry because of it
   * would have to re-register to be told anything ever again.
   */
  readonly exceptDeviceIds: readonly string[]
}

/** What a notify call did. */
export interface PushOutcome {
  /** How many devices the push service accepted it for. */
  readonly sent: number
  /** How many it refused, or could not be sent to at all. */
  readonly failed: number
  /** How many tokens were retired and forgotten. */
  readonly dropped: number
  /** Whether this relay has push configured at all, for either platform. */
  readonly enabled: boolean
}

/** Longest accepted iOS device token, in characters. APNs tokens are 32 bytes of hex. */
const MAX_IOS_TOKEN_LENGTH = 200

/** Longest accepted FCM registration token, in characters. They run to ~200 today. */
const MAX_ANDROID_TOKEN_LENGTH = 400

/**
 * An APNs token is hex.
 *
 * Checking is not paranoia: a token with a slash in it would be interpolated
 * straight into the APNs request path.
 */
const IOS_TOKEN = /^[0-9a-fA-F]+$/

/**
 * An FCM registration token is not hex.
 *
 * It is a long opaque string -- `dGh…:APA91b…` -- containing `:` `-` `_` and
 * `.`, and it travels in a JSON body rather than a URL path. Bounded and
 * filtered anyway: nothing about a plausible token needs any other character,
 * and a body field is still a field somebody else chooses.
 */
const ANDROID_TOKEN = /^[A-Za-z0-9_:.\-]+$/

/** Longest accepted device id, in characters. Bounded like a token, and for the same reason. */
const MAX_DEVICE_ID_LENGTH = 200

/** Devices one room may register. Generous for a household, bounded for a script. */
const MAX_DEVICES_PER_ROOM = 16

/** Longest accepted notification kind, in characters. Matches what a request may carry. */
const MAX_MUTED_KIND_LENGTH = 32

/** Muted kinds one registration may hold. Three kinds exist; the cap is for later ones. */
const MAX_MUTED_KINDS = 8

interface StoredActivitySnapshot {
  readonly snapshot: ActivityHostSnapshot
  readonly revision?: number
  readonly sentAt: number
}

function activityTokenKey(token: string, environment: ApnsEnvironment): string {
  return JSON.stringify([token, environment])
}

function activityDisplay(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join('')
}

/**
 * Narrow a registration body.
 *
 * The platform decides what a token has to look like and what else is required:
 * an iOS token is hex and must say which APNs it belongs to, while an Android
 * registration token is neither hex nor environment-specific. `platform` being
 * absent means iOS, because that is what every plugin sent before this field
 * existed -- a relay that insisted on it would stop notifying iPhones on the
 * day it was deployed, and the app that has to send the new field is the one
 * that is hardest to update.
 *
 * @param value - the decoded JSON body.
 * @returns the device, or `null` when it is unusable.
 */
export function readDevice(value: unknown): Omit<PushDevice, 'registeredAt'> | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const deviceId = record['deviceId']
  const token = record['token']
  if (typeof deviceId !== 'string' || deviceId === '' || deviceId.length > MAX_DEVICE_ID_LENGTH) {
    return null
  }
  if (typeof token !== 'string' || token === '') return null
  const mutedKinds = readMutedKinds(record['mutedKinds'])

  const platform: PushPlatform = record['platform'] === 'android' ? 'android' : 'ios'
  const rawDeviceClass = record['deviceClass']
  const deviceClass = rawDeviceClass === 'phone' || rawDeviceClass === 'pad' ||
    rawDeviceClass === 'mac' || rawDeviceClass === 'simulator'
    ? rawDeviceClass
    : undefined
  if (platform === 'android') {
    if (token.length > MAX_ANDROID_TOKEN_LENGTH || !ANDROID_TOKEN.test(token)) return null
    return {
      deviceId,
      token,
      platform,
      // iOS-only, and not defaulted here: a token has exactly one service, and
      // storing an environment an Android device does not have would make the
      // status endpoint say something untrue.
      environment: null,
      // Ignored on Android, where no Live Activity exists: an app that sends the
      // field anyway must not lose its alerts over it, so it is dropped rather
      // than validated or refused.
      liveActivityToken: null,
      liveActivityStartToken: null,
      ...(record['androidPushVersion'] === 1 ? { androidPushVersion: 1 as const } : {}),
      mutedKinds,
      locale: typeof record['locale'] === 'string' ? record['locale'].slice(0, 32) : 'en',
    }
  }

  if (token.length > MAX_IOS_TOKEN_LENGTH || !IOS_TOKEN.test(token)) return null
  const liveActivityToken = readLiveActivityToken(record['liveActivityToken'])
  if (liveActivityToken === undefined) return null
  const observedAtValue = record['liveActivityTokenObservedAt']
  if (observedAtValue !== undefined &&
    (!Number.isSafeInteger(observedAtValue) || (observedAtValue as number) < 0)) return null
  const liveActivityTokenObservedAt = typeof observedAtValue === 'number' ? observedAtValue : 0
  const liveActivityStartToken = readLiveActivityToken(record['liveActivityStartToken'])
  if (liveActivityStartToken === undefined) return null
  return {
    deviceId,
    token,
    platform,
    ...(deviceClass === undefined ? {} : { deviceClass }),
    // The safe direction for an unknown value: the production host refuses a
    // sandbox token loudly, while the sandbox host silently accepts nothing a
    // real device sent.
    environment: record['environment'] === 'sandbox' ? 'sandbox' : 'production',
    liveActivityToken,
    liveActivityTokenObservedAt,
    liveActivityStartToken,
    liveActivityVersion: record['liveActivityVersion'] === 2 ? 2 : 1,
    mutedKinds,
    locale: typeof record['locale'] === 'string' ? record['locale'].slice(0, 32) : 'en',
  }
}

/**
 * Narrow the optional Live Activity token on an iOS registration.
 *
 * Absent or `null` means the phone currently has no activity running, which is
 * also how its app clears a token after it ended the activity itself -- so
 * absence is a value, not a missing field to preserve.
 *
 * The same rules as a device token apply because the token ends up in the same
 * place: `/3/device/<token>` on an APNs request. Apple issues these as hex, and
 * a slash in one would address a different endpoint rather than fail loudly.
 *
 * @param value - the field as it arrived.
 * @returns the token, `null` when absent, or `undefined` when it is present and
 *   unusable -- the one case the registration must be refused over.
 */
function readLiveActivityToken(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > MAX_IOS_TOKEN_LENGTH || !IOS_TOKEN.test(value)) {
    return undefined
  }
  return value
}

/**
 * Narrow a notification body.
 *
 * @param value - the decoded JSON body.
 * @returns the request, or `null` when it is unusable.
 */
export function readNotification(value: unknown): PushRequest | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const title = record['title']
  const body = record['body']
  const subtitle = record['subtitle']
  if (typeof title !== 'string' || title === '') return null
  if (typeof body !== 'string') return null
  const snapshotVersion = record['snapshotVersion']
  const sentAt = record['sentAt']
  const revision = record['revision']
  const hostId = record['hostId']
  const eventId = record['eventId']
  const requestId = record['requestId']
  const callId = record['callId']
  const reason = record['reason']
  const androidAllowedDeviceIds = readAllowedDeviceIds(record['allowedDeviceIds'])
  const iosAllowedDeviceIds = readAllowedDeviceIds(record['iosAllowedDeviceIds'])
  const isV2End = snapshotVersion !== undefined
  if (isV2End && snapshotVersion !== 2) return null
  if (sentAt !== undefined &&
    (typeof sentAt !== 'number' || !Number.isFinite(sentAt) || sentAt <= 0)) return null
  if (isV2End && typeof sentAt !== 'number') return null
  if (revision !== undefined &&
    (!Number.isSafeInteger(revision) || (revision as number) < 0)) return null
  const sessionId = record['sessionId']
  return {
    kind: typeof record['kind'] === 'string' ? record['kind'].slice(0, 32) : 'unknown',
    title: title.slice(0, 200),
    body: body.slice(0, 400),
    subtitle: typeof subtitle === 'string' ? subtitle.trim().slice(0, 120) : '',
    sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId.slice(0, 200) : null,
    threadId: typeof record['threadId'] === 'string' ? record['threadId'].slice(0, 200) : 'mizar',
    collapseId: typeof record['collapseId'] === 'string' ? record['collapseId'].slice(0, 64) : '',
    timeSensitive: record['timeSensitive'] === true,
    endLiveActivity: record['endLiveActivity'] === true,
    ...(isV2End ? {
      snapshotVersion: 2 as const,
    } : {}),
    ...(typeof sentAt === 'number' ? { sentAt } : {}),
    ...(typeof revision === 'number' ? { revision } : {}),
    ...(typeof hostId === 'string' && hostId !== ''
      ? { hostId: hostId.slice(0, MAX_ACTIVITY_ID_LENGTH) }
      : {}),
    ...(typeof eventId === 'string' && eventId !== ''
      ? { eventId: eventId.slice(0, MAX_ACTIVITY_ID_LENGTH) }
      : {}),
    ...(typeof requestId === 'string' && requestId !== ''
      ? { requestId: requestId.slice(0, MAX_ACTIVITY_ID_LENGTH) }
      : {}),
    ...(typeof callId === 'string' && callId !== ''
      ? { callId: callId.slice(0, MAX_ACTIVITY_ID_LENGTH) }
      : {}),
    ...(reason === 'completed' || reason === 'interrupted' ? { reason } : {}),
    ...(androidAllowedDeviceIds === undefined ? {} : { androidAllowedDeviceIds }),
    ...(iosAllowedDeviceIds === undefined ? {} : { iosAllowedDeviceIds }),
    exceptDeviceIds: readExceptDeviceIds(record['exceptDeviceIds']),
  }
}

function androidAlertKind(kind: string): string {
  return kind === 'turn_end' ? 'turn-complete' : kind
}

function androidAlertMessage(
  request: PushRequest,
  device: PushDevice,
): FcmAndroidV1Message | null {
  if (
    request.hostId === undefined ||
    request.eventId === undefined ||
    request.sentAt === undefined
  ) {
    return null
  }
  const data: Record<string, string> = {
    schema: 'android-push-v1',
    type: 'alert',
    hostId: request.hostId,
    deviceId: device.deviceId,
    eventId: request.eventId,
    sentAt: String(request.sentAt),
    kind: androidAlertKind(request.kind),
    title: request.title,
    body: request.body,
  }
  if (request.revision !== undefined) data['revision'] = String(request.revision)
  if (request.sessionId !== null) data['sessionId'] = request.sessionId
  if (request.requestId !== undefined) data['requestId'] = request.requestId
  if (request.callId !== undefined) data['callId'] = request.callId
  if (request.reason !== undefined) data['reason'] = request.reason
  return {
    deviceToken: device.token,
    data,
    urgent: request.kind === 'approval' || request.kind === 'question' || request.timeSensitive,
    // Stable collapse behavior is useful, while the event identity remains its
    // own field. A retry therefore changes neither, and an activity reducer can
    // still distinguish two alerts that legitimately share a collapse key.
    collapseId: request.collapseId === ''
      ? `android-alert:${request.kind}`
      : `android-alert:${request.collapseId}`,
  }
}

function androidActivityMessage(
  device: PushDevice,
  event: {
    readonly hostId: string
    readonly eventId: string
    readonly sentAt: number
    readonly revision: number
    readonly state: 'active' | 'idle'
    readonly sessionId?: string
    readonly title?: string
    readonly startedAt?: number
  },
): FcmAndroidV1Message {
  return {
    deviceToken: device.token,
    data: {
      schema: 'android-push-v1',
      type: 'activity',
      hostId: event.hostId,
      deviceId: device.deviceId,
      eventId: event.eventId,
      sentAt: String(event.sentAt),
      revision: String(event.revision),
      state: event.state,
      ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
      ...(event.title === undefined ? {} : { title: event.title }),
      ...(event.startedAt === undefined ? {} : { startedAt: String(event.startedAt) }),
    },
    urgent: true,
    collapseId: `android-activity:${event.hostId}`,
  }
}

/**
 * Narrow the list of devices a notification must not go to.
 *
 * Anything that is not an array of strings is treated as absent rather than as
 * an error, because this is a suppression hint: a plugin that mangles it should
 * produce a notification somebody did not need, never a notification nobody
 * gets. Each id is capped at the length a real one can have and the list at the
 * number of devices a room may hold, so a hostile or simply broken body cannot
 * make the relay walk something proportional to its size -- the sixty-kilobyte
 * body cap alone still allows thousands of entries.
 *
 * @param value - the field as it arrived.
 * @returns the ids to skip, deduplicated, or an empty list.
 */
function readExceptDeviceIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') continue
    ids.add(entry.slice(0, MAX_DEVICE_ID_LENGTH))
    if (ids.size >= MAX_DEVICES_PER_ROOM) break
  }
  return [...ids]
}

/**
 * Narrow the kinds a phone switched off on itself.
 *
 * Treated exactly like {@link readExceptDeviceIds} in one respect: anything
 * unreadable is an empty list rather than a refusal. This field is the phone's
 * own setting, and a registration that was rejected over it would take every
 * notification with it -- the operator would have muted one kind and lost all of
 * them. The list is bounded (length per entry, number of entries) so a broken or
 * hostile body cannot make the relay walk thousands of strings on every push,
 * and deduplicated so the status endpoint shows one claim per kind.
 *
 * The values are deliberately **not** checked against a list of known kinds:
 * `request.kind` is free-form on the wire, and a relay that hard-coded today's
 * three kinds would have to be deployed again before a phone could mute a
 * fourth. The host owns that whitelist, because it is the side that knows which
 * kinds it emits.
 *
 * @param value - the field as it arrived.
 * @returns the kinds to mute, or an empty list when the field is unusable.
 */
function readMutedKinds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const kinds = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const kind = entry.trim()
    if (kind === '' || kind.length > MAX_MUTED_KIND_LENGTH) continue
    kinds.add(kind)
    if (kinds.size >= MAX_MUTED_KINDS) break
  }
  return [...kinds]
}

function readAllowedDeviceIds(value: unknown): readonly string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || entry.length > MAX_DEVICE_ID_LENGTH) return null
    ids.add(entry)
    if (ids.size > MAX_DEVICES_PER_ROOM) return null
  }
  return [...ids]
}

/** Every room's registered devices. */
export class PushRegistry {
  readonly #rooms = new Map<string, Map<string, PushDevice>>()
  readonly #roomAvailable = new Map<string, boolean>()
  readonly #activitySnapshots = new Map<string, StoredActivitySnapshot>()
  readonly #activityTokenObservations = new Map<string, { readonly observedAt: number; readonly token: string | null }>()
  readonly #retiredActivityTokens = new Map<string, Set<string>>()
  #activityRevision = 0
  /**
   * When this device was last sent a push-to-start that Apple accepted.
   *
   * A phone registers on every socket open, and each registration made the host
   * publish the current card again. Before ActivityKit reports the new card's
   * activity token there is nothing for the relay to update, so every one of
   * those publishes became another start -- the duplicate islands.
   */
  readonly #startedAt = new Map<string, Map<string, number>>()
  readonly #startedAtByToken = new Map<string, number>()
  readonly #endedAtByToken = new Map<string, number>()
  readonly #activityQueues = new Map<string, Promise<unknown>>()

  /**
   * Record one device.
   * @param room - the room the credential derives.
   * @param device - the device and its token.
   * @returns whether it was stored, or `false` when the room is full.
   */
  register(room: string, device: Omit<PushDevice, 'registeredAt'>): boolean {
    let devices = this.#rooms.get(room)
    if (devices === undefined) {
      devices = new Map()
      this.#rooms.set(room, devices)
    }
    if (!devices.has(device.deviceId) && devices.size >= MAX_DEVICES_PER_ROOM) return false
    // One phone can get a new host-side device id across a reinstall or an
    // account migration. The alert token is the same physical address; keeping
    // both records sends every notification twice and can start two Live
    // Activities. The token is the identity here, not the id the computer just
    // minted for this launch.
    for (const [id, existing] of [...devices]) {
      if (id !== device.deviceId && existing.token === device.token) devices.delete(id)
    }
    const environment = device.environment ?? 'production'
    const key = activityTokenKey(device.token, environment)
    const observedAt = device.liveActivityTokenObservedAt ?? 0
    let observation = this.#activityTokenObservations.get(key)
    const retired = device.liveActivityToken !== null && this.#retiredActivityTokens.get(key)?.has(device.liveActivityToken)
    let observationChanged = false
    if (retired) {
      // A persisted roster can replay a token Apple already retired. Keep the
      // high-water mark and represent that dead card as absent.
      if (observation === undefined || observedAt > observation.observedAt) {
        observation = { observedAt, token: null }
        this.#activityTokenObservations.set(key, observation)
      }
    } else if (observation === undefined || observedAt > observation.observedAt || (observedAt === 0 && observation.observedAt === 0)) {
      observation = { observedAt, token: device.liveActivityToken }
      this.#activityTokenObservations.set(key, observation)
      observationChanged = true
    }
    observation ??= { observedAt, token: device.liveActivityToken }
    const normalizedDevice = {
      ...device,
      liveActivityToken: observation.token,
      liveActivityTokenObservedAt: observation.observedAt,
      liveActivityVersion: device.liveActivityVersion ?? 1,
    }
    // A reported activity token is proof that a card exists; a fresh
    // push-to-start token means this install can create one again. Either way
    // the next start is not the duplicate this guard exists to stop. A plain
    // re-registration (both tokens unchanged, no activity token yet) keeps the
    // mark, which is the case that was producing a second card.
    const previous = devices.get(device.deviceId)
    if (
      observationChanged || normalizedDevice.liveActivityToken !== null ||
      previous === undefined ||
      previous.liveActivityStartToken !== normalizedDevice.liveActivityStartToken
    ) {
      this.forgetLiveActivityStart(room, device.deviceId)
    }
    devices.set(device.deviceId, {
      ...normalizedDevice,
      registeredAt: Date.now(),
    })
    if (observationChanged || normalizedDevice.liveActivityToken !== null) {
      this.forgetLiveActivityStartForToken(device.token, environment)
      this.forgetLiveActivityEndForToken(device.token, environment)
    }
    return true
  }

  /** Store the latest snapshot for one host in one authorized room. */
  setActivitySnapshot(
    room: string,
    snapshot: ActivityHostSnapshot,
    revision: number | undefined,
    sentAt: number,
  ): boolean {
    const previous = this.#activitySnapshots.get(room)
    if (previous !== undefined && sentAt < previous.sentAt) return false
    if (previous !== undefined && sentAt === previous.sentAt) {
      // A matching timestamp is only ordered when both snapshots carry an
      // explicit revision. Missing metadata cannot prove that this is newer.
      if (revision === undefined || previous.revision === undefined || revision <= previous.revision) return false
    }
    this.#activitySnapshots.set(room, { snapshot, revision, sentAt })
    this.#roomAvailable.set(room, true)
    this.#activityRevision += 1
    return true
  }

  needsActivitySnapshot(room: string): boolean {
    return !this.#activitySnapshots.has(room) || this.#roomAvailable.get(room) === false
  }

  setRoomAvailable(room: string, available: boolean): void {
    if (this.#roomAvailable.get(room) === available) return
    this.#roomAvailable.set(room, available)
    this.#activityRevision += 1
  }

  /** Remove every cached host snapshot published by one room. */
  clearActivitySnapshots(room: string): void {
    if (this.#activitySnapshots.delete(room)) this.#activityRevision += 1
  }

  /** Snapshots filtered to device ids registered for this token, within each room. */
  activitySnapshotsForDevice(token: string, environment: ApnsEnvironment): ActivityHostSnapshot[] {
    const snapshots: ActivityHostSnapshot[] = []
    for (const [room, devices] of this.#rooms) {
      const deviceIds = new Set(
        [...devices.values()]
          .filter((device) => device.platform === 'ios' && device.token === token && device.environment === environment)
          .map((device) => device.deviceId),
      )
      if (deviceIds.size === 0) continue
      const snapshot = this.#activitySnapshotForDeviceIds(room, deviceIds)
      if (snapshot !== undefined) snapshots.push(snapshot)
    }
    return snapshots
  }

  /** Latest authorized snapshot for one Android device in one room. */
  activitySnapshotForAndroid(room: string, deviceId: string): ActivityHostSnapshot | undefined {
    return this.#activitySnapshotForDeviceIds(room, new Set([deviceId]))
  }

  #activitySnapshotForDeviceIds(
    room: string,
    deviceIds: ReadonlySet<string>,
  ): ActivityHostSnapshot | undefined {
    const snapshot = this.#activitySnapshots.get(room)?.snapshot
    if (snapshot === undefined) return undefined
    const allows = (allowedDeviceIds: readonly string[] | undefined): boolean =>
      allowedDeviceIds === undefined || allowedDeviceIds.some((deviceId) => deviceIds.has(deviceId))
    return {
      ...snapshot,
      rows: snapshot.rows.filter((row) => allows(row.allowedDeviceIds)).map((row) =>
        this.#roomAvailable.get(room) === false ? { ...row, status: 'offline' as const } : row),
      approvals: snapshot.approvals.filter((approval) => allows(approval.allowedDeviceIds)),
    }
  }

  activityRevision(): number {
    return this.#activityRevision
  }

  clearLiveActivityTokenForGroup(
    token: string,
    environment: ApnsEnvironment,
    activityToken: string,
  ): number {
    return this.retireLiveActivityToken(token, environment, activityToken)
  }

  retireLiveActivityToken(
    token: string,
    environment: ApnsEnvironment,
    activityToken: string,
  ): number {
    const key = activityTokenKey(token, environment)
    let retired = this.#retiredActivityTokens.get(key)
    if (retired === undefined) {
      retired = new Set()
      this.#retiredActivityTokens.set(key, retired)
    }
    retired.add(activityToken)
    const observation = this.#activityTokenObservations.get(key)
    const isCurrent = observation?.token === activityToken
    let cleared = 0
    for (const devices of this.#rooms.values()) {
      for (const [deviceId, device] of devices) {
        if (device.platform !== 'ios' || device.token !== token || device.environment !== environment) continue
        if (isCurrent || device.liveActivityToken === activityToken) {
          devices.set(deviceId, {
            ...device,
            liveActivityToken: null,
            liveActivityTokenObservedAt: observation?.observedAt ?? device.liveActivityTokenObservedAt ?? 0,
          })
          cleared += 1
        }
      }
    }
    if (isCurrent && observation !== undefined) {
      this.#activityTokenObservations.set(key, { observedAt: observation.observedAt, token: null })
      if (cleared === 0) cleared = 1
    }
    return cleared
  }

  /** Registered iOS rooms sharing the same alert token and APNs environment. */
  roomsForActivityDevice(token: string, environment: ApnsEnvironment): string[] {
    const rooms: string[] = []
    for (const [room, devices] of this.#rooms) {
      if ([...devices.values()].some(
        (device) => device.platform === 'ios' && device.token === token && device.environment === environment,
      )) {
        rooms.push(room)
      }
    }
    return rooms
  }

  /** Matching registration records, including their authorized room. */
  devicesForActivityToken(
    token: string,
    environment: ApnsEnvironment,
  ): Array<{ readonly room: string; readonly device: PushDevice }> {
    const matches: Array<{ room: string; device: PushDevice }> = []
    for (const [room, devices] of this.#rooms) {
      for (const device of devices.values()) {
        if (device.platform === 'ios' && device.token === token && device.environment === environment) {
          matches.push({ room, device: this.#effectiveActivityToken(device) })
        }
      }
    }
    return matches
  }

  /** Serialize async activity publishes for one physical phone and Apple. */
  enqueueActivity<T>(
    token: string,
    environment: ApnsEnvironment,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = activityTokenKey(token, environment)
    const previous = this.#activityQueues.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    this.#activityQueues.set(key, current)
    const clean = (): void => {
      if (this.#activityQueues.get(key) === current) this.#activityQueues.delete(key)
    }
    void current.then(clean, clean)
    return current
  }

  hasLiveActivityStartForToken(token: string, environment: ApnsEnvironment): boolean {
    const key = activityTokenKey(token, environment)
    const at = this.#startedAtByToken.get(key)
    if (at === undefined) return false
    if (Date.now() - at <= 10 * 60_000) return true
    this.#startedAtByToken.delete(key)
    return false
  }

  markLiveActivityStartForToken(token: string, environment: ApnsEnvironment): void {
    const key = activityTokenKey(token, environment)
    this.#startedAtByToken.set(key, Date.now())
    this.#endedAtByToken.delete(key)
  }

  forgetLiveActivityStartForToken(token: string, environment: ApnsEnvironment): void {
    this.#startedAtByToken.delete(activityTokenKey(token, environment))
  }

  forgetLiveActivityEndForToken(token: string, environment: ApnsEnvironment): void {
    this.#endedAtByToken.delete(activityTokenKey(token, environment))
  }

  hasLiveActivityEndForToken(token: string, environment: ApnsEnvironment): boolean {
    const key = activityTokenKey(token, environment)
    const at = this.#endedAtByToken.get(key)
    if (at === undefined) return false
    if (Date.now() - at <= 10 * 60_000) return true
    this.#endedAtByToken.delete(key)
    return false
  }

  markLiveActivityEndForToken(token: string, environment: ApnsEnvironment): void {
    const key = activityTokenKey(token, environment)
    this.#endedAtByToken.set(key, Date.now())
    this.#startedAtByToken.delete(key)
  }

  /**
   * Record which Apple this device's tokens actually came from.
   *
   * The app answers this question from its own build, and the build that gets
   * it wrong is the ordinary one: a Release build installed from Xcode is
   * optimised (`DEBUG` off) but signed for development, so it says production
   * while every token it holds is a sandbox token. Apple's answer names the
   * fact -- `BadDeviceToken` -- and this is where it is written down, so the
   * next notification does not have to discover it again.
   *
   * @param room - the room.
   * @param deviceId - the device.
   * @param environment - the Apple that accepted one of its tokens.
   * @returns whether this changed anything.
   */
  setEnvironment(room: string, deviceId: string, environment: ApnsEnvironment): boolean {
    const devices = this.#rooms.get(room)
    const device = devices?.get(deviceId)
    if (devices === undefined || device === undefined) return false
    if (device.environment === environment) return false
    devices.set(deviceId, { ...device, environment })
    return true
  }

  /**
   * Forget one device.
   * @param room - the room.
   * @param deviceId - the device.
   * @returns whether it was there.
   */
  unregister(room: string, deviceId: string): boolean {
    const devices = this.#rooms.get(room)
    if (devices === undefined) return false
    const removed = devices.delete(deviceId)
    if (devices.size === 0) this.#rooms.delete(room)
    return removed
  }

  /**
   * Forget every device holding one token.
   *
   * Used when a push service retires a token: leaving it registered means every
   * future notification pays a round trip to be told the same thing again.
   *
   * @param room - the room.
   * @param token - the retired token.
   * @returns how many records were dropped.
   */
  forgetToken(room: string, token: string): number {
    const devices = this.#rooms.get(room)
    if (devices === undefined) return 0
    let dropped = 0
    for (const [deviceId, device] of [...devices]) {
      if (device.token !== token) continue
      devices.delete(deviceId)
      dropped += 1
    }
    if (devices.size === 0) this.#rooms.delete(room)
    return dropped
  }

  /**
   * Whether Apple already accepted a start for this device recently.
   *
   * @param room - the room.
   * @param deviceId - the device.
   * @param ttlMs - how long a delivered start suppresses another one.
   * @returns whether a start is still outstanding.
   */
  hasLiveActivityStart(room: string, deviceId: string, ttlMs = 10 * 60_000): boolean {
    const roomMarks = this.#startedAt.get(room)
    const at = roomMarks?.get(deviceId)
    if (at === undefined) return false
    if (Date.now() - at <= ttlMs) return true
    roomMarks?.delete(deviceId)
    return false
  }

  /**
   * Remember that Apple accepted a push-to-start for this device.
   *
   * @param room - the room.
   * @param deviceId - the device.
   */
  markLiveActivityStart(room: string, deviceId: string): void {
    let roomMarks = this.#startedAt.get(room)
    if (roomMarks === undefined) {
      roomMarks = new Map()
      this.#startedAt.set(room, roomMarks)
    }
    roomMarks.set(deviceId, Date.now())
  }

  /**
   * Allow the next start again: the card is gone, or the app reported its own.
   *
   * @param room - the room.
   * @param deviceId - the device.
   */
  forgetLiveActivityStart(room: string, deviceId: string): void {
    this.#startedAt.get(room)?.delete(deviceId)
  }

  /**
   * Forget one device's Live Activity token, and nothing else.
   *
   * Apple answers `Unregistered` for an activity token routinely -- every
   * activity that ends mints a token that is then retired -- so this is not a
   * dead phone and must never be treated as one. The device and its alert token
   * stay; only the token that cannot work again is dropped.
   *
   * The token is matched before it is cleared, because an end push can still be
   * in flight when the app registers the next activity's token. A late answer
   * about the old token must not clear the new one, or the first slow `410` would
   * make the relay forget an activity that is still running.
   *
   * @param room - the room.
   * @param deviceId - the device the end push was sent to.
   * @param token - the activity token Apple retired.
   * @returns whether it was still that device's current token.
   */
  clearLiveActivityToken(room: string, deviceId: string, token: string): boolean {
    const devices = this.#rooms.get(room)
    const device = devices?.get(deviceId)
    if (devices === undefined || device === undefined) return false
    const environment = device.environment ?? 'production'
    const current = this.#activityTokenObservations.get(activityTokenKey(device.token, environment))
    const matched = device.liveActivityToken === token || current?.token === token
    this.retireLiveActivityToken(device.token, environment, token)
    return matched
  }

  /**
   * Forget one device's push-to-start token, and nothing else.
   *
   * The same shape as {@link clearLiveActivityToken} and for the same reason: a
   * late `410` about a token the app has already replaced must not clear the
   * newer one, or the first slow answer would make the relay unable to start the
   * next card.
   *
   * @param room - the room.
   * @param deviceId - the device the start was sent to.
   * @param token - the start token Apple retired.
   * @returns whether it was still that device's current token.
   */
  clearLiveActivityStartToken(room: string, deviceId: string, token: string): boolean {
    const devices = this.#rooms.get(room)
    const device = devices?.get(deviceId)
    if (devices === undefined || device === undefined) return false
    if (device.liveActivityStartToken !== token) return false
    devices.set(deviceId, { ...device, liveActivityStartToken: null })
    return true
  }

  /** Whether a room has any devices registered. */
  has(room: string): boolean {
    return this.#rooms.has(room) || this.#activitySnapshots.has(room)
  }

  /**
   * Every device registered for a room.
   * @param room - the room.
   * @returns the devices.
   */
  devices(room: string): PushDevice[] {
    return [...(this.#rooms.get(room)?.values() ?? [])].map((device) => this.#effectiveActivityToken(device))
  }

  #effectiveActivityToken(device: PushDevice): PushDevice {
    if (device.platform !== 'ios') return device
    const observation = this.#activityTokenObservations.get(
      activityTokenKey(device.token, device.environment ?? 'production'),
    )
    return observation === undefined
      ? { ...device, liveActivityTokenObservedAt: device.liveActivityTokenObservedAt ?? 0 }
      : {
          ...device,
          liveActivityToken: observation.token,
          liveActivityTokenObservedAt: observation.observedAt,
        }
  }

  /** How many rooms have at least one device. */
  get roomCount(): number {
    return new Set([...this.#rooms.keys(), ...this.#activitySnapshots.keys()]).size
  }

  /** Total registered devices, for the health endpoint. */
  get deviceCount(): number {
    let total = 0
    for (const devices of this.#rooms.values()) total += devices.size
    return total
  }
}

/**
 * Whether Apple's answer says "not this Apple" rather than "not this token".
 *
 * `BadDeviceToken` is what a token from the other host gets: Apple checks the
 * token against the environment the request names, and a sandbox token sent to
 * production is not a token that Apple knows. It is also what a genuinely
 * malformed token gets, which is why the other host is asked before the token
 * is believed dead -- and why the answer to the second question decides.
 *
 * @param result - what Apple said.
 * @returns whether the other Apple should be asked.
 */
function looksLikeTheOtherApple(result: ApnsResult): boolean {
  return result.status === 400 && result.reason === 'BadDeviceToken'
}

/** One device, and the registry its corrected environment is written to. */
interface AppleOfADevice {
  readonly registry: PushRegistry
  readonly room: string
  readonly device: PushDevice
  readonly log: (message: string) => void
}

/**
 * Send one push to the device's Apple, and to the other Apple if it turns out
 * not to be the device's Apple.
 *
 * Nothing in a token says which of the two Apples minted it, so the app has to
 * say, and the app's answer comes from its build configuration rather than from
 * the signature that produced the token. Those disagree for a Release build
 * installed from Xcode: optimised (`DEBUG` off) and signed for development, so
 * it reports production for a sandbox token. Every push is then refused with
 * `BadDeviceToken`, and the old handling believed Apple and deleted the
 * registration -- the phone went quiet while the computer still reported a
 * card on it, which is how a finished session stayed on the Lock Screen.
 *
 * Asking the other Apple costs one request, and only on the answer that names
 * this exact mistake. A token that is really dead is unregistered on both
 * hosts, so the token is still retired; a token that is really this phone's is
 * accepted, and the environment is remembered so the next send starts there.
 *
 * @param device - the device, the room it is in, and where to record the fix.
 * @param send - one send, in a named environment.
 * @returns what the Apple that knows the token said, or the first answer when
 *   neither does.
 */
async function sendToTheRightApple(
  device: AppleOfADevice,
  send: (environment: ApnsEnvironment) => Promise<ApnsResult>,
): Promise<ApnsResult> {
  const reported = device.device.environment ?? 'production'
  const first = await send(reported)
  if (!looksLikeTheOtherApple(first)) return first
  const other: ApnsEnvironment = reported === 'production' ? 'sandbox' : 'production'
  const second = await send(other)
  // `unregistered` on the second answer is an answer too: it means this Apple
  // did issue the token, and has since retired it. That is a dead token, not a
  // wrong environment.
  if (!second.delivered && !second.unregistered) return first
  if (device.registry.setEnvironment(device.room, device.device.deviceId, other)) {
    device.log(
      `push: ${device.device.deviceId} in room ${device.room} is ${other}, not ${reported} — corrected from Apple's answer`,
    )
  }
  return second
}

/**
 * Deliver one notification to every device in a room.
 *
 * The room's devices are sent to together rather than in sequence. Sequencing
 * looked free -- one `ClientHttp2Session` multiplexes the requests anyway -- but
 * a device Apple cannot reach costs a full request timeout, and a session Apple
 * closed without telling anybody, a wiped phone or a stalled network all produce
 * exactly that: the first such device pushed the plugin's own ten-second client
 * timeout past its limit while the rest were still being sent, so the computer logged
 * a failed notification for one that had in fact gone out. Sending together
 * bounds the wall clock at one request. The fan-out is bounded by
 * {@link MAX_DEVICES_PER_ROOM}, which is what makes `Promise.all` safe here, and
 * the per-device accounting is unchanged: each send reports its own outcome and
 * the tallies are summed.
 *
 * Two services share that fan-out. A room holds iPhones and Androids at once,
 * and a relay configured for only one of them must still deliver to the other:
 * a device whose platform has no client is counted as failed and reported once,
 * rather than being allowed to fail the whole notification -- an operator who
 * has not set up FCM yet would otherwise stop reaching their iPhone the moment
 * an Android phone was paired.
 *
 * A request that says the session ended adds a third, smaller fan-out beside
 * those two: one Live Activity end push per iPhone that has an activity token.
 * It is not filtered by `exceptDeviceIds` and it does not contribute to the
 * alert tallies -- see {@link deliverLiveActivityEnds}.
 *
 * @param options - the registry, the clients and the log.
 * @param room - the room to notify.
 * @param request - what to say.
 * @returns what happened.
 */
export async function deliver(
  options: {
    readonly registry: PushRegistry
    readonly apns: ApnsClient | null
    readonly fcm: FcmClient | null
    readonly log: (message: string) => void
  },
  room: string,
  request: PushRequest,
): Promise<PushOutcome> {
  const enabled = options.apns !== null || options.fcm !== null
  const devices = options.registry.devices(room)
  if (devices.length === 0) return { sent: 0, failed: 0, dropped: 0, enabled }

  const excluded = new Set(request.exceptDeviceIds)
  // Each task adds its own result the moment its send settles, and nothing
  // awaits between reading a counter and writing it -- so the tallies need no
  // more coordination than that, and they are the same three numbers the
  // sequential loop kept.
  const tally = { sent: 0, failed: 0, dropped: 0 }
  /** Devices left behind because their platform has no client. Reported once each. */
  const unrouted = new Map<PushPlatform, number>()
  const androidV1Authorized = (device: PushDevice): boolean =>
    request.androidAllowedDeviceIds === undefined ||
    (request.androidAllowedDeviceIds !== null &&
      request.androidAllowedDeviceIds.includes(device.deviceId))
  const iosAuthorized = (device: PushDevice): boolean =>
    request.iosAllowedDeviceIds === undefined ||
    (request.iosAllowedDeviceIds !== null &&
      request.iosAllowedDeviceIds.includes(device.deviceId))

  /** Deliver the alert to every device the plugin did not exclude. */
  async function deliverAlerts(): Promise<void> {
    // A phone's own settings can switch a kind off, and that is a different
    // question from `excluded`. `exceptDeviceIds` is the computer's belief that
    // this phone's app is on screen, so the alert would be noise in the moment;
    // `mutedKinds` is the operator having asked, in the app, never to receive
    // that kind at all -- approval, question or turn end. It has to be honoured
    // here because iOS draws a banner for a backgrounded app without asking it,
    // and an app that is never asked cannot apply its own switch.
    //
    // Skipped and not counted: the tallies describe what the push service did
    // with a notification it was asked to deliver, and a kind the operator
    // muted was never a delivery that failed or a token to retire. Nothing is
    // logged for the same reason -- the log is for operators diagnosing silence,
    // and this silence was requested.
    //
    // A phone can be registered twice: a reinstall or an account migration
    // mints a new device id while the APNs token still names the same physical
    // phone. `PushRegistry.register` normally folds that pair together, but that
    // is a property of one write path, not of this fan-out -- if both records
    // are here, sending to each puts two identical banners on one Lock Screen.
    // The token is the address that matters, so keep the first record for each
    // and let later ones fall through with no request.
    //
    // Exclusion happens before that choice rather than after it, so an excluded
    // record can never win a token and send in place of the device the plugin
    // meant to reach. A muted record is skipped in the same place for the same
    // reason: it is not sending, so it must not claim the token either.
    const recipients: PushDevice[] = []
    const seenTokens = new Set<string>()
    for (const device of devices) {
      if (excluded.has(device.deviceId) || device.mutedKinds.includes(request.kind)) continue
      if (device.platform === 'android' && !androidV1Authorized(device)) continue
      if (device.platform === 'ios' && !iosAuthorized(device)) continue
      // A Mac Catalyst / Designed-for-iPad / simulator install shares the
      // Mac's notification centre. It is not a mobile alert recipient.
      if (device.platform === 'ios' &&
        (device.deviceClass === 'mac' || device.deviceClass === 'simulator')) continue
      if (seenTokens.has(device.token)) continue
      seenTokens.add(device.token)
      recipients.push(device)
    }
    await Promise.all(
      recipients
        .map(async (device): Promise<void> => {
          // An approval or a question is blocking a turn, and the operator waking
          // up to it late is the same as not being told.
          const urgent =
            request.kind === 'approval' || request.kind === 'question' || request.timeSensitive

          let result: ApnsResult | FcmResult
          if (device.platform === 'android') {
            if (options.fcm === null) {
              unrouted.set('android', (unrouted.get('android') ?? 0) + 1)
              tally.failed += 1
              return
            }
            const androidV1 = device.androidPushVersion === 1
              ? androidAlertMessage(request, device)
              : null
            const message: FcmMessage = androidV1 ?? {
              deviceToken: device.token,
              title: request.title,
              body: request.body,
              collapseId: request.collapseId,
              urgent,
              sessionId: request.sessionId,
              kind: request.kind,
            }
            result = await options.fcm.send(message)
          } else {
            if (options.apns === null) {
              unrouted.set('ios', (unrouted.get('ios') ?? 0) + 1)
              tally.failed += 1
              return
            }
            const apnsClient = options.apns
            const notification = {
              deviceToken: device.token,
              title: request.title,
              body: request.body,
              subtitle: request.subtitle,
              threadId: request.threadId,
              collapseId: request.collapseId,
              urgent,
              sessionId: request.sessionId,
              kind: request.kind,
            } satisfies Omit<ApnsNotification, 'environment'>
            // Each device's own environment, because one room holds phones that
            // disagree about which Apple minted their token -- and the one
            // question the device's own answer can get wrong.
            result = await sendToTheRightApple(
              { registry: options.registry, room, device, log: options.log },
              (environment) => apnsClient.send({ ...notification, environment }),
            )
          }

          if (result.delivered) {
            tally.sent += 1
            return
          }
          if (result.unregistered) {
            tally.dropped += options.registry.forgetToken(room, device.token)
            options.log(
              `push: retired ${device.platform} token for ${device.deviceId} in room ${room} (${result.status} ${result.reason ?? ''})`.trim(),
            )
            return
          }
          tally.failed += 1
          options.log(
            `push: ${device.deviceId} in room ${room} refused (${result.status} ${result.reason ?? 'no reason'})`,
          )
        }),
    )
  }

  /**
   * End the Live Activity on every iPhone that has one.
   *
   * Deliberately **not** filtered by `exceptDeviceIds`. That list means "the
   * app is on screen, so an alert would be noise" -- and the phone in the
   * operator's hand is exactly where a countdown that keeps running is most
   * visible, so an end event there is the least optional of all. Android is not
   * in this fan-out: it has no Live Activity, and its registration drops the
   * field.
   *
   * Nor by `mutedKinds`, and for a reason of the same shape: that list is about
   * the banner, while this is the card the phone already drew. A mute that also
   * stopped the end would leave a turn that finished counting on the Lock Screen
   * with nothing left to reconcile it.
   *
   * A failure here is logged and otherwise forgotten. The tallies describe the
   * alert, and an activity token Apple has retired is not a reason for the computer's
   * notification to be reported as failed after the alert went out.
   */
  async function deliverLiveActivityEnds(): Promise<void> {
    const apnsClient = options.apns
    if (!request.endLiveActivity || apnsClient === null) return
    // Legacy ends clear this room's cached contribution. A v2 end is only a
    // signal to reconcile the authoritative snapshot that was already sent;
    // clearing here could erase a newer turn after a delayed notification.
    if (request.snapshotVersion !== 2 && devices.some((device) => device.liveActivityVersion === 2)) {
      options.registry.clearActivitySnapshots(room)
    }
    await Promise.all(
      devices.map(async (device): Promise<void> => {
        if (device.platform !== 'ios') return
        if (device.liveActivityVersion === 2) {
          const environment = device.environment ?? 'production'
          await options.registry.enqueueActivity(device.token, environment, async () => {
            const registrations = options.registry.devicesForActivityToken(device.token, environment)
            const recipient = registrations.find(({ device: registered }) => registered.liveActivityToken !== null)
              ?? registrations[0]
            if (recipient === undefined) return
            const snapshots = options.registry.activitySnapshotsForDevice(device.token, environment)
            const state = aggregateActivity(snapshots, Date.now(), options.registry.activityRevision())
            const where = {
              registry: options.registry,
              room: recipient.room,
              device: recipient.device,
              log: options.log,
            }
            if (state.totalCount > 0) {
              const token = recipient.device.liveActivityToken
              if (token === null) return
              const update = await sendToTheRightApple(where, (actualEnvironment) =>
                apnsClient.sendLiveActivityUpdate({
                  token,
                  environment: actualEnvironment,
                  rows: [],
                  approvals: [],
                  contentState: state,
                }),
              )
              if (!update.delivered) {
                options.log(`push: kept nonempty aggregate activity but update failed for ${device.deviceId}`)
              }
              return
            }

            const startPending = options.registry.hasLiveActivityStartForToken(device.token, environment)
            options.registry.forgetLiveActivityStartForToken(device.token, environment)
            if (options.registry.hasLiveActivityEndForToken(device.token, environment)) return
            const activityToken = recipient.device.liveActivityToken
            if (activityToken === null && !startPending && recipient.device.liveActivityStartToken === null) return
            options.registry.markLiveActivityEndForToken(device.token, environment)
            let result: ApnsResult
            if (activityToken !== null) {
              result = await sendToTheRightApple(where, (actualEnvironment) =>
                apnsClient.sendLiveActivityEnd({ token: activityToken, environment: actualEnvironment }),
              )
              if (result.delivered) return
              if (result.unregistered) {
                // The address is dead, but the phone may still show a card
                // whose token never reached this relay. Clear it and wake the
                // app below.
                options.registry.clearLiveActivityTokenForGroup(device.token, environment, activityToken)
                options.log(
                  `push: retired aggregate live-activity token for ${device.deviceId} (${result.status} ${result.reason ?? ''})`.trim(),
                )
              } else {
                // Only a delivered end or a 410 for this activity token should
                // suppress later reconciliations. Transient failures must retry.
                options.registry.forgetLiveActivityEndForToken(device.token, environment)
                options.log(`push: aggregate activity end failed for ${device.deviceId} (${result.status})`)
                return
              }
            }
            result = await sendToTheRightApple(where, (actualEnvironment) =>
              apnsClient.sendSilentActivityEnd({
                token: device.token,
                environment: actualEnvironment,
                snapshotVersion: 2,
              }),
            )
            if (!result.delivered) {
              options.registry.forgetLiveActivityEndForToken(device.token, environment)
              options.log(
                `push: aggregate silent end failed for ${device.deviceId} (${result.status} ${result.reason ?? 'no reason'})`,
              )
            }
          })
          return
        }
        // The token-free wake is the only end path for a card started by
        // push-to-start whose activity token has not reached the host yet. It
        // also runs beside an activity-token end rather than instead of it:
        // ending twice is idempotent, and whichever one works wins while the
        // card is on screen.
        options.registry.forgetLiveActivityStart(room, device.deviceId)
        const where = { registry: options.registry, room, device, log: options.log }
        const wake = await sendToTheRightApple(where, (environment) =>
          apnsClient.sendSilentActivityEnd({ token: device.token, environment }),
        )
        if (!wake.delivered) {
          options.log(
            `push: silent live-activity end for ${device.deviceId} in room ${room} failed (${wake.status} ${wake.reason ?? 'no reason'})`,
          )
        }
        const token = device.liveActivityToken
        if (typeof token !== 'string' || token === '') return
        const result = await sendToTheRightApple(where, (environment) =>
          apnsClient.sendLiveActivityEnd({ token, environment }),
        )
        if (result.delivered) {
          options.log(`push: ended live activity for ${device.deviceId} in room ${room}`)
          return
        }
        if (result.unregistered) {
          // Only that activity token: the alert token is a different token, and
          // Apple retiring an activity is not a dead phone. Matching on the token
          // as well keeps a late answer about an old activity from clearing the
          // next one's.
          options.registry.clearLiveActivityToken(room, device.deviceId, token)
          options.log(
            `push: retired live-activity token for ${device.deviceId} in room ${room} (${result.status} ${result.reason ?? ''})`.trim(),
          )
          return
        }
        options.log(
          `push: live-activity end for ${device.deviceId} in room ${room} failed (${result.status} ${result.reason ?? 'no reason'})`,
        )
      }),
    )
  }

  /**
   * Reconcile Android's versioned card without depending on APNs.
   *
   * This is a state fan-out, so neither `exceptDeviceIds` nor `mutedKinds`
   * suppresses it. The idle event says this host has no rows left, which is
   * precisely the fact that must clear a stale Live Update.
   */
  async function deliverAndroidActivityEnd(): Promise<void> {
    if (
      !request.endLiveActivity ||
      options.fcm === null ||
      request.hostId === undefined ||
      request.eventId === undefined ||
      request.sentAt === undefined ||
      request.revision === undefined
    ) return
    const fcm = options.fcm
    const hostId = request.hostId
    const eventId = request.eventId
    const sentAt = request.sentAt
    const revision = request.revision
    const seen = new Set<string>()
    await Promise.all(
      devices.map(async (device): Promise<void> => {
        if (
          device.platform !== 'android' ||
          device.androidPushVersion !== 1 ||
          !androidV1Authorized(device) ||
          seen.has(device.token)
        ) return
        seen.add(device.token)
        const result = await fcm.send(androidActivityMessage(device, {
          hostId,
          eventId: `${eventId}:activity-idle`,
          sentAt,
          revision,
          state: 'idle',
        }))
        if (result.delivered) return
        if (result.unregistered) {
          options.registry.forgetToken(room, device.token)
        }
        options.log(
          `push: android activity end for ${device.deviceId} in room ${room} failed (${result.status} ${result.reason ?? 'no reason'})`,
        )
      }),
    )
  }

  // Both fan-outs run together. An activity token Apple cannot reach costs one
  // request timeout, exactly like a device token can, and sequencing the ends
  // after the alerts would hand the plugin a slow request for work that was
  // already done -- the timeout the parallel fan-out exists to avoid.
  await Promise.all([deliverAlerts(), deliverLiveActivityEnds(), deliverAndroidActivityEnd()])

  // Once per platform per notification, not once per device: a relay that has
  // no FCM credentials and sixteen Android phones must produce one line an
  // operator can act on, not sixteen.
  for (const [platform, count] of unrouted) {
    options.log(
      `push: ${count} ${platform} device(s) in room ${room} and no ${platform === 'android' ? 'FCM service account' : 'APNs key'} configured — nothing was sent to them`,
    )
  }

  return { ...tally, enabled }
}

/**
 * One Live Activity to start or bring up to date, as the plugin described it.
 *
 * The plugin's vocabulary, not the widget's: it names sessions and when the work
 * began, and this module turns that into the payload Apple expects. A start and
 * an update are one request type with a phase rather than two, because they
 * differ only in which token is addressed and which event name the payload
 * carries -- and a card that changes from one to the other between two requests
 * is a race no two-endpoint design would remove.
 *
 * The phase is what the computer *believes*, not what happens: the relay looks
 * at the tokens the app reported and decides. A phone with a reported card gets
 * an update even when a start was asked for (the app starts its own card on the
 * refresh after a prompt, and the plugin cannot see that moment), and a phone
 * whose reported card turns out to be gone gets the start instead -- in the same
 * call, because `410 Unregistered` is the answer to "does this card still
 * exist". That test used to be a fifteen-minute window on the registration,
 * which meant a session that ran longer than that looked like no card at all and
 * the next request created a second one beside the first.
 */
export interface ActivityRequest {
  /** Whether a card has to be created or only changed. */
  readonly phase: 'start' | 'update'
  /** The rows, oldest first: the order the island draws them in. */
  readonly rows: readonly {
    readonly sessionId: string
    readonly title: string
    readonly runningSince: number
    readonly waitingSince?: number
    readonly status?: 'running' | 'waitingApproval' | 'waitingAnswer' | 'offline'
    readonly allowedDeviceIds?: readonly string[]
  }[]
  /**
   * The approvals waiting on the operator, oldest first.
   *
   * Additive: a computer that predates this sends none, and the card simply has
   * nothing to answer. `requestId` is passed through untouched — it is what an
   * answer on the island names, so an id this layer invented would be an answer
   * nobody could match.
   */
  readonly approvals: readonly {
    readonly requestId: string
    readonly sessionId: string
    readonly tool: string
    readonly detail: string
    readonly requestedAt?: number
    readonly requiresDetail?: boolean
    readonly allowedDeviceIds?: readonly string[]
  }[]
  /**
   * Devices whose app is on screen, and which started a card of their own.
   *
   * Unlike the alert fan-out this is not a courtesy: a start sent to a phone that
   * already has one is a second card on that phone's Lock Screen, and only the
   * plugin knows which phone that is.
   */
  readonly exceptDeviceIds: readonly string[]
  /** Host snapshot metadata, present only for v2 publishers. */
  readonly hostId?: string
  readonly hostName?: string
  readonly snapshotVersion?: number
  readonly revision?: number
  readonly sentAt?: number
  /** Stable identity for the Android v1 activity event, across retries. */
  readonly eventId?: string
  /**
   * How long the card stays fresh, in seconds, when this host promises the
   * maintenance heartbeat.
   *
   * Absent on an older desktop: its cards keep the old no-stale behaviour
   * instead of turning offline after three minutes without a heartbeat.
   */
  readonly staleAfter?: number
  /**
   * A repeated authoritative snapshot whose purpose is refreshing iOS's
   * `stale-date`. Android's Live Update skips it so the existing Android
   * mechanism does not gain a 60-second update stream.
   */
  readonly heartbeat?: boolean
}

/** How many rows a card may carry. Mirrors the app's own cap. */
const MAX_ACTIVITY_ROWS = 2

/** How many approvals a card may carry. One is ordinary; two is a batch. */
const MAX_ACTIVITY_APPROVALS = 2
const MAX_V2_ACTIVITY_ITEMS = 32
const MAX_ACTIVITY_ID_LENGTH = 200

/**
 * Narrow an activity body.
 *
 * Rows rather than a payload: the fields are the plugin's, and the encoded shape
 * is {@link buildLiveActivityStartPayload}'s business. A malformed row drops the
 * whole request rather than being repaired, because a card is drawn from all of
 * its rows and half a payload is a card about the wrong sessions.
 *
 * @param value - the decoded JSON body.
 * @returns the request, or `null` when it is unusable.
 */
export function readActivity(value: unknown): ActivityRequest | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const phase = record['phase']
  if (phase !== 'start' && phase !== 'update') return null
  const isV2 = ['hostId', 'hostName', 'snapshotVersion', 'sentAt'].some((key) => key in record)
  let hostId: string | undefined
  let hostName: string | undefined
  let snapshotVersion: number | undefined
  let sentAt: number | undefined
  let eventId: string | undefined
  let staleAfter: number | undefined
  if (isV2) {
    const rawHostId = record['hostId']
    const rawHostName = record['hostName']
    const rawVersion = record['snapshotVersion']
    const rawSentAt = record['sentAt']
    if (typeof rawHostId !== 'string' || rawHostId === '' || rawHostId.length > MAX_ACTIVITY_ID_LENGTH) return null
    if (typeof rawHostName !== 'string') return null
    if (rawVersion !== 2) return null
    if (typeof rawSentAt !== 'number' || !Number.isFinite(rawSentAt) || rawSentAt <= 0) return null
    const rawRevision = record['revision']
    if (rawRevision !== undefined &&
      (!Number.isSafeInteger(rawRevision) || (rawRevision as number) < 0)) return null
    const rawEventId = record['eventId']
    if (rawEventId !== undefined &&
      (typeof rawEventId !== 'string' || rawEventId === '' || rawEventId.length > MAX_ACTIVITY_ID_LENGTH)) {
      return null
    }
    const rawStaleAfter = record['staleAfter']
    if (rawStaleAfter !== undefined &&
      (typeof rawStaleAfter !== 'number' || !Number.isFinite(rawStaleAfter) ||
        rawStaleAfter < 30 || rawStaleAfter > 3_600)) return null
    hostId = rawHostId
    hostName = activityDisplay(rawHostName, 140)
    snapshotVersion = rawVersion as number
    sentAt = rawSentAt
    eventId = rawEventId as string | undefined
    staleAfter = rawStaleAfter as number | undefined
  }
  const raw = record['rows']
  if (!Array.isArray(raw)) return null
  const rows: {
    sessionId: string
    title: string
    runningSince: number
    waitingSince?: number
    status?: 'running' | 'waitingApproval' | 'waitingAnswer' | 'offline'
    allowedDeviceIds?: readonly string[]
  }[] = []
  for (const entry of raw) {
    if (rows.length >= (isV2 ? MAX_V2_ACTIVITY_ITEMS : MAX_ACTIVITY_ROWS)) break
    if (typeof entry !== 'object' || entry === null) return null
    const row = entry as Record<string, unknown>
    const sessionId = row['sessionId']
    const runningSince = row['runningSince']
    const waitingSince = row['waitingSince']
    if (typeof sessionId !== 'string' || sessionId === '') return null
    if (isV2 && sessionId.length > MAX_ACTIVITY_ID_LENGTH) return null
    if (typeof runningSince !== 'number' || !Number.isFinite(runningSince) || runningSince <= 0) {
      return null
    }
    if (waitingSince !== undefined &&
      (typeof waitingSince !== 'number' || !Number.isFinite(waitingSince) || waitingSince <= 0)) return null
    const status = row['status']
    if (
      isV2 && status !== undefined &&
      status !== 'running' && status !== 'waitingApproval' && status !== 'waitingAnswer' && status !== 'offline'
    ) return null
    const allowedDeviceIds = isV2 ? readAllowedDeviceIds(row['allowedDeviceIds']) : undefined
    if (allowedDeviceIds === null) return null
    rows.push({
      sessionId: isV2 ? sessionId : sessionId.slice(0, MAX_ACTIVITY_ID_LENGTH),
      title: typeof row['title'] === 'string'
        ? (isV2 ? activityDisplay(row['title'], 140) : row['title'].slice(0, 140))
        : '',
      runningSince,
      ...(waitingSince === undefined ? {} : { waitingSince }),
      ...(status === undefined ? {} : { status: status as NonNullable<(typeof rows)[number]['status']> }),
      ...(allowedDeviceIds === undefined ? {} : { allowedDeviceIds }),
    })
  }
  const approvals = readApprovals(record['approvals'], isV2)
  if (approvals === null) return null
  // A card with nothing on it is not an update, it is an end -- and that has its
  // own request. Rows alone are the ordinary case; approvals alone happen when a
  // turn is blocked but its engine does not call that "running".
  if (!isV2 && rows.length === 0 && approvals.length === 0) return null
  return {
    phase,
    rows,
    approvals,
    exceptDeviceIds: readExceptDeviceIds(record['exceptDeviceIds']),
    ...(isV2 ? {
      hostId,
      hostName,
      snapshotVersion,
      sentAt,
      ...(typeof record['revision'] === 'number' ? { revision: record['revision'] } : {}),
      ...(eventId === undefined ? {} : { eventId }),
      ...(staleAfter === undefined ? {} : { staleAfter }),
      ...(record['heartbeat'] === true ? { heartbeat: true } : {}),
    } : {}),
  }
}

/**
 * Narrow the optional approvals on an activity body.
 *
 * Absent is the ordinary case for a computer that predates them, and is an empty
 * list rather than a parse failure. A present but malformed approval drops the
 * whole request, for the same reason a malformed row does: the card draws all of
 * them, and an answer button whose id is a truncated string would answer the
 * wrong request — or none.
 *
 * @param value - the `approvals` field, or anything else.
 * @returns the approvals, at most {@link MAX_ACTIVITY_APPROVALS}.
 */
function readApprovals(value: unknown, isV2 = false): ActivityRequest['approvals'] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return isV2 ? null : []
  const approvals: {
    requestId: string
    sessionId: string
    tool: string
    detail: string
    allowedDeviceIds?: readonly string[]
  }[] = []
  for (const entry of value) {
    if (approvals.length >= (isV2 ? MAX_V2_ACTIVITY_ITEMS : MAX_ACTIVITY_APPROVALS)) break
    if (typeof entry !== 'object' || entry === null) {
      if (isV2) return null
      continue
    }
    const approval = entry as Record<string, unknown>
    const requestId = approval['requestId']
    if (typeof requestId !== 'string' || requestId === '') {
      if (isV2) return null
      continue
    }
    const sessionId = approval['sessionId']
    if (isV2 && (
      requestId.length > MAX_ACTIVITY_ID_LENGTH ||
      typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_ACTIVITY_ID_LENGTH
    )) return null
    const requestedAt = approval['requestedAt']
    if (isV2 && requestedAt !== undefined &&
      (typeof requestedAt !== 'number' || !Number.isFinite(requestedAt) || requestedAt <= 0)) return null
    const allowedDeviceIds = isV2 ? readAllowedDeviceIds(approval['allowedDeviceIds']) : undefined
    if (allowedDeviceIds === null) return null
    approvals.push({
      requestId: isV2 ? requestId : requestId.slice(0, MAX_ACTIVITY_ID_LENGTH),
      sessionId: typeof sessionId === 'string'
        ? (isV2 ? sessionId : sessionId.slice(0, MAX_ACTIVITY_ID_LENGTH))
        : '',
      tool: typeof approval['tool'] === 'string'
        ? (isV2 ? approval['tool'] : approval['tool'].slice(0, 120))
        : '',
      detail: typeof approval['detail'] === 'string'
        ? (isV2 ? approval['detail'] : approval['detail'].slice(0, 400))
        : '',
      ...(typeof requestedAt === 'number' ? { requestedAt } : {}),
      ...(approval['requiresDetail'] === true ? { requiresDetail: true } : {}),
      ...(allowedDeviceIds === undefined ? {} : { allowedDeviceIds }),
    })
  }
  return approvals
}

/**
 * Start a Live Activity on every iPhone in a room that has none, or update the
 * ones that have one.
 *
 * Fan-out is bounded by the room's device limit and runs together, for the reason
 * {@link deliver} does: one phone Apple cannot reach costs a full request
 * timeout, and a card for a session that began a minute ago is worth more than a
 * perfect tally.
 *
 * An `Unregistered` answer clears only the token that produced it. For a start
 * that is the push-to-start token, and clearing it is the opposite of the
 * activity token's case: the install can obtain another one on its next launch,
 * and the relay must stop addressing a token Apple has retired rather than pay a
 * round trip every session.
 *
 * A push-to-start token does not reveal the resulting activity token. Once the
 * app reports that activity token, ends address the card directly. Until then,
 * the relay can ask the app to end it with a silent wake to the install's alert
 * token; the start token itself is never an end token.
 *
 * @param options - the registry and the APNs client.
 * @param room - the room the credential derives.
 * @param request - which rows, and whether they are a start or an update.
 * @returns the same tallies a notification reports.
 */
export async function deliverActivity(
  options: {
    readonly registry: PushRegistry
    readonly apns: ApnsClient | null
    readonly fcm?: FcmClient | null
    readonly log: (message: string) => void
  },
  room: string,
  request: ActivityRequest,
): Promise<PushOutcome> {
  const enabled = options.apns !== null || (options.fcm ?? null) !== null
  const apns = options.apns
  let snapshotAccepted = false
  if (
    request.hostId !== undefined &&
    request.hostName !== undefined &&
    request.snapshotVersion !== undefined &&
    request.sentAt !== undefined
  ) {
    snapshotAccepted = options.registry.setActivitySnapshot(
      room,
      {
        hostId: request.hostId,
        hostName: request.hostName,
        // readActivity already bounds v2 snapshots to MAX_V2_ACTIVITY_ITEMS.
        // Keep the complete validated host snapshot for later aggregation;
        // legacy APNs payloads remain independently limited to two below.
        rows: request.rows,
        approvals: request.approvals,
      },
      request.revision,
      request.sentAt,
    )
  }
  const devices = options.registry.devices(room)
  if (devices.length === 0) {
    return { sent: 0, failed: 0, dropped: 0, enabled }
  }

  const excluded = new Set(request.exceptDeviceIds)
  const tally = { sent: 0, failed: 0, dropped: 0 }

  const fcm = options.fcm ?? null
  if (
    fcm !== null &&
    request.heartbeat !== true &&
    snapshotAccepted &&
    request.hostId !== undefined &&
    request.sentAt !== undefined &&
    request.revision !== undefined &&
    request.eventId !== undefined
  ) {
    const hostId = request.hostId
    const eventId = request.eventId
    const sentAt = request.sentAt
    const revision = request.revision
    const seenTokens = new Set<string>()
    await Promise.all(
      devices.map(async (device): Promise<void> => {
        if (
          device.platform !== 'android' ||
          device.androidPushVersion !== 1 ||
          excluded.has(device.deviceId) ||
          seenTokens.has(device.token)
        ) return
        seenTokens.add(device.token)
        const snapshot = options.registry.activitySnapshotForAndroid(room, device.deviceId)
        if (snapshot === undefined) return
        const row = snapshot.rows[0]
        const approval = snapshot.approvals[0]
        const isActive = row !== undefined || approval !== undefined
        const result = await fcm.send(androidActivityMessage(device, {
          hostId,
          eventId,
          sentAt,
          revision,
          state: isActive ? 'active' : 'idle',
          ...(row === undefined ? {} : {
            sessionId: row.sessionId,
            ...(row.title === '' ? {} : { title: row.title }),
            startedAt: row.runningSince,
          }),
          ...(row !== undefined || approval === undefined ? {} : {
            sessionId: approval.sessionId,
          }),
        }))
        if (result.delivered) {
          tally.sent += 1
          return
        }
        if (result.unregistered) {
          tally.dropped += options.registry.forgetToken(room, device.token)
          return
        }
        tally.failed += 1
        options.log(
          `push: android activity for ${device.deviceId} in room ${room} failed (${result.status} ${result.reason ?? 'no reason'})`,
        )
      }),
    )
  }

  if (apns === null) return { ...tally, enabled }

  await Promise.all(
    devices.map(async (device): Promise<void> => {
      // Android has no Live Activity, and a phone whose app is looking at the
      // app is drawing a card from its own state. A Mac/simulator registration
      // has no Dynamic Island and is skipped for the same reason.
      if (device.platform !== 'ios' || excluded.has(device.deviceId) ||
        device.deviceClass === 'mac' || device.deviceClass === 'simulator') return
      // A heartbeat is a v2 stale-date refresh only; an older card gets its
      // real updates and ends through the existing paths.
      if (request.heartbeat === true && device.liveActivityVersion !== 2) return
      const groupHasV2 = options.registry
        .devicesForActivityToken(device.token, device.environment ?? 'production')
        .some(({ device: member }) => member.liveActivityVersion === 2)
      if (device.liveActivityVersion === 2 || groupHasV2) {
        const result = await deliverAggregatedActivity({ ...options, apns }, room, device, request)
        tally.sent += result.sent
        tally.failed += result.failed
        tally.dropped += result.dropped
        return
      }
      const where = { registry: options.registry, room, device, log: options.log }

      // A reported card is where this event goes, whatever its age. "Is there a
      // card" is Apple's answer -- `410 Unregistered` when it has ended -- and
      // not a clock's: a session that runs for fifteen minutes used to make the
      // relay decide the card was gone, and the next request then created a
      // second one beside the first.
      const reported = device.liveActivityToken
      if (reported !== null) {
        const result = await sendToTheRightApple(where, (environment) =>
          apns.sendLiveActivityUpdate({
            token: reported,
            environment,
            rows: request.rows.slice(0, 2),
            approvals: request.approvals.slice(0, 2),
          }),
        )
        if (result.delivered) {
          tally.sent += 1
          return
        }
        if (!result.unregistered) {
          tally.failed += 1
          options.log(
            `push: live-activity update for ${device.deviceId} in room ${room} failed (${result.status} ${result.reason ?? 'no reason'})`,
          )
          return
        }
        // The card this token addressed is gone, and only the token is retired:
        // the device and its alert token stay, because an activity that ends
        // mints a token that is then retired, routinely.
        options.registry.clearLiveActivityToken(room, device.deviceId, reported)
        tally.dropped += 1
        options.log(
          `push: retired live-activity token for ${device.deviceId} in room ${room} (${result.status} ${result.reason ?? ''})`.trim(),
        )
        // An update had nothing else to try; the next publish asks for a start
        // and this phone has no reported card any more, so it will get one.
        if (request.phase !== 'start') return
        // A start still has the push-to-start token, and the card it wanted to
        // update is gone -- so create it rather than lose the event.
      } else if (request.phase !== 'start') {
        // Nothing to update and nothing to create: an update for a phone with no
        // card is the next publish's start, not this one's.
        return
      }

      // One accepted start is the card. Until the app reports that card's
      // activity token, every later `activity` request is addressed to a token
      // this registry does not have yet; sending another start is how two
      // identical islands appeared after a reconnect or a push re-registration.
      if (options.registry.hasLiveActivityStart(room, device.deviceId)) {
        options.log(`push: suppressed duplicate live-activity start for ${device.deviceId} in room ${room}`)
        tally.sent += 1
        return
      }
      const startToken = device.liveActivityStartToken
      if (startToken === null) return
      const result = await sendToTheRightApple(where, (environment) =>
        apns.sendLiveActivityStart({
          token: startToken,
          environment,
          rows: request.rows.slice(0, 2),
          approvals: request.approvals.slice(0, 2),
          alert: {
            title: 'DSH-Mizar',
            body: request.rows[0]?.title ?? '',
          },
        }),
      )
      if (result.delivered) {
        options.registry.markLiveActivityStart(room, device.deviceId)
        tally.sent += 1
        return
      }
      if (result.unregistered) {
        // Only the token that was refused: the registry matches on it, so a late
        // answer about an older token cannot clear a newer one. A start token is
        // the opposite case from an activity one -- the install can obtain
        // another on its next launch -- so it is dropped rather than retried.
        options.registry.clearLiveActivityStartToken(room, device.deviceId, startToken)
        tally.dropped += 1
        options.log(
          `push: retired live-activity start token for ${device.deviceId} in room ${room} (${result.status} ${result.reason ?? ''})`.trim(),
        )
        return
      }
      tally.failed += 1
      options.log(
        `push: live-activity start for ${device.deviceId} in room ${room} failed (${result.status} ${result.reason ?? 'no reason'})`,
      )
    }),
  )

  return { ...tally, enabled }
}

/** Publish the current authorized multi-room state to one v2 phone. */
async function deliverAggregatedActivity(
  options: {
    readonly registry: PushRegistry
    readonly apns: ApnsClient
    readonly log: (message: string) => void
  },
  room: string,
  device: PushDevice,
  request: ActivityRequest,
): Promise<{ readonly sent: number; readonly failed: number; readonly dropped: number }> {
  const environment = device.environment ?? 'production'
  return await options.registry.enqueueActivity(device.token, environment, async () => {
    const registrations = options.registry.devicesForActivityToken(device.token, environment)
    const recipient = [...registrations].sort((a, b) => {
      const tokenDifference = Number(b.device.liveActivityToken !== null) - Number(a.device.liveActivityToken !== null)
      return tokenDifference || b.device.registeredAt - a.device.registeredAt
    })[0]
    if (recipient === undefined) return { sent: 0, failed: 0, dropped: 0 }

    const snapshots = options.registry.activitySnapshotsForDevice(device.token, environment)
    if (snapshots.length === 0) return { sent: 0, failed: 0, dropped: 0 }
    const contentState: AggregatedActivityContentState = aggregateActivity(
      snapshots,
      Date.now(),
      options.registry.activityRevision(),
    )
    const where = {
      registry: options.registry,
      room: recipient.room,
      device: recipient.device,
      log: options.log,
    }
    const activityToken = recipient.device.liveActivityToken
    if (contentState.totalCount === 0) {
      const startWasPending = options.registry.hasLiveActivityStartForToken(device.token, environment)
      options.registry.forgetLiveActivityStartForToken(device.token, environment)
      if (options.registry.hasLiveActivityEndForToken(device.token, environment)) {
        return { sent: 0, failed: 0, dropped: 0 }
      }
      if (activityToken === null && !startWasPending && recipient.device.liveActivityStartToken === null) {
        return { sent: 0, failed: 0, dropped: 0 }
      }
      options.registry.markLiveActivityEndForToken(device.token, environment)
      let result: ApnsResult
      if (activityToken !== null) {
        result = await sendToTheRightApple(where, (actualEnvironment) =>
          options.apns.sendLiveActivityEnd({ token: activityToken, environment: actualEnvironment }),
        )
        if (result.delivered) return { sent: 1, failed: 0, dropped: 0 }
        if (result.unregistered) {
          // Apple no longer knows this card, but that is not proof the phone
          // has none: a push-to-start card whose activity token never reached
          // this relay is exactly the case the silent wake exists for. Clear
          // the dead address and fall through to the wake.
          options.registry.clearLiveActivityTokenForGroup(device.token, environment, activityToken)
          options.log(
            `push: retired aggregate live-activity token for ${recipient.device.deviceId} (${result.status} ${result.reason ?? ''})`.trim(),
          )
        } else {
          options.registry.forgetLiveActivityEndForToken(device.token, environment)
          options.log(
            `push: empty aggregate live-activity end for ${device.deviceId} failed (${result.status} ${result.reason ?? 'no reason'})`,
          )
          return { sent: 0, failed: 1, dropped: 0 }
        }
      }
      result = await sendToTheRightApple(where, (actualEnvironment) =>
        options.apns.sendSilentActivityEnd({
          token: device.token,
          environment: actualEnvironment,
          snapshotVersion: 2,
        }),
      )
      if (result.delivered) return { sent: 1, failed: 0, dropped: 0 }
      options.registry.forgetLiveActivityEndForToken(device.token, environment)
      options.log(
        `push: empty aggregate silent end for ${device.deviceId} failed (${result.status} ${result.reason ?? 'no reason'})`,
      )
      return { sent: 0, failed: 1, dropped: 0 }
    }

    // A heartbeat only refreshes an existing card. It must never create one
    // after the operator swiped it away or Apple retired its token.
    if (activityToken === null && request.heartbeat === true) {
      return { sent: 0, failed: 0, dropped: 0 }
    }

    if (activityToken !== null) {
      const result = await sendToTheRightApple(where, (actualEnvironment) =>
        options.apns.sendLiveActivityUpdate({
          token: activityToken,
          environment: actualEnvironment,
          rows: request.rows,
          approvals: request.approvals,
          contentState,
          ...(request.staleAfter === undefined ? {} : { staleAfter: request.staleAfter }),
          // A heartbeat repeats the card that is already up; it must not spend
          // the priority-10 ActivityKit budget a real state change needs.
          ...(request.heartbeat === true ? { priority: 5 as const } : {}),
        }),
      )
      if (result.delivered) return { sent: 1, failed: 0, dropped: 0 }
      if (!result.unregistered) {
        options.log(
          `push: aggregate live-activity update for ${recipient.device.deviceId} failed (${result.status} ${result.reason ?? 'no reason'})`,
        )
        return { sent: 0, failed: 1, dropped: 0 }
      }
      options.registry.clearLiveActivityTokenForGroup(device.token, environment, activityToken)
      options.log(
        `push: retired aggregate live-activity token for ${recipient.device.deviceId} (${result.status} ${result.reason ?? ''})`.trim(),
      )
      if (request.heartbeat === true) return { sent: 0, failed: 0, dropped: 1 }
      if (request.phase !== 'start') return { sent: 0, failed: 0, dropped: 1 }
    } else if (request.phase !== 'start') {
      return { sent: 0, failed: 0, dropped: 0 }
    }

    if (options.registry.hasLiveActivityStartForToken(device.token, environment)) {
      options.log(`push: suppressed duplicate aggregate live-activity start for ${device.deviceId}`)
      return { sent: 1, failed: 0, dropped: 0 }
    }
    const startRegistration = registrations.find(({ device: registered }) => registered.liveActivityStartToken !== null)
    if (startRegistration === undefined) return { sent: 0, failed: 0, dropped: 0 }
    const startToken = startRegistration?.device.liveActivityStartToken
    if (startToken === undefined || startToken === null) return { sent: 0, failed: 0, dropped: 0 }
    const startWhere = {
      registry: options.registry,
      room: startRegistration.room,
      device: startRegistration.device,
      log: options.log,
    }
    const result = await sendToTheRightApple(startWhere, (actualEnvironment) =>
      options.apns.sendLiveActivityStart({
        token: startToken,
        environment: actualEnvironment,
        rows: request.rows,
        approvals: request.approvals,
        contentState,
        ...(request.staleAfter === undefined ? {} : { staleAfter: request.staleAfter }),
        alert: { title: 'DSH-Mizar', body: contentState.rows[0]?.title ?? '' },
      }),
    )
    if (result.delivered) {
      options.registry.markLiveActivityStartForToken(device.token, environment)
      return { sent: 1, failed: 0, dropped: 0 }
    }
    if (result.unregistered) {
      options.registry.clearLiveActivityStartToken(startRegistration.room, startRegistration.device.deviceId, startToken)
      options.log(
        `push: retired aggregate live-activity start token for ${device.deviceId} (${result.status} ${result.reason ?? ''})`.trim(),
      )
      return { sent: 0, failed: 0, dropped: 1 }
    }
    options.log(
      `push: aggregate live-activity start for ${device.deviceId} failed (${result.status} ${result.reason ?? 'no reason'})`,
    )
    return { sent: 0, failed: 1, dropped: 0 }
  })
}

/** Repaint a known card when its source tunnel becomes unavailable. */
export async function deliverActivityPresence(
  options: { readonly registry: PushRegistry; readonly apns: ApnsClient | null; readonly log: (message: string) => void },
  room: string,
): Promise<void> {
  if (options.apns === null) return
  const request: ActivityRequest = { phase: 'update', rows: [], approvals: [], exceptDeviceIds: [] }
  await Promise.all(options.registry.devices(room).filter((device) =>
    device.platform === 'ios' &&
    device.liveActivityVersion === 2 &&
    device.deviceClass !== 'mac' &&
    device.deviceClass !== 'simulator',
  ).map((device) => deliverAggregatedActivity(options as { registry: PushRegistry; apns: ApnsClient; log: (message: string) => void }, room, device, request)))
}
