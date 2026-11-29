package io.github.daggerhashimoto.nerve.call

import io.github.daggerhashimoto.nerve.push.PayloadCrypto
import org.json.JSONObject
import kotlin.math.abs

/**
 * Messages Nerve pushes to the app. Mirrors server/lib/native-push/payload.ts;
 * change both together.
 */
sealed class CallMessage {
    abstract val id: String
    abstract val agentId: String
    abstract val agentName: String
    abstract val sentAt: Long

    data class Incoming(
        override val id: String,
        /** A real agent call, or a test ring (no answer or decline actions on the server). */
        val isTest: Boolean,
        override val agentId: String,
        override val agentName: String,
        val reason: String,
        val critical: Boolean,
        val createdAt: Long,
        val ringUntil: Long,
        override val sentAt: Long,
        val answerPath: String?,
        val declinePath: String?,
    ) : CallMessage() {
        /**
         * When this phone should stop ringing. Uses the server's `ringUntil` when
         * the clocks roughly agree, otherwise the remaining ring time from now.
         * Never more than [MAX_RING_MS] away.
         */
        fun localDeadline(now: Long): Long {
            val deadline = if (abs(now - sentAt) <= CLOCK_SKEW_TOLERANCE_MS) ringUntil else now + (ringUntil - sentAt)
            return minOf(deadline, now + MAX_RING_MS)
        }

        fun toJson(): String = JSONObject()
            .put("v", 1)
            .put("type", if (isTest) "test" else "call")
            .put("id", id)
            .put("agentId", agentId)
            .put("agentName", agentName)
            .put("reason", reason)
            .put("urgency", if (critical) "critical" else "normal")
            .put("createdAt", createdAt)
            .put("ringUntil", ringUntil)
            .put("sentAt", sentAt)
            .apply {
                answerPath?.let { put("answerPath", it) }
                declinePath?.let { put("declinePath", it) }
            }
            .toString()
    }

    data class Ended(
        override val id: String,
        override val agentId: String,
        override val agentName: String,
        /** answered, declined, missed, cancelled or expired. */
        val state: String,
        val endedAt: Long,
        override val sentAt: Long,
    ) : CallMessage() {
        /** The operator never picked up: show a missed-call notification. */
        val wasMissed: Boolean get() = state == "missed" || state == "cancelled" || state == "expired"
    }

    companion object {
        const val CLOCK_SKEW_TOLERANCE_MS = 2 * 60 * 1000L
        const val MAX_RING_MS = 120 * 1000L
        private val ID_RE = Regex("^(call|test|local)_[A-Za-z0-9_-]{4,64}$")
        private val DECLINE_RE = Regex("^/api/calls/[A-Za-z0-9_%-]{4,96}/decline$")

        /** Parse a decrypted payload. Null for anything unexpected. */
        fun parse(json: String): CallMessage? = try {
            parseObject(JSONObject(json))
        } catch (_: Exception) {
            null
        }

        private fun parseObject(o: JSONObject): CallMessage? {
            if (o.optInt("v") != 1) return null
            val id = o.optString("id")
            if (!ID_RE.matches(id)) return null
            val agentId = o.optString("agentId").take(64)
            val agentName = o.optString("agentName").ifBlank { agentId.ifBlank { "Agent" } }.take(64)
            val sentAt = o.optLong("sentAt")
            return when (o.optString("type")) {
                "call", "test" -> {
                    val isTest = o.optString("type") == "test"
                    val answerPath = o.optString("answerPath").takeIf { it.isNotEmpty() }
                    val declinePath = o.optString("declinePath").takeIf { it.isNotEmpty() }
                    // Paths stay on the configured Nerve origin; anything else is dropped.
                    if (answerPath != null && !isSafeAppPath(answerPath)) return null
                    if (declinePath != null && !DECLINE_RE.matches(declinePath)) return null
                    Incoming(
                        id = id,
                        isTest = isTest,
                        agentId = agentId,
                        agentName = agentName,
                        reason = o.optString("reason").take(500),
                        critical = o.optString("urgency") == "critical",
                        createdAt = o.optLong("createdAt"),
                        ringUntil = o.optLong("ringUntil"),
                        sentAt = sentAt,
                        answerPath = answerPath,
                        declinePath = declinePath,
                    )
                }
                "call-ended" -> Ended(
                    id = id,
                    agentId = agentId,
                    agentName = agentName,
                    state = o.optString("state"),
                    endedAt = o.optLong("endedAt"),
                    sentAt = sentAt,
                )
                else -> null
            }
        }

        private fun isSafeAppPath(path: String): Boolean =
            path.startsWith("/") && !path.startsWith("//") && path.none { it.isWhitespace() || it == '\\' }

        /**
         * Open the FCM data map `{nerve, d, n, c}` with this installation's key.
         * [deviceId] is the id Nerve gave this phone; a payload for another id is
         * ignored (left over from a reinstall or a second registration).
         */
        fun open(data: Map<String, String>, deviceId: String?, key: ByteArray): CallMessage? {
            if (data["nerve"] != "1") return null
            val sealedFor = data["d"] ?: return null
            if (deviceId != null && sealedFor != deviceId) return null
            val nonce = data["n"] ?: return null
            val ciphertext = data["c"] ?: return null
            val json = try {
                PayloadCrypto.open(key, sealedFor, nonce, ciphertext)
            } catch (_: Exception) {
                return null
            }
            return parse(json)
        }
    }
}
