package io.github.daggerhashimoto.nerve.call

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.github.daggerhashimoto.nerve.NerveApi
import io.github.daggerhashimoto.nerve.Prefs

/**
 * Rings for one incoming call: a `phoneCall` foreground service holding the
 * CallStyle notification (full-screen intent to [IncomingCallActivity]) and the
 * [Ringer]. Stops on answer, decline, a `call-ended` push, or the deadline.
 */
class IncomingCallService : Service() {
    companion object {
        private const val ACTION_RING = "io.github.daggerhashimoto.nerve.RING"
        private const val ACTION_SILENCE = "io.github.daggerhashimoto.nerve.SILENCE"
        private const val ACTION_RESUME = "io.github.daggerhashimoto.nerve.RESUME"
        private const val ACTION_ANSWERED = "io.github.daggerhashimoto.nerve.ANSWERED"
        private const val ACTION_DECLINE = "io.github.daggerhashimoto.nerve.DECLINE"
        private const val ACTION_END = "io.github.daggerhashimoto.nerve.END"
        private const val EXTRA_MESSAGE = "message"
        private const val EXTRA_DEADLINE = "deadline"
        private const val EXTRA_ID = "id"
        private const val EXTRA_MISSED = "missed"
        private const val EXTRA_NAME = "agent_name"

        fun ring(context: Context, message: CallMessage.Incoming, deadline: Long) {
            val intent = Intent(context, IncomingCallService::class.java)
                .setAction(ACTION_RING)
                .putExtra(EXTRA_MESSAGE, message.toJson())
                .putExtra(EXTRA_DEADLINE, deadline)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
                // Android refused a foreground service start; ring with the notification alone.
                ringWithoutService(context, message, deadline)
            }
        }

        fun ringWithoutService(context: Context, message: CallMessage.Incoming, deadline: Long) {
            CallState.setRinging(message.id)
            CallState.setFallback(message.id)
            CallNotifications.showFallback(context, message, deadline)
            Handler(Looper.getMainLooper()).postDelayed({
                if (CallState.ringingId == message.id) {
                    CallState.setRinging(null)
                    CallState.clearFallback(message.id)
                    CallNotifications.cancelFallback(context)
                    if (!message.isTest) CallNotifications.showMissed(context, message.id, message.agentName, message.reason)
                }
            }, (deadline - System.currentTimeMillis()).coerceAtLeast(0))
        }

        /** Stop the sound while the operator unlocks to answer. */
        fun silence(context: Context) = command(context, ACTION_SILENCE)

        /** Unlock was cancelled: ring again if the call is still ringing. */
        fun resume(context: Context) = command(context, ACTION_RESUME)

        /** The call was answered on this phone. */
        fun answered(context: Context, id: String) = command(context, ACTION_ANSWERED, id)

        fun declineIntent(context: Context, message: CallMessage.Incoming): Intent =
            Intent(context, IncomingCallService::class.java)
                .setAction(ACTION_DECLINE)
                // Extras don't count toward a PendingIntent's identity; this does.
                .setIdentifier(CallNotifications.intentIdentity(message.id))
                .putExtra(EXTRA_MESSAGE, message.toJson())

        fun decline(context: Context, message: CallMessage.Incoming) {
            try {
                context.startService(declineIntent(context, message))
            } catch (_: Exception) {
                stopEverything(context)
            }
        }

