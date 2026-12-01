package io.github.daggerhashimoto.nerve.call

/**
 * The one fallback notification and the call that owns it. Publishing a
 * fallback and claiming-then-cancelling one are serialized on the same lock:
 * a claim for A cannot cancel the notification of B that was published while
 * A's cancel was in flight.
 */
class FallbackRegistry {
    data class Claim(val granted: Boolean, val message: CallMessage.Incoming?)

    private var owner: String? = null
    private var message: CallMessage.Incoming? = null

    /** Publish [call]'s notification while holding the registry lock. */
    @Synchronized
    fun publish(call: CallMessage.Incoming, publish: () -> Unit) {
        owner = call.id
        message = call
        publish()
    }

    @Synchronized
    fun ownerId(): String? = owner

    /**
     * Claim [id]'s fallback, run [cancel] while still holding the lock, and
     * return the call it described. A fallback owned by another call is never
     * taken; an untracked fallback is free to cancel.
     */
    @Synchronized
    fun claim(id: String?, cancel: () -> Unit): Claim {
        if (!CallGuards.claimsFallback(owner, id)) return Claim(granted = false, message = null)
        val claimed = message
        owner = null
        message = null
        cancel()
        return Claim(granted = true, message = claimed)
    }

    /** Forget the fallback and stop its notification atomically. */
    @Synchronized
    fun forget(cancel: () -> Unit) {
        owner = null
        message = null
        cancel()
    }

    @Synchronized
    fun clear(id: String) {
        if (CallGuards.fallbackBelongsTo(owner, id)) {
            owner = null
            message = null
        }
    }
}
