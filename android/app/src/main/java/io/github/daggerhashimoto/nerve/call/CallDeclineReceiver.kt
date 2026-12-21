package io.github.daggerhashimoto.nerve.call

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import io.github.daggerhashimoto.nerve.NerveApi
import io.github.daggerhashimoto.nerve.Prefs

/**
 * Handles the Decline action from both the foreground and fallback incoming-call
 * notifications. Unlike `PendingIntent.getService`, Android always delivers an
 * explicit broadcast from a notification action even when the app is in the
 * background and the foreground service was refused.
 */
class CallDeclineReceiver : BroadcastReceiver() {
    companion object {
        private const val ACTION_DECLINE = "io.github.daggerhashimoto.nerve.ACTION_DECLINE_CALL"
        private const val EXTRA_MESSAGE = "message"

        fun intent(context: Context, message: CallMessage.Incoming): Intent =
            Intent(context, CallDeclineReceiver::class.java)
                .setAction(ACTION_DECLINE)
                // Extras don't count toward a PendingIntent's identity; this does.
                .setIdentifier(CallNotifications.intentIdentity(message.id))
                .putExtra(EXTRA_MESSAGE, message.toJson())
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val message = intent?.getStringExtra(EXTRA_MESSAGE)?.let(CallMessage::parse) as? CallMessage.Incoming
            ?: return
        val app = context.applicationContext

        IncomingCallService.declineLocally(app, message.id)

        val path = message.declinePath ?: return
        val origin = Prefs(app).origin ?: return
        val cookie = try {
            NerveApi.sessionCookie(origin)
        } catch (_: Exception) {
            null
        }
        val pendingResult = goAsync()
        val wakeLock = try {
            app.getSystemService(PowerManager::class.java)
                ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nerve:decline")
                ?.apply { acquire(15_000) }
        } catch (_: Exception) {
            null
        }
        try {
            NerveApi.io.execute {
                try {
                    NerveApi.request(origin, cookie, "POST", path)
                } catch (_: Exception) {
                    // Unreachable: Nerve times the call out as missed instead.
                } finally {
                    if (wakeLock?.isHeld == true) wakeLock.release()
                    pendingResult.finish()
                }
            }
        } catch (_: Exception) {
            if (wakeLock?.isHeld == true) wakeLock.release()
            pendingResult.finish()
        }
    }
}
