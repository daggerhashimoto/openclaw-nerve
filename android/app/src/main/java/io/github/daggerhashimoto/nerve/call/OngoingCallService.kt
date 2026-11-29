package io.github.daggerhashimoto.nerve.call

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Keeps the web call's microphone alive while the app is in the background or
 * the screen is off: Android silences capture for background apps unless a
 * `microphone` foreground service runs. Started by [io.github.daggerhashimoto.nerve.MainActivity]
 * when it grants the page the microphone (the app is in the foreground then,
 * as Android 14+ requires); stopped when the app's recording ends.
 */
class OngoingCallService : Service() {
    companion object {
        private const val ACTION_START = "io.github.daggerhashimoto.nerve.CALL_START"
        private const val ACTION_HANG_UP = "io.github.daggerhashimoto.nerve.CALL_HANG_UP"

        @Volatile
        var active = false
            private set

        private val hangUpListeners = CopyOnWriteArraySet<() -> Unit>()

        /** MainActivity listens so Hang up can end the web call. */
        fun addHangUpListener(listener: () -> Unit) = hangUpListeners.add(listener)
        fun removeHangUpListener(listener: () -> Unit) = hangUpListeners.remove(listener)

        fun start(context: Context) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
            try {
                ContextCompat.startForegroundService(context, Intent(context, OngoingCallService::class.java).setAction(ACTION_START))
            } catch (_: Exception) {
                // Not allowed right now (app not in the foreground): the call
                // still works while the app stays open.
            }
        }

        fun stop(context: Context) {
            if (!active) return
            context.stopService(Intent(context, OngoingCallService::class.java))
        }

        fun hangUpIntent(context: Context): Intent =
            Intent(context, OngoingCallService::class.java).setAction(ACTION_HANG_UP)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val promoted = try {
                    ServiceCompat.startForeground(
                        this,
                        CallNotifications.ID_ONGOING,
                        CallNotifications.ongoing(this),
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
                    )
                    true
                } catch (_: Exception) {
                    false
                }
                active = promoted
                if (!promoted) stopSelf()
            }
            ACTION_HANG_UP -> {
                if (hangUpListeners.isEmpty()) {
                    // No web view to end the call in: the activity is gone, so is the call.
                    stopSelf()
                } else {
                    hangUpListeners.forEach { it() }
                }
            }
            else -> if (!active) stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        active = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
