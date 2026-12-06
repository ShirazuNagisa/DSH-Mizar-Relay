/**
 * The account desktop directory shared by the account API and a local relay.
 *
 * Registration and online presence are separate facts. A known desktop stays
 * in this directory while offline, and a phone or an unknown platform never
 * becomes a desktop merely because it has a tunnel.
 *
 * @module dsh-mizar-relay/accounts/desktop-directory
 */

/** The device fields needed to classify and project a desktop directory. */
export interface DesktopDirectoryDevice {
  readonly id: string
  readonly name: string
  readonly model: string
  readonly platform: string
  readonly deviceKind?: string
  readonly revokedAt?: number | null
}

/** One desktop as the account clients decode it. */
export interface AccountDesktop {
  readonly deviceId: string
  readonly deviceKind: 'desktop'
  readonly name: string
  readonly model: string
  readonly platform: string
  readonly online: boolean
  readonly room: string | null
  readonly revokedAt: number | null
}

/** A successful, complete directory answer. */
export interface AccountDesktopDirectory {
  readonly complete: true
  readonly removedDesktopIds: readonly string[]
  readonly desktops: readonly AccountDesktop[]
}

const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux'])
const MOBILE_PLATFORMS = new Set(['ios', 'android', 'ipados'])

/**
 * Whether an account device belongs in the desktop directory.
 *
 * Names, rooms, models and online state are deliberately absent inputs. Only
 * the stored platform or an explicit desktop role can establish membership.
 */
export function isDesktopDevice(device: DesktopDirectoryDevice): boolean {
  const platform = device.platform.trim().toLowerCase()
  const deviceKind = device.deviceKind?.trim().toLowerCase()
  if (MOBILE_PLATFORMS.has(platform)) return false
  return deviceKind === 'desktop' || DESKTOP_PLATFORMS.has(platform)
}

/**
 * Project account devices into the stable desktop directory contract.
 *
 * @param devices - every device registered to the account.
 * @param onlineRooms - connected desktop device id to current room.
 * @returns a complete directory, including offline and revoked desktops.
 */
export function desktopDirectory(
  devices: readonly DesktopDirectoryDevice[],
  onlineRooms: ReadonlyMap<string, string>,
  removedDesktopIds: readonly string[] = [],
): AccountDesktopDirectory {
  return {
    complete: true,
    removedDesktopIds,
    desktops: devices.filter(isDesktopDevice).map((device) => {
      const online = onlineRooms.has(device.id)
      const room = onlineRooms.get(device.id) ?? null
      return {
        deviceId: device.id,
        deviceKind: 'desktop',
        name: device.name,
        model: device.model,
        platform: device.platform,
        online,
        room,
        revokedAt: device.revokedAt ?? null,
      }
    }),
  }
}
