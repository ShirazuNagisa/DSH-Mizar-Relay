/**
 * The offline stash: a persistent mailbox of ciphertext, and nothing else.
 *
 * The relay has been stateless apart from account/traffic JSON. This is the one
 * piece of state that holds conversation data, so it is deliberately written as
 * a *dumb* tube: the relay never parses an envelope, never learns a session's
 * text, and only ever answers "how many bytes for this room/device". The phone
 * and the computer share a key the relay never sees.
 *
 * Storage is files rather than a database because the deployment is one process
 * and a few dozen rooms, the only runtime dependency is `ws`, and the supported
 * floor is Node 20 -- where `node:sqlite` does not exist and adding a native
 * module would turn a `git pull && systemctl restart` into a build problem.
 *
 * Layout (all under `<dataDir>/stash/`):
 *
 *   <room>/<deviceId>/<bundleId>.json   metadata: sessionId, bundleId, createdAt, expiresAt, bytes
 *   <room>/<deviceId>/<bundleId>.bin    the envelope, byte for byte
 *   <room>/<deviceId>/cred              the stash credential advertised by the computer
 *
 * A bundle is written with "temp file + rename", and the `.json` is renamed
 * last: a crash therefore leaves either a complete bundle or an orphan `.bin`,
 * which the next scan deletes. Readers see whole files.
 *
 * Eviction is oldest-first, with one exception that the design depends on: every
 * session keeps its newest bundle even when the device is over its byte cap,
 * because a mailbox that silently drops the only copy of the newest turn is
 * indistinguishable from not having a mailbox.
 *
 * @module dsh-mizar-relay/stash/store
 */
