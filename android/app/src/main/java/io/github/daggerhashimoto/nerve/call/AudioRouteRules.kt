package io.github.daggerhashimoto.nerve.call

import android.media.AudioDeviceInfo

/**
 * Which device a call plays on, as on a phone call. Pure, so JVM tests cover it.
 *
 * The loudspeaker when the operator asked for it; otherwise a connected
 * headset (wired or USB first, then Bluetooth, then a hearing aid); otherwise
 * the earpiece. The choice is always explicit: clearing it would hand the
 * call back to Chromium, which starts WebRTC calls on the loudspeaker.
 */
object AudioRouteRules {
    private val HEADSETS = listOf(
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_USB_DEVICE,
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_HEARING_AID,
    )

    /** The device type to ask for, or null when none of the candidates is available. */
    fun target(speaker: Boolean, available: Collection<Int>): Int? =
        if (speaker) {
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER.takeIf { it in available }
        } else {
            HEADSETS.firstOrNull { it in available } ?: AudioDeviceInfo.TYPE_BUILTIN_EARPIECE.takeIf { it in available }
        }
}
