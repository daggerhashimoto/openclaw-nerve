package io.github.daggerhashimoto.nerve.call

import android.app.AppOpsManager
import android.content.Context
import android.os.Build
import android.os.Process
import androidx.annotation.RequiresApi

/**
 * Whether this app (not the whole device) is recording audio, so the in-call
 * microphone service ends with the web call.
 *
 * Android 11+: the `RECORD_AUDIO` app-op's active state for this package.
 * Without `WATCH_APPOPS`, Android reports only the caller's own uid, which is
 * the per-app signal needed: the WebView captures the microphone in the app's
 * process, under its uid. `AudioManager.activeRecordingConfigurations` is not
 * usable for this; it lists every app's recordings, anonymised for non-system
 * apps, so another app recording looked like the call still running.
 *
 * Android 10 has no per-app signal a regular app can read. There [supported]
 * is false and [isRecording] returns null; MainActivity then ends the call
 * from the WebView's own state (page navigation, Hang up, the activity closing).
 * The same fallback applies on a newer phone whose signal never shows the app
 * recording within the grace window after the grant ([RecordingSignal]).
 */
class AppRecordingWatcher(context: Context, private val onChange: (recording: Boolean) -> Unit) {
    private val appContext = context.applicationContext
    private val ops: Api30? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Api30(appContext, onChange) else null

    val supported: Boolean get() = ops != null

    fun start() {
        ops?.start()
    }

    fun stop() {
        ops?.stop()
    }

    /** Whether this app records right now; null where Android can't say (Android 10). */
    fun isRecording(): Boolean? = ops?.isRecording()

    @RequiresApi(Build.VERSION_CODES.R)
    private class Api30(private val context: Context, private val onChange: (Boolean) -> Unit) {
        private val appOps = context.getSystemService(AppOpsManager::class.java)
        private val uid = Process.myUid()
        private val packageName = context.packageName
        private var listener: AppOpsManager.OnOpActiveChangedListener? = null

        fun start() {
            if (listener != null || appOps == null) return
            val watcher = AppOpsManager.OnOpActiveChangedListener { op, opUid, opPackage, active ->
                if (op == AppOpsManager.OPSTR_RECORD_AUDIO && opUid == uid && opPackage == packageName) onChange(active)
            }
            try {
                appOps.startWatchingActive(arrayOf(AppOpsManager.OPSTR_RECORD_AUDIO), context.mainExecutor, watcher)
                listener = watcher
            } catch (_: Exception) {
                // No signal: isRecording() still answers, and the call ends with the page.
            }
        }

        fun stop() {
            val watcher = listener ?: return
            listener = null
            try {
                appOps?.stopWatchingActive(watcher)
            } catch (_: Exception) {
                // Already gone.
            }
        }

        fun isRecording(): Boolean? = try {
            appOps?.isOpActive(AppOpsManager.OPSTR_RECORD_AUDIO, uid, packageName)
        } catch (_: Exception) {
            null
        }
    }
}