import { open, mkdir, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { MutationQueue, writeJsonAtomic } from '../accounts/state.js'
import { secretsEqual } from '../room.js'

/** One envelope may not exceed this. A journal is capped at 256 KiB by the desktop. */
export const STASH_MAX_BUNDLE_BYTES = 512 * 1024

/** Bundles kept per (device, session). Covers "several turns in a row". */
export const STASH_MAX_BUNDLES_PER_SESSION = 8

/** Total bytes kept per device. */
export const STASH_MAX_DEVICE_BYTES = 100 * 1024 * 1024

/** How long a bundle survives. */
export const STASH_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** PULL returns at most this many bundles in one answer. */
export const STASH_PULL_MAX_BUNDLES = 32

/** PULL returns at most this many bytes in one answer. */
export const STASH_PULL_MAX_BYTES = 2 * 1024 * 1024

/** The five metadata fields written next to every `.bin`. */
export interface StashMeta {
  readonly sessionId: string
  readonly bundleId: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly bytes: number
}

/** A bundle together with the bytes on disk. */
export interface StashBundle extends StashMeta {
  readonly envelope: Buffer
}

/** What `/status` answers. */
export interface StashStatus {
  readonly count: number
  readonly bytes: number
  /** `createdAt` of the oldest live bundle, or `null` when there is none. */
  readonly oldest: number | null
}

/** One PUT, already validated by the HTTP layer. */
export interface StashPutInput {
  readonly room: string
  readonly deviceId: string
  readonly sessionId: string
  readonly bundleId: string
  readonly createdAt: number
  readonly cred: string
  readonly envelope: Buffer
}

/** How much one store mutation removed, for the caller's log line. */
export interface StashSweepResult {
  readonly expired: number
  readonly evicted: number
}

/** Injectable clock and logger, so tests can move time without sleeping. */
export interface StashStoreOptions {
  /** The relay's data directory; the mailbox lives in `<dataDir>/stash`. */
  readonly dataDir: string
  readonly now?: () => number
  readonly log?: (message: string) => void
}

/** One device's live index. */
interface DeviceEntry {
  cred: string
  readonly bundles: Map<string, StashMeta>
  bytes: number
}

/**
 * Make one file appear atomically.
 *
 * Same-directory temp file so `rename` is a same-filesystem move, and `sync`
 * before it so a power loss does not leave a renamed-but-empty file. The path is
 * created private because everything here is user ciphertext.
 *
 * @param path - the destination.
 * @param data - the bytes.
 */
async function writeFileAtomic(path: string, data: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = join(
    dirname(path),
    `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  )
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

/** Whether a value is one of the five fields the metadata file must carry. */
function isStashMeta(value: unknown): value is StashMeta {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record['sessionId'] === 'string' &&
    record['sessionId'] !== '' &&
    typeof record['bundleId'] === 'string' &&
    record['bundleId'] !== '' &&
    typeof record['createdAt'] === 'number' &&
    Number.isFinite(record['createdAt']) &&
    typeof record['expiresAt'] === 'number' &&
    Number.isFinite(record['expiresAt']) &&
    typeof record['bytes'] === 'number' &&
    Number.isFinite(record['bytes']) &&
    record['bytes'] >= 0
  )
}

/** Whether a directory name can be used verbatim as a room. */
function isRoomName(name: string): boolean {
  return /^[0-9A-Z]{12}$/.test(name)
}

/** Whether a directory name can be used verbatim as a device id. */
function isDeviceName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name)
}

/** Order two bundles oldest-first, deterministically. */
function byAge(a: StashMeta, b: StashMeta): number {
  return a.createdAt - b.createdAt || a.bundleId.localeCompare(b.bundleId)
}

/**
 * The mailbox.
 *
 * Every public method goes through one {@link MutationQueue}, so a PUT's
 * read-index / write-files / evict sequence cannot interleave with another
 * PUT's and leave the index disagreeing with the disk. The queue is also why a
 * failed write does not poison later ones.
 */
export class StashStore {
  readonly #root: string
  readonly #now: () => number
  readonly #log: (message: string) => void
  readonly #queue = new MutationQueue()
  /** room -> deviceId -> live bundles. Rebuilt from disk at start-up. */
  readonly #rooms = new Map<string, Map<string, DeviceEntry>>()

  private constructor(options: StashStoreOptions) {
    this.#root = join(options.dataDir, 'stash')
    this.#now = options.now ?? Date.now
    this.#log = options.log ?? (() => undefined)
  }

  /**
   * Open (and scan) the mailbox.
   *
   * @param options - data directory, clock and logger.
   * @returns the store, with its in-memory index already built.
   */
  static async open(options: StashStoreOptions): Promise<StashStore> {
    const store = new StashStore(options)
    // Deliberately no eager `mkdir`: a relay that never receives a PUT should
    // not create an empty directory, and a deployment whose data directory is
    // read-only should lose the mailbox at the first PUT, not at start-up.
    await store.#load()
    return store
  }

  /** The data directory holding the mailbox. */
  get root(): string {
    return this.#root
  }

  /**
   * Aggregate bundle count and bytes across every room, for `/healthz`.
   *
   * Reads the in-memory index only; no room ids or device ids are exposed.
   */
  totals(): { count: number; bytes: number } {
    let count = 0
    let bytes = 0
    for (const devices of this.#rooms.values()) {
      for (const device of devices.values()) {
        count += device.bundles.size
        bytes += device.bytes
      }
    }
    return { count, bytes }
  }

  /**
   * Rebuild the index from disk.
   *
   * Only metadata is read; the envelope's length already lives in the metadata,
   * so a restart with tens of thousands of bundles does not read the payloads.
   * A `.json` without its `.bin` is a crash between the two renames and is
   * removed; the reverse (an orphan `.bin`) is removed by {@link sweep}.
   */
  async #load(): Promise<void> {
    let rooms: string[]
    try {
      rooms = await readdir(this.#root)
    } catch {
      return
    }
    let broken = 0
    for (const room of rooms.sort()) {
      if (!isRoomName(room)) continue
      const roomDir = join(this.#root, room)
      let devices: string[]
      try {
        devices = await readdir(roomDir)
      } catch {
        continue
      }
      for (const deviceId of devices.sort()) {
        if (!isDeviceName(deviceId)) continue
        const deviceDir = join(roomDir, deviceId)
        let files: string[]
        try {
          files = await readdir(deviceDir)
        } catch {
          continue
        }
        const device: DeviceEntry = { cred: '', bundles: new Map(), bytes: 0 }
        try {
          device.cred = (await readFile(join(deviceDir, 'cred'), 'utf8')).trim()
        } catch {
          // A device that has never had a PUT has no credential yet.
        }
        const binaries = new Set(files.filter((name) => name.endsWith('.bin')))
        for (const name of files) {
          if (!name.endsWith('.json')) continue
          const bundleId = name.slice(0, -'.json'.length)
          const bin = `${bundleId}.bin`
          if (!binaries.has(bin)) {
            await unlink(join(deviceDir, name)).catch(() => undefined)
            broken += 1
            continue
          }
          let meta: unknown
          try {
            meta = JSON.parse(await readFile(join(deviceDir, name), 'utf8'))
          } catch {
            await unlink(join(deviceDir, name)).catch(() => undefined)
            await unlink(join(deviceDir, bin)).catch(() => undefined)
            broken += 1
            continue
          }
          if (!isStashMeta(meta) || meta.bundleId !== bundleId) {
            await unlink(join(deviceDir, name)).catch(() => undefined)
            await unlink(join(deviceDir, bin)).catch(() => undefined)
            broken += 1
            continue
          }
          device.bundles.set(bundleId, meta)
          device.bytes += meta.bytes
        }
        // A device with only orphan `.bin` files is kept in the index so the
        // sweep can reclaim them; it has no credential, so no client can see it.
        if (device.bundles.size > 0 || device.cred !== '' || files.some((name) => name.endsWith('.bin'))) {
          this.#deviceMap(room, true)?.set(deviceId, device)
        }
      }
    }
    if (broken > 0) this.#log(`stash: ignored ${broken} incomplete bundle(s) at start-up`)
  }

  /** The devices of a room, created on demand when `create` is true. */
  #deviceMap(room: string, create: boolean): Map<string, DeviceEntry> | undefined {
    let devices = this.#rooms.get(room)
    if (devices === undefined && create) {
      devices = new Map()
      this.#rooms.set(room, devices)
    }
    return devices
  }

  /** The device entry, created on demand when `create` is true. */
  #device(room: string, deviceId: string, create: boolean): DeviceEntry | undefined {
    const devices = this.#deviceMap(room, create)
    if (devices === undefined) return undefined
    let device = devices.get(deviceId)
    if (device === undefined && create) {
      device = { cred: '', bundles: new Map(), bytes: 0 }
      devices.set(deviceId, device)
    }
    return device
  }

  /** Find the device a credential belongs to, if any. */
  #deviceByCred(room: string, cred: string): { deviceId: string; device: DeviceEntry } | undefined {
    const devices = this.#rooms.get(room)
    if (devices === undefined) return undefined
    for (const [deviceId, device] of devices) {
      if (device.cred !== '' && secretsEqual(device.cred, cred)) return { deviceId, device }
    }
    return undefined
  }

  /** Both file paths of one bundle. */
  #paths(room: string, deviceId: string, bundleId: string): { json: string; bin: string } {
    const dir = join(this.#root, room, deviceId)
    return { json: join(dir, `${bundleId}.json`), bin: join(dir, `${bundleId}.bin`) }
  }

  /** Remove one bundle from the index and from disk. */
  async #drop(room: string, deviceId: string, device: DeviceEntry, meta: StashMeta): Promise<void> {
    const paths = this.#paths(room, deviceId, meta.bundleId)
    await unlink(paths.bin).catch(() => undefined)
    await unlink(paths.json).catch(() => undefined)
    device.bundles.delete(meta.bundleId)
    device.bytes = Math.max(0, device.bytes - meta.bytes)
  }

  /** Drop every expired bundle of one device. */
  async #pruneExpired(room: string, deviceId: string, device: DeviceEntry): Promise<number> {
    const now = this.#now()
    let removed = 0
    for (const meta of [...device.bundles.values()]) {
      if (meta.expiresAt > now) continue
      await this.#drop(room, deviceId, device, meta)
      removed += 1
    }
    return removed
  }

  /** Keep only the newest {@link STASH_MAX_BUNDLES_PER_SESSION} of one session. */
  async #capSession(room: string, deviceId: string, device: DeviceEntry, sessionId: string): Promise<number> {
    const same = [...device.bundles.values()]
      .filter((meta) => meta.sessionId === sessionId)
      .sort(byAge)
    const excess = same.length - STASH_MAX_BUNDLES_PER_SESSION
    let removed = 0
    for (let index = 0; index < excess; index += 1) {
      const meta = same[index]
      if (meta === undefined) break
      await this.#drop(room, deviceId, device, meta)
      removed += 1
    }
    return removed
  }

  /**
   * Enforce the per-device byte cap by dropping the oldest bundles.
   *
   * The newest bundle of every session is excluded: it is the copy a phone
   * actually needs, and the cap is a disk-pressure guard, not permission to
   * delete the one useful letter.
   */
  async #capDevice(room: string, deviceId: string, device: DeviceEntry): Promise<number> {
    if (device.bytes <= STASH_MAX_DEVICE_BYTES) return 0
    const newest = new Map<string, StashMeta>()
    for (const meta of device.bundles.values()) {
      const current = newest.get(meta.sessionId)
      if (current === undefined || byAge(current, meta) < 0) newest.set(meta.sessionId, meta)
    }
    let removed = 0
    while (device.bytes > STASH_MAX_DEVICE_BYTES) {
      let oldest: StashMeta | undefined
      for (const meta of device.bundles.values()) {
        if (newest.get(meta.sessionId)?.bundleId === meta.bundleId) continue
        if (oldest === undefined || byAge(meta, oldest) < 0) oldest = meta
      }
      if (oldest === undefined) break
      await this.#drop(room, deviceId, device, oldest)
      removed += 1
    }
    return removed
  }

  /**
   * Store one envelope.
   *
   * The credential is upserted here rather than through a separate endpoint: a
   * PUT is only possible with the tunnel credential, so the computer that owns
   * the room is the only party that can (re)bind a device's credential. A
   * re-pair overwrites it, which is exactly what makes the old phone's copy
   * stop matching.
   *
   * @param input - the validated PUT.
   * @returns how many bundles the insert displaced.
   */
  async put(input: StashPutInput): Promise<StashSweepResult> {
    return this.#queue.run(async () => {
      const device = this.#device(input.room, input.deviceId, true)
      if (device === undefined) return { expired: 0, evicted: 0 }
      const expired = await this.#pruneExpired(input.room, input.deviceId, device)

      // Replacing the same id is legal and costs no extra slot.
      const previous = device.bundles.get(input.bundleId)
      if (previous !== undefined) {
        await this.#drop(input.room, input.deviceId, device, previous)
      }

      const meta: StashMeta = {
        sessionId: input.sessionId,
        bundleId: input.bundleId,
        createdAt: input.createdAt,
        expiresAt: input.createdAt + STASH_TTL_MS,
        bytes: input.envelope.length,
      }
      // The credential first: if this is a re-pair, the new phone must be the
      // one that can read the letter, and a crash before the bundle exists is
      // harmless. Then the envelope, then the metadata as the commit mark.
      if (device.cred !== input.cred) {
        await writeFileAtomic(
          join(this.#root, input.room, input.deviceId, 'cred'),
          Buffer.from(`${input.cred}\n`, 'utf8'),
        )
        device.cred = input.cred
      }
      const paths = this.#paths(input.room, input.deviceId, input.bundleId)
      await writeFileAtomic(paths.bin, input.envelope)
      await writeJsonAtomic(paths.json, meta)

      device.bundles.set(input.bundleId, meta)
      device.bytes += meta.bytes

      // A client may retry an old bundle; do not let a createdAt that is already
      // past its TTL buy seven more days.
      const lateExpired = await this.#pruneExpired(input.room, input.deviceId, device)
      const evicted =
        (await this.#capSession(input.room, input.deviceId, device, input.sessionId)) +
        (await this.#capDevice(input.room, input.deviceId, device))
      return { expired: expired + lateExpired, evicted }
    })
  }

  /**
   * Read the oldest live bundles for one credential.
   *
   * Oldest-first, because the phone applies them in order and a newer bundle can
   * supersede an older one. The byte and count caps stop mid-list rather than
   * skipping: keeping the order is worth more than filling the answer.
   *
   * @returns the bundles, or `null` when the credential matches no device.
   */
  async pull(room: string, cred: string, max: number): Promise<StashBundle[] | null> {
    return this.#queue.run(async () => {
      const found = this.#deviceByCred(room, cred)
      if (found === undefined) return null
      const { deviceId, device } = found
      await this.#pruneExpired(room, deviceId, device)
      const candidates = [...device.bundles.values()].sort(byAge)
      const out: StashBundle[] = []
      let total = 0
      for (const meta of candidates) {
        if (out.length >= max) break
        let envelope: Buffer
        try {
          envelope = await readFile(this.#paths(room, deviceId, meta.bundleId).bin)
        } catch {
          // A file disappeared under us; do not answer a phantom bundle.
          await this.#drop(room, deviceId, device, meta)
          continue
        }
        // The metadata's size is what the index budgets with, but the bytes on
        // disk are what the answer carries: cap on the latter.
        if (total + envelope.length > STASH_PULL_MAX_BYTES) break
        out.push({ ...meta, bytes: envelope.length, envelope })
        total += envelope.length
      }
      return out
    })
  }

  /**
   * Confirm receipt and delete.
   *
   * @returns the number deleted, or `null` when the credential matches no device.
   */
  async ack(room: string, cred: string, bundleIds: readonly string[]): Promise<number | null> {
    return this.#queue.run(async () => {
      const found = this.#deviceByCred(room, cred)
      if (found === undefined) return null
      const { deviceId, device } = found
      let deleted = 0
      for (const bundleId of bundleIds) {
        const meta = device.bundles.get(bundleId)
        if (meta === undefined) continue
        await this.#drop(room, deviceId, device, meta)
        deleted += 1
      }
      return deleted
    })
  }

  /** What a phone asks before pulling. */
  async status(room: string, cred: string): Promise<StashStatus | null> {
    return this.#queue.run(async () => {
      const found = this.#deviceByCred(room, cred)
      if (found === undefined) return null
      const { deviceId, device } = found
      await this.#pruneExpired(room, deviceId, device)
      let oldest: number | null = null
      for (const meta of device.bundles.values()) {
        if (oldest === null || meta.createdAt < oldest) oldest = meta.createdAt
      }
      return { count: device.bundles.size, bytes: device.bytes, oldest }
    })
  }

  /**
   * Deregister one device: both its letters and its credential.
   *
   * Used when the computer revokes a phone. The relay cannot revoke the key, so
   * deleting the ciphertext is the guarantee that matters.
   *
   * @returns the number of bundles deleted.
   */
  async removeDevice(room: string, deviceId: string): Promise<number> {
    return this.#queue.run(async () => {
      // Defence in depth: the HTTP layer rejects these names, but this method
      // deletes a directory by name and a caller must not be able to hand it a
      // path segment that escapes the room.
      if (deviceId === '.' || deviceId === '..' || deviceId.includes('/') || deviceId.includes('\\')) {
        return 0
      }
      const devices = this.#rooms.get(room)
      const device = devices?.get(deviceId)
      const deleted = device?.bundles.size ?? 0
      await rm(join(this.#root, room, deviceId), { recursive: true, force: true }).catch(() => undefined)
      devices?.delete(deviceId)
      if (devices !== undefined && devices.size === 0) this.#rooms.delete(room)
      return deleted
    })
  }

  /**
   * Drop a whole room's mailbox from disk and the index.
   *
   * Not used on tunnel upgrade: letters stay until the phone ACKs, TTL, caps,
   * device revocation, or sweep. Retained for tests and administrative callers.
   *
   * @returns the number of bundles deleted.
   */
  async removeRoom(room: string): Promise<number> {
    return this.#queue.run(async () => {
      const devices = this.#rooms.get(room)
      let deleted = 0
      if (devices !== undefined) {
        for (const device of devices.values()) deleted += device.bundles.size
      }
      await rm(join(this.#root, room), { recursive: true, force: true }).catch(() => undefined)
      this.#rooms.delete(room)
      return deleted
    })
  }

  /**
   * The periodic pass: TTL first, then the per-device byte cap.
   *
   * Run at start-up and every 60 s. Also removes orphan `.bin` files and empty
   * room directories so a crash does not leak disk forever.
   *
   * @returns how many bundles each rule removed.
   */
  async sweep(): Promise<StashSweepResult> {
    return this.#queue.run(async () => {
      let expired = 0
      let evicted = 0
      for (const [room, devices] of [...this.#rooms]) {
        for (const [deviceId, device] of [...devices]) {
          expired += await this.#pruneExpired(room, deviceId, device)
          evicted += await this.#capDevice(room, deviceId, device)
          await this.#removeOrphanBinaries(room, deviceId, device)
        }
        if (devices.size === 0) {
          this.#rooms.delete(room)
          // Nothing indexed lives here any more; anything left on disk is an
          // orphan from a crash. A concurrent PUT cannot be in flight because
          // everything mutating runs through this queue.
          await rm(join(this.#root, room), { recursive: true, force: true }).catch(() => undefined)
        }
      }
      return { expired, evicted }
    })
  }

  /** Remove `.bin` files with no metadata beside them. */
  async #removeOrphanBinaries(room: string, deviceId: string, device: DeviceEntry): Promise<void> {
    const dir = join(this.#root, room, deviceId)
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      return
    }
    for (const name of files) {
      if (!name.endsWith('.bin')) continue
      if (device.bundles.has(name.slice(0, -'.bin'.length))) continue
      await unlink(join(dir, name)).catch(() => undefined)
    }
  }
}
