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

    private val seen = LinkedHashSet<String>()
    private val ended = LinkedHashSet<String>()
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
    fun markEnded(id: String) {
        ended += id
        trim(ended)
    }

    @Synchronized
    fun hasEnded(id: String) = id in ended

    fun setRinging(id: String?) {
        ringingId = id
        main.post { listeners.forEach { it() } }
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
                CallState.markEnded(message.id)
                if (CallState.ringingId == message.id) IncomingCallService.end(context, message)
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
