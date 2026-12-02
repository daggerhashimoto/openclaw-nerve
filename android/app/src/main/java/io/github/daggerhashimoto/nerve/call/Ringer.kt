package io.github.daggerhashimoto.nerve.call

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings

/**
 * Loops the phone's ringtone and vibrates, like an incoming phone call.
 * Follows the ringer mode: silent rings silently, vibrate only vibrates. Do Not
 * Disturb mutes the ringtone stream unless the channel may override it.
 */
class Ringer(context: Context) {
    private val context = context.applicationContext
    private val audio = context.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private var ringtone: Ringtone? = null
    private var vibrator: Vibrator? = null
    private var focus: AudioFocusRequest? = null

    private val ringtoneAttributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    val isRinging: Boolean get() = ringtone?.isPlaying == true || vibrator != null

    // Each ring-ring is its own vibration, started again every cycle. Some phones
    // cancel a running vibration for their own short system haptics (Nothing OS
    // does as the call notification appears), and a cancelled repeating waveform
    // never resumes, so on vibrate a call buzzed once. A cut cycle now comes back
    // at the next one.
    private val nextBuzz = object : Runnable {
        override fun run() {
            val device = vibrator ?: return
            buzz(device)
            handler.postDelayed(this, RingCadence.PERIOD_MS)
        }
    }

    fun start() {
        if (isRinging) return
        val mode = audio.ringerMode
        if (mode == AudioManager.RINGER_MODE_SILENT) return
        if (mode == AudioManager.RINGER_MODE_NORMAL) playRingtone()
        vibrate()
    }

    fun stop() {
        try {
            ringtone?.stop()
        } catch (_: Exception) {
        }
        ringtone = null
        handler.removeCallbacks(nextBuzz)
        vibrator?.cancel()
        vibrator = null
        focus?.let { audio.abandonAudioFocusRequest(it) }
        focus = null
    }

    private fun playRingtone() {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(ringtoneAttributes)
            .build()
        audio.requestAudioFocus(request)
        focus = request

        // The settings URI follows the user's chosen ringtone without storage
        // permission; Ringtone falls back to the system default if it fails.
        val uri = Settings.System.DEFAULT_RINGTONE_URI
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        ringtone = RingtoneManager.getRingtone(context, uri)?.apply {
            audioAttributes = ringtoneAttributes
            isLooping = true
            try {
                play()
            } catch (_: Exception) {
            }
        }
    }

    private fun vibrate() {
        val device = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Vibrator::class.java)
        }
        if (device == null || !device.hasVibrator()) return
        vibrator = device
        nextBuzz.run()
    }

    private fun buzz(device: Vibrator) {
        val effect = VibrationEffect.createWaveform(RingCadence.BUZZ, -1)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            device.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_RINGTONE))
        } else {
            @Suppress("DEPRECATION")
            device.vibrate(effect, ringtoneAttributes)
        }
    }
}

/** The ring-ring vibration: one cycle's waveform, and how often a cycle starts. */
internal object RingCadence {
    /** Off, on, off, on (ms): two 900 ms buzzes, 600 ms apart, starting at once. */
    val BUZZ = longArrayOf(0, 900, 600, 900)

    /** A cycle every 3.8 s: the buzzes, then 1.4 s of quiet, the same rhythm as before. */
    const val PERIOD_MS = 3_800L
}