        /** Nerve says the call ended (answered elsewhere, cancelled, missed). */
        fun end(context: Context, ended: CallMessage.Ended) {
            if (CallState.ringingId != ended.id) return
            val intent = Intent(context, IncomingCallService::class.java)
                .setAction(ACTION_END)
                .putExtra(EXTRA_ID, ended.id)
                .putExtra(EXTRA_MISSED, ended.wasMissed)
                .putExtra(EXTRA_NAME, ended.agentName)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                stopEverything(context)
                if (ended.wasMissed) CallNotifications.showMissed(context, ended.id, ended.agentName, null)
            }
        }

        private fun command(context: Context, action: String, id: String? = null) {
            if (CallState.ringingId == null) return
            if (id != null && CallState.ringingId != id) return
            try {
                context.startService(Intent(context, IncomingCallService::class.java).setAction(action).putExtra(EXTRA_ID, id))
            } catch (_: Exception) {
                if (action == ACTION_ANSWERED) stopEverything(context)
            }
        }

        /** Fallback path cleanup when the service can't be reached. */
        private fun stopEverything(context: Context) {
            CallState.setRinging(null)
            CallState.forgetFallback()
            // The service couldn't say which path was ringing; stop both.
            CallNotifications.cancelAllIncoming(context)
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var ringer: Ringer
    private var current: CallMessage.Incoming? = null
    private val timeout = Runnable { finish(missed = true) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ringer = Ringer(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_RING -> startRinging(intent)
            ACTION_SILENCE -> ringer.stop()
            ACTION_RESUME -> if (current != null) ringer.start()
            ACTION_ANSWERED -> finish(missed = false, id = intent.getStringExtra(EXTRA_ID))
            ACTION_END -> {
                val id = intent.getStringExtra(EXTRA_ID)
                // `current` is null when the call rang through the fallback notification.
                val missed = intent.getBooleanExtra(EXTRA_MISSED, false)
                if (id != null && id == current?.id) {
                    finish(missed = missed, id = id)
                } else if (id != null && current == null && CallState.ringingId == id) {
                    finish(missed = false, id = id)
                    if (missed) CallNotifications.showMissed(this, id, intent.getStringExtra(EXTRA_NAME) ?: "Agent", null)
                } else if (current == null) {
                    stopSelf()
                }
            }
            ACTION_DECLINE -> declineCall(intent)
            else -> if (current == null) stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun startRinging(intent: Intent) {
        val message = intent.getStringExtra(EXTRA_MESSAGE)?.let(CallMessage::parse) as? CallMessage.Incoming
        val deadline = intent.getLongExtra(EXTRA_DEADLINE, 0)
        val previous = current
        if (message == null || !CallGuards.shouldRing(CallState.hasEnded(message.id), deadline, System.currentTimeMillis())) {
            if (previous == null) promoteAndStop()
            return
        }
        val ringingBefore = CallState.ringingId
        if (previous == null || previous.id != message.id) {
            // Mark it ringing before the full-screen activity can start and check.
            CallState.setRinging(message.id)
        }
        // A call-ended push that landed after startForegroundService() found no
        // ringing call to stop. Check again now that this call is marked ringing:
        // either CallRouter sees it ringing and sends END, or this sees the end.
        if (CallState.hasEnded(message.id)) {
            skipEnded(message, previous, ringingBefore)
            return
        }
        // startForegroundService() must be followed by startForeground() even
        // when we end up not ringing.
        val promoted = try {
            ServiceCompat.startForeground(
                this,
                CallNotifications.ID_INCOMING,
                CallNotifications.incoming(this, message, deadline),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
            )
            true
        } catch (_: Exception) {
            false
        }
        if (!promoted) {
            ringWithoutService(this, message, deadline)
            if (previous == null) stopSelf()
            return
        }
        if (previous?.id == message.id) return
        ringer.stop()
        current = message
        ringer.start()
        handler.removeCallbacks(timeout)
        handler.postDelayed(timeout, deadline - System.currentTimeMillis())
    }

    /**
     * [skipped] ended before it could ring. Give the ringing id back to the call
     * that held it, unless that call ended too while [skipped] held the id (its
     * `call-ended` then stopped nothing): stop that one here.
     */
    private fun skipEnded(skipped: CallMessage.Incoming, previous: CallMessage.Incoming?, ringingBefore: String?) {
        val restore = CallGuards.ringingAfterSkip(skipped.id, previous?.id, ringingBefore, CallState::hasEnded)
        if (CallState.ringingId == skipped.id) CallState.setRinging(restore)
        // A `call-ended` for the restored call can land on the FCM thread in the
        // gap above: it saw `skipped` ringing and stopped nothing, so check once
        // more now that the id is back. Drop the restored ring if it ended.
        val restoredEnded = CallGuards.restoredCallEnded(restore, CallState::hasEnded)
        if (restoredEnded) {
            if (CallState.ringingId == restore) CallState.setRinging(null)
            // Not the service's own call: it rang through the fallback
            // notification, which has no service call to remove it.
            if (restore != null && restore != previous?.id) {
                CallState.clearFallback(restore)
                CallNotifications.cancelFallback(this)
            }
        }
        when {
            previous == null -> promoteAndStop()
            // The service's own call ended while unseen: stop it, with a missed note if it was missed.
            previous.id != restore || restoredEnded -> finish(missed = CallState.endedMissed(previous.id), id = previous.id)
            else -> Unit
        }
    }

    /**
     * startForegroundService() was called, so Android expects startForeground()
     * even when there is nothing to ring; stopping without it crashes the app.
     * Promote with a silent placeholder and drop it at once.
     */
    private fun promoteAndStop() {
        try {
            ServiceCompat.startForeground(
                this,
                CallNotifications.ID_CHECKING,
                CallNotifications.checking(this),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
            )
        } catch (_: Exception) {
            // Refused: nothing is shown, and there is nothing to stop.
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun declineCall(intent: Intent) {
        val message = intent.getStringExtra(EXTRA_MESSAGE)?.let(CallMessage::parse) as? CallMessage.Incoming
        if (message == null) {
            if (current == null) stopSelf()
            return
        }
        val path = message.declinePath
        val origin = Prefs(this).origin
        // Keep the (no longer foreground) service started until the request is
        // done, so the process isn't cached and frozen mid-request. A decline
        // for an earlier call still reaches Nerve but leaves the ringing call alone.
        finish(missed = false, id = message.id, stop = path == null || origin == null)
        if (path == null || origin == null) return
        val cookie = try {
            NerveApi.sessionCookie(origin)
        } catch (_: Exception) {
            null
        }
        // Finish the request even though the service is no longer foreground.
        val wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nerve:decline")
            .apply { acquire(15_000) }
        NerveApi.io.execute {
            try {
                NerveApi.request(origin, cookie, "POST", path)
            } catch (_: Exception) {
                // Unreachable: Nerve times the call out as missed instead.
            } finally {
                if (wakeLock.isHeld) wakeLock.release()
                handler.post { if (current == null) stopSelf() }
            }
        }
    }

    /**
     * Stop ringing and remove the notification; leave a missed-call note if
     * asked. [id] covers a call that rang through the fallback notification.
     *
     * A command for another call than the one ringing (A's decline queued
     * behind B's ring) is ignored, so it can't stop B. Returns whether it applied.
     */
    private fun finish(missed: Boolean, id: String? = null, stop: Boolean = true): Boolean {
        val message = current
        if (!CallGuards.appliesTo(id, message?.id ?: CallState.ringingId)) {
            if (stop && message == null) stopSelf()
            return false
        }
        handler.removeCallbacks(timeout)
        ringer.stop()
        current = null
        val endedId = message?.id ?: id
        if (endedId != null && CallState.ringingId == endedId) CallState.setRinging(null)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (message != null) {
            CallNotifications.cancelIncoming(this)
            // A duplicate ring that couldn't promote posted this call's fallback
            // notification while `current` stayed this call. Remove that too;
            // a fallback owned by another call is left ringing.
            if (CallState.takeFallback(message.id)) CallNotifications.cancelFallback(this)
        } else {
            // The call itself rang through the fallback notification.
            CallNotifications.cancelFallback(this)
            if (endedId != null) CallState.clearFallback(endedId)
        }
        if (missed && message != null && !message.isTest) {
            CallNotifications.showMissed(this, message.id, message.agentName, message.reason)
        }
        if (stop) stopSelf()
        return true
    }

    override fun onDestroy() {
        handler.removeCallbacks(timeout)
        ringer.stop()
        current?.let { if (CallState.ringingId == it.id) CallState.setRinging(null) }
        current = null
        super.onDestroy()
    }
}
