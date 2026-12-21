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
            val app = context.applicationContext
            CallState.setRinging(message.id)
            CallState.publishFallback(message) {
                CallNotifications.showFallback(app, message, deadline)
            }
            Handler(Looper.getMainLooper()).postDelayed({
                // B's deadline: A may still be the service's call and should get
                // its ringing id back; a newer C keeps the id.
                val end = CallGuards.afterFallbackEnds(
                    current = CallState.currentId,
                    fallback = message.id,
                    ringingNow = CallState.ringingId,
                    hasEnded = CallState::hasEnded,
                )
                if (end.applyRinging) CallState.setRingingIf(message.id, end.ringing)
                val claim = CallState.claimFallback(message.id) {
                    CallNotifications.cancelFallback(app)
                }
                if (CallGuards.shouldShowFallbackMissed(claim.message, CallState.hasEnded(message.id))) {
                    CallNotifications.showMissed(app, message.id, message.agentName, message.reason)
                }
                if (end.finishCurrent != null) {
                    sendEnd(
                        app,
                        end.finishCurrent,
                        CallState.endedMissed(end.finishCurrent),
                        "Agent",
                    )
                }
                // A service call kept alive for this fallback can now stop.
                stopServiceIfIdle(app)
            }, (deadline - System.currentTimeMillis()).coerceAtLeast(0))
        }

        /**
         * Stop the sound while the operator unlocks to answer, or when the page's
         * call sheet silences call [id] (null: whichever call rings).
         */
        fun silence(context: Context, id: String? = null) = command(context, ACTION_SILENCE, id)

        /** Unlock was cancelled: ring again if the call is still ringing. */
        fun resume(context: Context) = command(context, ACTION_RESUME)

        /** The call was answered on this phone. */
        fun answered(context: Context, id: String) {
            CallState.markEnded(id, missed = false)
            command(context, ACTION_ANSWERED, id)
        }

        /**
         * Stop ringing locally for a declined call without posting to Nerve.
         * Safe to invoke from [CallDeclineReceiver] in the background when the
         * service was refused and only the fallback notification is showing.
         */
        fun declineLocally(context: Context, id: String) {
            val app = context.applicationContext
            CallState.markEnded(id, missed = false)
            when (CallGuards.endAction(CallState.currentId, CallState.ringingId, id, CallState.fallbackOwnerId())) {
                CallGuards.EndAction.FINISH_CURRENT -> {
                    try {
                        app.startService(
                            Intent(app, IncomingCallService::class.java)
                                .setAction(ACTION_ANSWERED)
                                .putExtra(EXTRA_ID, id),
                        )
                    } catch (_: Exception) {
                        stopEverything(app)
                    }
                }
                CallGuards.EndAction.FINISH_FALLBACK,
                CallGuards.EndAction.CANCEL_FALLBACK -> {
                    val end = CallGuards.afterFallbackEnds(
                        current = CallState.currentId,
                        fallback = id,
                        ringingNow = CallState.ringingId,
                        hasEnded = CallState::hasEnded,
                    )
                    if (end.applyRinging) CallState.setRingingIf(id, end.ringing)
                    CallState.claimFallback(id) {
                        CallNotifications.cancelFallback(app)
                    }
                    if (end.finishCurrent != null) {
                        sendEnd(app, end.finishCurrent, CallState.endedMissed(end.finishCurrent), "Agent")
                    }
                    stopServiceIfIdle(app)
                }
                CallGuards.EndAction.IGNORE -> Unit
            }
        }

        fun declineIntent(context: Context, message: CallMessage.Incoming): Intent =
            Intent(context, IncomingCallService::class.java)
                .setAction(ACTION_DECLINE)
                // Extras don't count toward a PendingIntent's identity; this does.
                .setIdentifier(CallNotifications.intentIdentity(message.id))
                .putExtra(EXTRA_MESSAGE, message.toJson())

        fun decline(context: Context, message: CallMessage.Incoming) {
            CallState.markEnded(message.id, missed = false)
            try {
                context.startService(declineIntent(context, message))
            } catch (_: Exception) {
                val app = context.applicationContext
                declineLocally(app, message.id)
                val path = message.declinePath ?: return
                val origin = Prefs(app).origin ?: return
                val cookie = try {
                    NerveApi.sessionCookie(origin)
                } catch (_: Exception) {
                    null
                }
                NerveApi.io.execute {
                    try {
                        NerveApi.request(origin, cookie, "POST", path)
                    } catch (_: Exception) {
                        // Unreachable: Nerve times the call out as missed instead.
                    }
                }
            }
        }

        /** Nerve says the call ended (answered elsewhere, cancelled, missed). */
        fun end(context: Context, ended: CallMessage.Ended) {
            val action = CallGuards.endAction(
                current = CallState.currentId,
                ringing = CallState.ringingId,
                ended = ended.id,
                fallbackOwner = CallState.fallbackOwnerId(),
            )
            if (action == CallGuards.EndAction.IGNORE) return
            sendEnd(context, ended.id, ended.wasMissed, ended.agentName)
        }

        /** Send ACTION_END for a call whose ended push is already recorded locally. */
        private fun sendEnd(context: Context, id: String, missed: Boolean, name: String) {
            val intent = Intent(context, IncomingCallService::class.java)
                .setAction(ACTION_END)
                .putExtra(EXTRA_ID, id)
                .putExtra(EXTRA_MISSED, missed)
                .putExtra(EXTRA_NAME, name)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                stopEverything(context)
                if (missed) CallNotifications.showMissed(context, id, name, null)
            }
        }

        private fun command(context: Context, action: String, id: String? = null) {
            if (CallState.ringingId == null) return
            // A silence is checked against the service's own current call when it is handled:
            // a fallback call can hold ringingId while the service still rings the first one.
            if (id != null && action != ACTION_SILENCE && CallState.ringingId != id) return
            try {
                context.startService(Intent(context, IncomingCallService::class.java).setAction(action).putExtra(EXTRA_ID, id))
            } catch (_: Exception) {
                if (action == ACTION_ANSWERED) stopEverything(context)
            }
        }

        /** Fallback path cleanup when the service can't be reached. */
        private fun stopEverything(context: Context) {
            CallState.forgetFallback {
                CallState.setRinging(null)
                // The service couldn't say which path was ringing; stop both.
                CallNotifications.cancelAllIncoming(context)
            }
        }

        /**
         * Stop the ringing service once no call and no fallback is left. A
         * service kept alive only because fallback B was still ringing can end
         * here after B times out or is cancelled.
         */
        private fun stopServiceIfIdle(context: Context) {
            if (CallState.currentId == null && CallState.ringingId == null && CallState.fallbackOwnerId() == null) {
                context.stopService(Intent(context, IncomingCallService::class.java))
            }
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
            // A silence for a call that has since been replaced must not stop the new
            // call's ringer. No id (the unlock path) silences whatever rings.
            ACTION_SILENCE -> {
                val id = intent.getStringExtra(EXTRA_ID)
                if (id == null || id == current?.id) ringer.stop()
            }
            ACTION_RESUME -> if (current != null) ringer.start()
            ACTION_ANSWERED -> finish(missed = false, id = intent.getStringExtra(EXTRA_ID))
            ACTION_END -> {
                val id = intent.getStringExtra(EXTRA_ID)
                // `current` is null when the call rang through the fallback notification.
                val missed = intent.getBooleanExtra(EXTRA_MISSED, false)
                val name = intent.getStringExtra(EXTRA_NAME) ?: "Agent"
                when (CallGuards.endAction(current?.id, CallState.ringingId, id, CallState.fallbackOwnerId())) {
                    CallGuards.EndAction.FINISH_CURRENT -> finish(missed = missed, id = id)
                    CallGuards.EndAction.FINISH_FALLBACK -> {
                        // No service call: the ended call was the fallback ring.
                        val claim = id?.let {
                            CallState.claimFallback(it) { CallNotifications.cancelFallback(this) }
                        }
                        finish(missed = false, id = id)
                        if (id != null && CallGuards.shouldShowMissed(missed, claim?.message?.isTest == true)) {
                            CallNotifications.showMissed(
                                this,
                                id,
                                claim?.message?.agentName ?: name,
                                claim?.message?.reason,
                            )
                        }
                    }
                    CallGuards.EndAction.CANCEL_FALLBACK -> {
                        // B rang through fallback 1004 while service call A still
                        // rings. Finish B only: leave A's notification and ringer.
                        val endedId = id
                        if (endedId != null) {
                            val end = CallGuards.afterFallbackEnds(
                                current = current?.id,
                                fallback = endedId,
                                ringingNow = CallState.ringingId,
                                hasEnded = CallState::hasEnded,
                            )
                            val claim = CallState.claimFallback(endedId) {
                                CallNotifications.cancelFallback(this)
                            }
                            // B had replaced A in ringingId; give it back only
                            // while A is active, and never over a newer ring.
                            if (end.applyRinging) CallState.setRingingIf(endedId, end.ringing)
                            if (end.finishCurrent != null) {
                                finish(missed = CallState.endedMissed(end.finishCurrent), id = end.finishCurrent)
                            }
                            if (CallGuards.shouldShowMissed(missed, claim.message?.isTest == true)) {
                                CallNotifications.showMissed(
                                    this,
                                    endedId,
                                    claim.message?.agentName ?: name,
                                    claim.message?.reason,
                                )
                            }
                        }
                    }
                    CallGuards.EndAction.IGNORE -> if (isIdle()) stopSelf()
                }
            }
            ACTION_DECLINE -> declineCall(intent)
            else -> if (isIdle()) stopSelf()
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
            ringWithoutService(applicationContext, message, deadline)
            if (previous == null) stopSelf()
            return
        }
        if (previous?.id == message.id) return
        ringer.stop()
        current = message
        CallState.setCurrent(message.id)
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
        val previousId = previous?.id
        val decision = CallGuards.skipOutcome(
            skipped = skipped.id,
            previous = previousId,
            before = ringingBefore,
            ringingNow = CallState.ringingId,
            hasEnded = CallState::hasEnded,
        )
        // Apply the restore with a compare-and-set: a fallback post on the FCM
        // thread may have taken the ringing id since the snapshot above.
        if (decision.applyRinging) CallState.setRingingIf(skipped.id, decision.ringing)
        if (decision.restoredEnded && decision.ringing != null) {
            CallState.setRingingIf(decision.ringing, null)
        }
        if (decision.claimFallback != null) {
            val claim = CallState.claimFallback(decision.claimFallback) {
                CallNotifications.cancelFallback(this)
            }
            // The fallback timed out quietly before; keep its missed note.
            if (CallGuards.shouldShowMissed(
                    missed = CallState.endedMissed(decision.claimFallback),
                    isTest = claim.message?.isTest == true,
                )
            ) {
                CallNotifications.showMissed(
                    this,
                    decision.claimFallback,
                    claim.message?.agentName ?: "Agent",
                    claim.message?.reason,
                )
            }
        }
        when {
            decision.stopService -> promoteAndStop()
            // The service's own call ended while unseen: stop it, with a missed note if it was missed.
            decision.finishPrevious && previousId != null -> finish(
                missed = CallState.endedMissed(previousId),
                id = previousId,
            )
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
            if (isIdle()) stopSelf()
            return
        }
        CallState.markEnded(message.id, missed = false)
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
                handler.post { if (isIdle()) stopSelf() }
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
            if (stop && message == null && isIdle()) stopSelf()
            return false
        }
        handler.removeCallbacks(timeout)
        ringer.stop()
        current = null
        message?.let { CallState.clearCurrent(it.id) }
        val endedId = message?.id ?: id
        if (endedId != null) CallState.setRingingIf(endedId, null)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (message != null) CallNotifications.cancelIncoming(this)
        val fallbackTarget = CallGuards.finishFallbackTarget(message?.id, endedId, CallState.fallbackOwnerId())
        if (fallbackTarget != null) {
            // A duplicate ring that couldn't promote posted this call's fallback
            // notification while `current` stayed this call, or the call itself
            // rang through fallback. Claim and cancel under one lock so a
            // fallback published for another call is not removed in the gap.
            CallState.claimFallback(fallbackTarget) { CallNotifications.cancelFallback(this) }
        } else if (message == null && endedId == null) {
            // No id at all: stop whatever ring path is up.
            CallState.claimFallback(null) { CallNotifications.cancelFallback(this) }
        }
        if (message != null && CallGuards.shouldShowMissed(missed, message.isTest)) {
            CallNotifications.showMissed(this, message.id, message.agentName, message.reason)
        }
        // A fallback B may still be ringing: keep the service until its own
        // timer or end push stops it.
        if (stop && isIdle()) stopSelf()
        return true
    }

    private fun isIdle(): Boolean =
        current == null &&
            CallState.currentId == null &&
            CallState.ringingId == null &&
            CallState.fallbackOwnerId() == null

    override fun onDestroy() {
        handler.removeCallbacks(timeout)
        ringer.stop()
        current?.let {
            CallState.setRingingIf(it.id, null)
            CallState.clearCurrent(it.id)
        }
        CallState.setCurrent(null)
        current = null
        super.onDestroy()
    }
}
