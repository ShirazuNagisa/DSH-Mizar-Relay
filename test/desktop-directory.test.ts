import { describe, expect, it } from 'vitest'
import { desktopDirectory } from '../src/accounts/desktop-directory.js'

describe('the account desktop directory', () => {
  it('keeps known desktops online or offline and excludes mobile and unknown devices', () => {
    const directory = desktopDirectory(
      [
        {
          id: 'desktop-online',
          name: 'Office Mac',
          model: 'Mac14,2',
          platform: 'macos',
          revokedAt: null,
        },
        {
          id: 'desktop-offline',
          name: 'Home PC',
          model: 'Custom',
          platform: 'windows',
          revokedAt: null,
        },
        {
          id: 'desktop-linux',
          name: 'Linux workstation',
          model: 'Custom',
          platform: 'linux',
          revokedAt: null,
        },
        {
          id: 'desktop-role',
          name: 'Embedded',
          model: 'Board',
          platform: 'custom',
          deviceKind: 'desktop',
          revokedAt: 123,
        },
        {
          id: 'android',
          name: 'Phone',
          model: 'Pixel',
          platform: 'android',
          deviceKind: 'desktop',
          revokedAt: null,
        },
        {
          id: 'iphone',
          name: 'Phone',
          model: 'iPhone18,1',
          platform: 'ios',
          deviceKind: 'desktop',
          revokedAt: null,
        },
        {
          id: 'unknown',
          name: 'Computer',
          model: 'Unknown',
          platform: 'mystery',
          revokedAt: null,
        },
      ],
      new Map([
        ['desktop-online', 'ROOM1'],
        ['android', 'ROOM2'],
        ['iphone', 'ROOM3'],
        ['unknown', 'ROOM4'],
      ]),
    )

    expect(directory.complete).toBe(true)
    expect(directory.removedDesktopIds).toEqual([])
    expect(directory.desktops.map((desktop) => desktop.deviceId)).toEqual([
      'desktop-online',
      'desktop-offline',
      'desktop-linux',
      'desktop-role',
    ])
    expect(directory.desktops[0]).toEqual({
      deviceId: 'desktop-online',
      deviceKind: 'desktop',
      name: 'Office Mac',
      model: 'Mac14,2',
      platform: 'macos',
      online: true,
      room: 'ROOM1',
      revokedAt: null,
    })
    expect(directory.desktops[1]).toMatchObject({ online: false, room: null })
    expect(directory.desktops[2]).toMatchObject({ online: false, room: null })
    expect(directory.desktops[3]).toMatchObject({ online: false, room: null, revokedAt: 123 })
  })
})
