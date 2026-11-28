package io.github.daggerhashimoto.nerve

import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Small JSON client for Nerve's API, authenticated with the WebView's session
 * cookie, so the app has a single login.
 *
 * Read the cookie on the main thread ([sessionCookie]) and run [request] on
 * [io]: the first `CookieManager` call can load WebView, which wants the UI
 * thread, and network calls can't run there.
 */
object NerveApi {
    val io = Executors.newFixedThreadPool(2)
    private val main = Handler(Looper.getMainLooper())

    data class Response(val code: Int, val body: JSONObject?) {
        val ok: Boolean get() = code in 200..299
        val error: String
            get() = body?.optString("error")?.takeIf { it.isNotBlank() } ?: "HTTP $code"
    }

    /** The cookie header for [origin], or null when signed out. Main thread only. */
    fun sessionCookie(origin: String): String? {
        check(Looper.myLooper() == Looper.getMainLooper()) { "read cookies on the main thread" }
        return CookieManager.getInstance().getCookie(origin)?.takeIf { it.isNotBlank() }
    }

    /** Blocking request. Throws [IOException] when Nerve can't be reached. */
    fun request(origin: String, cookie: String?, method: String, path: String, body: JSONObject? = null): Response {
        val url = NerveOrigin.resolve(origin, path) ?: throw IOException("bad path")
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 8_000
            connection.readTimeout = 10_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "NerveAndroid/${BuildConfig.VERSION_NAME}")
            if (cookie != null) connection.setRequestProperty("Cookie", cookie)
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            val stream = if (code >= 400) connection.errorStream else connection.inputStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
            val json = try {
                if (text.isBlank()) null else JSONObject(text)
            } catch (_: Exception) {
                null
            }
            return Response(code, json)
        } finally {
            connection.disconnect()
        }
    }

    /** Run [request] off the main thread and deliver the result on it. */
    fun async(
        origin: String,
        method: String,
        path: String,
        body: JSONObject? = null,
        callback: (Result<Response>) -> Unit,
    ) {
        val cookie = sessionCookie(origin)
        io.execute {
            val result = runCatching { request(origin, cookie, method, path, body) }
            main.post { callback(result) }
        }
    }
}
