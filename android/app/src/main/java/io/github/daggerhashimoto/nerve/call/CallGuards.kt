package io.github.daggerhashimoto.nerve.call

/**
 * Checks the ringing code makes before acting on a call, free of Android
 * types so the JVM unit tests cover them.
 */
object CallGuards {
    /** What a `call-ended` push should do to the ringing/service state. */
    enum class EndAction {
        /** The ended call is the service's current call: finish it. */
        FINISH_CURRENT,

        /** No service call is current: the ended call rang through fallback 1004. */
        FINISH_FALLBACK,

        /** The service rings another call: stop the ended call's fallback, leave the service call. */
        CANCEL_FALLBACK,

        /** The ended call is not ringing here. */
        IGNORE,
    }

    /** The decisions `IncomingCallService.skipEnded` makes, in one testable value. */
    data class SkipOutcome(
        /** The captured ringing id was the skipped call, so the restore may be applied. */
        val applyRinging: Boolean,
        /** The call to mark ringing again, if any. */
        val ringing: String?,
        /** That call ended in the racing gap and must not stay ringing. */
        val restoredEnded: Boolean,
        /** A fallback call to claim and cancel: restored, ended, and not the service's call. */
        val claimFallback: String?,
        /** The service's own previous call ended while unseen. */
        val finishPrevious: Boolean,
        /** The service had no call before the skipped one, so it only has to promote and stop. */
        val stopService: Boolean,
    )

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
     * The full restore decision for a skipped ring. [ringingNow] is the id the
     * service observed before applying the restore; it differs from [skipped]
     * when a fallback post on the FCM thread took the id first, in which case
     * that newer ring must be preserved.
     */
    fun skipOutcome(
        skipped: String,
        previous: String?,
        before: String?,
        ringingNow: String?,
        hasEnded: (String) -> Boolean,
    ): SkipOutcome {
        val restore = ringingAfterSkip(skipped, previous, before, hasEnded)
        val restoredEnded = restoredCallEnded(restore, hasEnded)
        return SkipOutcome(
            applyRinging = ringingNow == skipped,
            ringing = restore,
            restoredEnded = restoredEnded,
            claimFallback = if (restoredEnded && restore != null && restore != previous) restore else null,
            finishPrevious = previous != null && (previous != restore || restoredEnded),
            stopService = previous == null,
        )
    }

    /** What to do with the ring id when a fallback B ends or times out. */
    data class FallbackEnd(
        /** The captured ringing id was B, so the restore may be applied. */
        val applyRinging: Boolean,
        /** A (the service's current call) when it is still active, else null. */
        val ringing: String?,
        /** A when it ended too: finish it instead of restoring it. */
        val finishCurrent: String?,
    )

    /**
     * When fallback B ends while service call A is current, B had replaced A
     * in `ringingId`. Restore A only while it is still active; if A ended too,
     * finish A. [ringingNow] is the observed id, so a newer C is not clobbered.
     */
    fun afterFallbackEnds(
        current: String?,
        fallback: String,
        ringingNow: String?,
        hasEnded: (String) -> Boolean,
    ): FallbackEnd {
        val applyRinging = ringingNow == fallback
        if (current == fallback) {
            // The fallback is an extra notification for the service's same call.
            // Its deadline must not stop that call while it is still active; if
            // the call ended too, finish it.
            return if (hasEnded(current)) {
                FallbackEnd(applyRinging = applyRinging, ringing = null, finishCurrent = current)
            } else {
                FallbackEnd(applyRinging = false, ringing = current, finishCurrent = null)
            }
        }
        if (current == null) {
            return FallbackEnd(applyRinging = applyRinging, ringing = null, finishCurrent = null)
        }
        if (hasEnded(current)) {
            return FallbackEnd(applyRinging = applyRinging, ringing = null, finishCurrent = current)
        }
        return FallbackEnd(applyRinging = applyRinging, ringing = current, finishCurrent = null)
    }

    /**
     * Whether a `call-ended` push for [ended] should finish, cancel a fallback,
     * or be ignored. A fallback B can ring while the service's call A is still
     * current: B's push must cancel B, not reach A. [fallbackOwner] is the call
     * that posted the current fallback notification.
     */
    fun endAction(current: String?, ringing: String?, ended: String?, fallbackOwner: String?): EndAction = when {
        ended == null -> EndAction.IGNORE
        ended == current -> EndAction.FINISH_CURRENT
        ended == fallbackOwner -> if (current == null) EndAction.FINISH_FALLBACK else EndAction.CANCEL_FALLBACK
        ended == ringing -> if (current == null) EndAction.FINISH_FALLBACK else EndAction.CANCEL_FALLBACK
        else -> EndAction.IGNORE
    }

    /**
     * Whether a fallback notification may be claimed for [callId]. A null
     * [owner] means no fallback is tracked (safe to cancel), and a null
     * [callId] means "whatever rings". A fallback owned by another call is
     * never taken.
     */
    fun claimsFallback(owner: String?, callId: String?): Boolean =
        callId == null || owner == null || owner == callId

    /**
     * The id whose fallback `finish` may claim, or null when the current
     * fallback is owned by another call (and must be left alone).
     */
    fun finishFallbackTarget(messageId: String?, endedId: String?, owner: String?): String? {
        val target = messageId ?: endedId ?: return null
        return target.takeIf { claimsFallback(owner, it) }
    }

    /** Whether a missed call should leave a notification (test rings don't). */
    fun shouldShowMissed(missed: Boolean, isTest: Boolean): Boolean = missed && !isTest

    /**
     * Whether a fallback ring's deadline timer should post a missed-call
     * notification. If the fallback was already claimed (answered, declined,
     * cancelled, or replaced), [claimedMessage] is null and no missed note is shown.
     */
    fun shouldShowFallbackMissed(claimedMessage: CallMessage.Incoming?, hasEnded: Boolean): Boolean =
        claimedMessage != null && !hasEnded && shouldShowMissed(missed = true, isTest = claimedMessage.isTest)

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
