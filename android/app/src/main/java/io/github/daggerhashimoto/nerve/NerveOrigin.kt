package io.github.daggerhashimoto.nerve

import java.net.URI

/**
 * The Nerve server origin (`https://host[:port]`) and the only place paths are
 * turned into URLs. Pure Kotlin so it is covered by JVM unit tests.
 */
object NerveOrigin {
    private val answerPath = Regex("""/\?call=(call_[A-Za-z0-9_-]{8,64})&action=answer""")

    /** Only the exact same-origin notification link is eligible for in-page delivery. */
    fun answerId(origin: String, url: String): String? {
        if (!url.startsWith(origin)) return null
        return answerPath.matchEntire(url.removePrefix(origin))?.groupValues?.get(1)
    }

    /** Normalise user input to an https origin, or null when it isn't one. */
    fun normalize(input: String): String? {
        var text = input.trim()
        if (text.isEmpty()) return null
        if (!text.contains("://")) text = "https://$text"
        val uri = try {
            URI(text)
        } catch (_: Exception) {
            return null
        }
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        val host = uri.host?.lowercase() ?: return null
        if (host.isEmpty() || uri.rawUserInfo != null) return null
        val port = if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}"
        return "https://$host$port"
    }

    /** True when [url] is on [origin] (scheme, host and port). */
    fun isSameOrigin(origin: String, url: String?): Boolean {
        if (url == null) return false
        val uri = try {
            URI(url)
        } catch (_: Exception) {
            return false
        }
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val port = if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}"
        return "https://${uri.host?.lowercase()}$port" == origin
    }

    /**
     * A relative app path (`/…`, not `//…`) resolved on [origin]. Anything else,
     * including absolute URLs from a push or an intent, is refused.
     */
    fun resolve(origin: String, path: String?): String? {
        if (path == null || !path.startsWith("/") || path.startsWith("//") || path.contains('\\')) return null
        if (path.any { it.isWhitespace() || it.isISOControl() }) return null
        return origin + path
    }
}
