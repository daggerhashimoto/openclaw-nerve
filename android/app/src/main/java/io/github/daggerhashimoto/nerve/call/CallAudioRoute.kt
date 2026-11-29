package io.github.daggerhashimoto.nerve.call

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.annotation.RequiresApi

/**
 * Earpiece or loudspeaker for a call, like a phone call.
 *
 * The WebView's WebRTC stack starts a call on the loudspeaker. While a call is
 * up this asks for the earpiece instead, or for a connected headset,
 * switches to the loudspeaker on request, and turns the screen off while the
 * phone is at the ear. Chromium can choose its own device again after this
 * class did, so a change away from the chosen device is undone, a few times
 * per choice. A headset that connects or disconnects mid-call re-runs the
 * choice. [stop] hands the route back to the system.
 */
class CallAudioRoute(context: Context, private val onRoute: (speaker: Boolean) -> Unit) {
    private companion object {
        const val MAX_REAPPLIES = 5
        const val WAKE_LOCK_TAG = "nerve:call-proximity"
        /** A safety cap; [stop] or the loudspeaker releases it first. */
        const val MAX_PROXIMITY_MS = 4 * 60 * 60 * 1000L
    }

    private val audio = context.getSystemService(AudioManager::class.java)
    private val power = context.getSystemService(PowerManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private var active = false
    private var speaker = false
    private var reapplies = 0
    private var proximity: PowerManager.WakeLock? = null
    private var deviceListener: Any? = null

    /** A headset plugged in or out (or Bluetooth connecting) re-runs the choice. */
    private val deviceSetCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = onDeviceSetChanged()
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = onDeviceSetChanged()
    }

    /** True while the operator has the loudspeaker on. */
    val isSpeaker: Boolean get() = speaker

    fun start() {
        if (active) return
        active = true
        speaker = false
        reapplies = 0
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) listenForDeviceChanges()
        // Also calls back once with the current devices, which applies the choice.
        audio.registerAudioDeviceCallback(deviceSetCallback, handler)
        apply()
    }

    fun setSpeaker(on: Boolean) {
        if (!active) return
        speaker = on
        reapplies = 0
        apply()
    }

    fun stop() {
        if (!active) return
        active = false
        speaker = false
        audio.unregisterAudioDeviceCallback(deviceSetCallback)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            stopListening()
            audio.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = false
        }
        // Hanging up at the ear: the screen comes back once the phone moves away.
        releaseProximity(waitForNoProximity = true)
    }

    private fun apply() {
        if (!active) return
        val earpiece = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val devices = audio.availableCommunicationDevices
            val type = AudioRouteRules.target(speaker, devices.map { it.type })
            val device = type?.let { wanted -> devices.firstOrNull { it.type == wanted } }
            if (device != null) audio.setCommunicationDevice(device) else audio.clearCommunicationDevice()
            device?.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = speaker
            // Before Android 12 a Bluetooth headset carries the call only while
            // its SCO link is up; listed but idle, the call is on the earpiece.
            val outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
                .filter { it != AudioDeviceInfo.TYPE_BLUETOOTH_SCO || audio.isBluetoothScoOn }
            AudioRouteRules.target(speaker, outputs) == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        }
        if (earpiece) holdProximity() else releaseProximity()
        onRoute(speaker)
    }

    private fun onDeviceSetChanged() {
        if (!active) return
        reapplies = 0
        apply()
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun listenForDeviceChanges() {
        val listener = AudioManager.OnCommunicationDeviceChangedListener { device -> onDeviceChanged(device) }
        audio.addOnCommunicationDeviceChangedListener({ handler.post(it) }, listener)
        deviceListener = listener
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun stopListening() {
        (deviceListener as? AudioManager.OnCommunicationDeviceChangedListener)
            ?.let { audio.removeOnCommunicationDeviceChangedListener(it) }
        deviceListener = null
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun onDeviceChanged(device: AudioDeviceInfo?) {
        if (!active) return
        val wanted = AudioRouteRules.target(speaker, audio.availableCommunicationDevices.map { it.type })
        if (wanted == null || device?.type == wanted) {
            // Already on the chosen device, or there is nothing to choose.
            if (device?.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) holdProximity() else releaseProximity()
            return
        }
        if (reapplies < MAX_REAPPLIES) {
            reapplies++
            apply()
        } else {
            // Out of corrections: follow the device Android chose, for the screen
            // and for the call screen's Speaker button.
            if (device?.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) holdProximity() else releaseProximity()
            val onSpeaker = device?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            if (onSpeaker != speaker) {
                speaker = onSpeaker
                onRoute(onSpeaker)
            }
        }
    }

    private fun holdProximity() {
        if (proximity?.isHeld == true) return
        if (!power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
        proximity = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, WAKE_LOCK_TAG).apply {
            setReferenceCounted(false)
            acquire(MAX_PROXIMITY_MS)
        }
    }

    /**
     * Leaving the earpiece turns the screen on at once, as the phone app does for
     * the loudspeaker or a headset; at the end of a call it waits until the phone
     * is away from the ear.
     */
    private fun releaseProximity(waitForNoProximity: Boolean = false) {
        val flags = if (waitForNoProximity) PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY else 0
        proximity?.let { if (it.isHeld) it.release(flags) }
        proximity = null
    }
}
