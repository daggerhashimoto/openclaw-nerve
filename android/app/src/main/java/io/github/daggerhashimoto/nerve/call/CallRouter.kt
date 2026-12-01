package io.github.daggerhashimoto.nerve.call

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Process-wide call state: which call is ringing, plus a short memory of call
 * ids already rung or ended. FCM may deliver twice or out of order; a late
 * `call` after its `call-ended` must never ring, and a duplicate must not
 * restart the ring.
 */
object CallState {
    private const val REMEMBER = 32

    @Volatile
    var ringingId: String? = null
        private set

    /** The call the service is actually ringing, even when a fallback owns [ringingId]. */
    @Volatile
    var currentId: String? = null
        private set

    private val seen = LinkedHashSet<String>()

    /** Ended call ids, and whether each was missed (for a missed-call note shown later). */
    private val ended = LinkedHashMap<String, Boolean>()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private val main = Handler(Looper.getMainLooper())

    @Synchronized
    fun markSeen(id: String): Boolean {
        if (id in seen) return false
        seen += id
        trim(seen)
        return true
    }

    @Synchronized
    fun markEnded(id: String, missed: Boolean = false) {
        ended[id] = missed
        while (ended.size > REMEMBER) ended.remove(ended.keys.first())
    }

    @Synchronized
    fun hasEnded(id: String) = id in ended

    /** The call ended without being picked up (missed, cancelled or expired). */
    @Synchronized
    fun endedMissed(id: String) = ended[id] == true

    fun setRinging(id: String?) {
        synchronized(this) { ringingId = id }
        notifyRingingChanged()
    }

    /** The service started ringing [id], or null when it has no current call. */
    @Synchronized
    fun setCurrent(id: String?) {
        currentId = id
    }

    /** The service stopped ringing the call with [id], if it was the current one. */
    @Synchronized
    fun clearCurrent(id: String) {
        if (currentId == id) currentId = null
    }

    /**
     * Compare-and-set the ringing id. The restore path must not overwrite a
     * newer fallback ring posted from the FCM thread between its check and set.
     */
    fun setRingingIf(expected: String?, next: String?): Boolean {
        val applied = synchronized(this) {
            if (ringingId == expected) {
                ringingId = next
                true
            } else {
                false
            }
        }
        if (applied) notifyRingingChanged()
        return applied
    }

    private fun notifyRingingChanged() {
        main.post { listeners.forEach { it() } }
    }

    // Which call's notification is currently on the fallback path. The
    // fallback ring can be posted from the FCM thread while the service rings
    // another call, so cleanup must know whether 1004 is its own. The message
    // is kept so a missed fallback can name its agent and reason.
    private var fallbackOwner: String? = null
    private var fallbackMessage: CallMessage.Incoming? = null

    /** What a fallback claim did and, when it was ours, the call it described. */
    data class FallbackClaim(val granted: Boolean, val message: CallMessage.Incoming?)

    @Synchronized
    fun setFallback(message: CallMessage.Incoming) {
        fallbackOwner = message.id
        fallbackMessage = message
    }

    /** The call that posted fallback 1004, or null when none is tracked. */
    @Synchronized
    fun fallbackOwnerId(): String? = fallbackOwner

    @Synchronized
    fun clearFallback(id: String) {
        if (CallGuards.fallbackBelongsTo(fallbackOwner, id)) {
            fallbackOwner = null
            fallbackMessage = null
        }
    }

    /**
     * Claim [id]'s fallback for cleanup. A fallback owned by another call is
     * never taken; an untracked fallback is free to cancel.
     */
    @Synchronized
    fun takeFallback(id: String?): FallbackClaim {
        if (!CallGuards.claimsFallback(fallbackOwner, id)) return FallbackClaim(granted = false, message = null)
        val message = fallbackMessage
        fallbackOwner = null
        fallbackMessage = null
        return FallbackClaim(granted = true, message = message)
    }

    @Synchronized
    fun forgetFallback() {
        fallbackOwner = null
        fallbackMessage = null
    }

    /** Called on the main thread whenever the ringing call changes. */
    fun addListener(listener: () -> Unit) = listeners.add(listener)
    fun removeListener(listener: () -> Unit) = listeners.remove(listener)

    private fun trim(set: LinkedHashSet<String>) {
        while (set.size > REMEMBER) set.remove(set.first())
    }
}

/** Decides what a pushed message does. */
object CallRouter {
    fun handle(context: Context, message: CallMessage) {
        when (message) {
            is CallMessage.Incoming -> ring(context, message)
            is CallMessage.Ended -> {
                CallState.markEnded(message.id, message.wasMissed)
                // A fallback can ring while the service still holds another call,
                // and the service's own call can end while that fallback owns
                // ringingId. Ask the pure end decision who this end belongs to.
                val action = CallGuards.endAction(
                    current = CallState.currentId,
                    ringing = CallState.ringingId,
                    ended = message.id,
                    fallbackOwner = CallState.fallbackOwnerId(),
                )
                if (action != CallGuards.EndAction.IGNORE) IncomingCallService.end(context, message)
            }
        }
    }

    private fun ring(context: Context, message: CallMessage.Incoming) {
        if (CallState.hasEnded(message.id)) return
        if (!CallState.markSeen(message.id)) return
        val now = System.currentTimeMillis()
        val deadline = message.localDeadline(now)
        if (deadline <= now + 1_000) {
            // Arrived after the ring window: don't ring late, just say we missed it.
            if (!message.isTest) CallNotifications.showMissed(context, message.id, message.agentName, message.reason)
            return
        }
        IncomingCallService.ring(context, message, deadline)
    }
}
