package io.github.daggerhashimoto.nerve.call

/**
 * Checks the ringing code makes before acting on a call, free of Android
 * types so the JVM unit tests cover them.
 */
object CallGuards {
    /**
     * Whether a stop, answer or decline for [id] applies to the call that is
     * ringing ([ringing]). A null [id] means "whatever rings"; with nothing
     * ringing there is nothing to protect. A command for another call (A's
     * decline queued behind B's ring) must not stop B.
     */
    fun appliesTo(id: String?, ringing: String?): Boolean = id == null || ringing == null || id == ringing

    /**
     * Whether a ring request should ring. A `call-ended` push can land between
     * `startForegroundService()` and the service handling the ring; it found no
     * ringing call to stop, so the service checks [hasEnded] itself.
     */
    fun shouldRing(hasEnded: Boolean, deadline: Long, now: Long): Boolean = !hasEnded && deadline > now

    /**
     * Which call rings after a ring for [skipped] is dropped because it ended
     * between being marked ringing and starting. [previous] is the call this
     * service was ringing; [before] what was marked ringing before [skipped]
     * (a call ringing through the fallback notification has no service call).
     * While [skipped] held the ringing id, an end for either of them stopped
     * nothing, so a candidate that has ended too is not brought back.
     */
    fun ringingAfterSkip(skipped: String, previous: String?, before: String?, hasEnded: (String) -> Boolean): String? =
        sequenceOf(previous, before).firstOrNull { it != null && it != skipped && !hasEnded(it) }

    /**
     * Whether the call [restored] ended in the gap between [ringingAfterSkip]
     * choosing it and the service marking it ringing again. Its `call-ended`
     * landed while the skipped call held the ringing id, so it saw another call
     * ringing and stopped nothing; the restored ring must be dropped too.
     */
    fun restoredCallEnded(restored: String?, hasEnded: (String) -> Boolean): Boolean =
        restored != null && hasEnded(restored)

    /**
     * Whether the fallback notification belongs to the call being finished.
     * Finishing service call A may leave fallback B ringing (another call owns
     * it), but a fallback A posted by a failed duplicate ring of A must go with
     * it, or it keeps ringing until its own timeout.
     */
    fun fallbackBelongsTo(owner: String?, callId: String?): Boolean =
        owner != null && owner == callId

    /**
     * Whether Answer may open the call after the phone unlocked. Unlocking takes
     * a while; the call may have timed out, been cancelled, or been answered
     * elsewhere meanwhile.
     */
    fun canAnswer(ringingId: String?, callId: String, deadline: Long, now: Long): Boolean =
        ringingId == callId && now < deadline
}
