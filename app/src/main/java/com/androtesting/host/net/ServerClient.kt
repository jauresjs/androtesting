package com.androtesting.host.net

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.androtesting.host.BuildConfig
import com.androtesting.host.runner.Keep
import com.androtesting.host.runner.Reuse
import com.androtesting.host.setup.SetupPrefs
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** The test was cancelled, or given to another phone. Stop it. */
class JobGoneException : Exception("this test is no longer ours")

/** The server does not know this phone. */
class NotJoinedException : Exception("the server does not recognise this phone")

/** The server has a problem or wants us to slow down; [message] can be shown. Worth trying again later. */
class ServerBusyException(message: String) : IOException(message)

/** The server understood us and said no; asking again will not help. */
class ServerRefusedException(message: String) : Exception(message)

/** [play]: the package of an app to install from Google Play; there is no file to download then. */
class Job(
    val id: String, val script: String, val appSize: Long, val appSha256: String,
    val keep: Keep? = null, val reuse: Reuse? = null, val play: String? = null,
)

/** Amounts are in hundredths of [currency], an ISO code such as USD. */
data class Money(val amount: Long, val currency: String)
data class Period(val ms: Long, val tests: Int, val keptMs: Long)
data class Day(val day: String, val ms: Long)
/** A payment the admin made and recorded; [month] is the month of work it pays for, as 2026-11. */
data class Payout(val id: String, val money: Money, val month: String?, val paid: Long, val note: String)
data class Earnings(
    val thisMonth: Period, val lastMonth: Period, val allTime: Period,
    val days: List<Day>, val paid: List<Money>, val payouts: List<Payout>,
    /** What the host can cash out once it reaches [minCashout]. */
    val balance: Money = usd(0), val minCashout: Money = MIN_CASHOUT, val cashoutAsked: Boolean = false,
)

fun usd(cents: Long) = Money(cents, "USD")
/** Shown before the server has answered; the server has the last word on both. */
val SETUP_BONUS = usd(100)
val MIN_CASHOUT = usd(500)

/** What Google's sign-in needs, from our server. */
class SignInStart(val clientId: String, val nonce: String)

/** [approved]: false while the host's account waits for approval, so no tests come. */
class SyncReply(val kept: List<KeptOnServer>, val approved: Boolean)

/** A kept app the server says this phone should still have, with how long it has left. */
class KeptOnServer(val id: String, val pkg: String, val leftMs: Long)

/**
 * Talks to our server. Outgoing HTTP only, so it works on mobile data and behind any router.
 * Blocking: never call it on the main thread. Network trouble is an IOException.
 */
class ServerClient(context: Context) {

    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences("server", Context.MODE_PRIVATE)
    private val token get() = prefs.getString(KEY_TOKEN, null)

    @Volatile private var poll: HttpURLConnection? = null

    val joined get() = token != null

    /** The Google account this phone works for. Null on a phone that joined before accounts existed. */
    val account: String? get() = prefs.getString(KEY_ACCOUNT, null)

    /** The server stopped accepting our access. We keep trying it, and offer to sign in again. */
    var rejected: Boolean
        get() = prefs.getBoolean(KEY_REJECTED, false)
        set(value) { if (value != rejected) prefs.edit().putBoolean(KEY_REJECTED, value).apply() }

    val signedIn get() = joined && account != null && !rejected

    fun startSignIn(): SignInStart {
        val r = request("POST", "/v1/phone/signin/start", auth = false)!!
        return SignInStart(r.getString("clientId"), r.getString("nonce"))
    }

    /**
     * Trades Google's signed token for this phone's own access. Also sends the model, the Android
     * version, and a hash that is the same after a reinstall, so the host gets their record back.
     * True if the setup bonus can still be earned.
     */
    fun signIn(idToken: String, nonce: String): Boolean {
        val body = JSONObject().put("idToken", idToken).put("nonce", nonce)
            .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
            .put("android", Build.VERSION.RELEASE.substringBefore('.').toIntOrNull() ?: 0)
            .put("device", deviceHash())
            .put("emulator", Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish" || Build.HARDWARE.contains("vbox"))
        // A phone that joined before accounts existed shows its old access, and keeps its record.
        val r = request("POST", "/v1/phone/signin", json = body, auth = joined)!!
        val bonus = r.optBoolean("bonus", true)
        SetupPrefs(app).bonusOffered = bonus
        prefs.edit().putString(KEY_TOKEN, r.getString("token")).putString(KEY_ACCOUNT, r.getString("email")).putBoolean(KEY_REJECTED, false).commit()
        return bonus
    }

    private fun deviceHash(): String {
        val id = Settings.Secure.getString(app.contentResolver, Settings.Secure.ANDROID_ID).orEmpty()
        return MessageDigest.getInstance("SHA-256").digest("androtesting:$id".toByteArray()).joinToString("") { "%02x".format(it) }
    }

    /** Waits up to about 25 s for a test. Null: none yet, ask again. */
    fun next(): Job? {
        val r = request("POST", "/v1/phone/next", polling = true) ?: return null
        val app = r.optJSONObject("app")
        val keep = r.optJSONObject("keep")?.let { Keep(it.getString("id"), it.getLong("ms")) }
        val reuse = r.optJSONObject("reuse")?.let { Reuse(it.getString("id"), it.getString("package")) }
        val play = r.optJSONObject("play")?.getString("package")
        return Job(r.getString("job"), r.getString("script"), app?.getLong("size") ?: 0, app?.getString("sha256") ?: "", keep, reuse, play)
    }

    /**
     * Checks in between tests: says whether the host lets apps stay and which kept apps were
     * removed, and gets back the kept apps this phone should still have.
     */
    /** [playOnly]: this is the Google Play version of the app, which tests only apps from Google Play. */
    fun sync(allowKeep: Boolean, removed: JSONArray, play: Boolean, playOnly: Boolean): SyncReply {
        val body = JSONObject().put("allowKeep", allowKeep).put("removed", removed).put("play", play).put("playOnly", playOnly)
        val r = request("POST", "/v1/phone/sync", json = body)!!
        val list = r.getJSONArray("installs")
        val kept = (0 until list.length()).map { i ->
            val o = list.getJSONObject(i)
            KeptOnServer(o.getString("id"), o.getString("package"), o.getLong("leftMs"))
        }
        return SyncReply(kept, r.optBoolean("approved", true))
    }

    /** Hangs up a waiting [next], so a phone that just locked is not handed a test. */
    fun stopWaiting() {
        poll?.let { runCatching { it.disconnect() } }
    }

    /** Everything the host's dashboard shows: work this month, last month and in all, each recent day, and payments. */
    fun earnings(): Earnings {
        val r = request("GET", "/v1/phone/earnings")!!
        fun period(key: String) = r.getJSONObject(key).let { Period(it.getLong("ms"), it.getInt("tests"), it.optLong("keptMs")) }
        val days = r.getJSONArray("days").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { Day(it.getString("day"), it.getLong("ms")) } }
        val paid = r.getJSONArray("paid").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { Money(it.getLong("amount"), it.getString("currency")) } }
        val payouts = r.getJSONArray("payouts").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }.map {
            Payout(it.getString("id"), Money(it.getLong("amount"), it.getString("currency")),
                it.optString("month").takeIf { m -> m.isNotEmpty() && m != "null" }, it.getLong("paid"), it.optString("note"))
        }
        return Earnings(period("thisMonth"), period("lastMonth"), period("allTime"), days, paid, payouts,
            usd(r.optLong("balance")), usd(r.optLong("minCashout", MIN_CASHOUT.amount)), !r.isNull("cashoutAsked"))
    }

    /** Every setup step is done and the terms accepted. The server gives the bonus once, however often we ask. */
    fun setupDone(terms: Int): Money =
        usd(request("POST", "/v1/phone/setup-done", json = JSONObject().put("terms", terms))!!.getLong("bonus"))

    /** Asks to be paid the balance. Refused while it is under the minimum. */
    fun cashOut() { request("POST", "/v1/phone/cashout") }

    /** Minutes of testing this phone did this month and last month: what its host is paid for. */
    fun usage(): Pair<Double, Double> {
        val r = request("GET", "/v1/phone/usage")!!
        fun minutes(key: String) = r.getJSONObject(key).getLong("ms") / 60_000.0
        return minutes("thisMonth") to minutes("lastMonth")
    }

    fun alive(job: Job) { request("POST", "/v1/phone/jobs/${job.id}/alive") }

    fun sendScreenshot(job: Job, file: File) {
        request("PUT", "/v1/phone/jobs/${job.id}/screenshots/${file.name}", raw = file.readBytes())
    }

    fun sendResult(job: Job, result: JSONObject) { request("POST", "/v1/phone/jobs/${job.id}/result", json = result) }

    suspend fun downloadApp(job: Job, to: File) {
        val c = open("GET", "/v1/phone/jobs/${job.id}/app")
        try {
            failUnlessOk(c)
            val sha = MessageDigest.getInstance("SHA-256")
            var size = 0L
            c.inputStream.use { input ->
                to.outputStream().use { out ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buffer)
                        if (n < 0) break
                        size += n
                        if (size > job.appSize) throw IOException("the app is larger than announced")
                        sha.update(buffer, 0, n)
                        out.write(buffer, 0, n)
                    }
                }
            }
            val hash = sha.digest().joinToString("") { "%02x".format(it) }
            if (size != job.appSize || hash != job.appSha256) throw IOException("the app arrived damaged")
        } finally {
            c.disconnect()
        }
    }

    private fun request(
        method: String, path: String, json: JSONObject? = null, raw: ByteArray? = null,
        auth: Boolean = true, polling: Boolean = false,
    ): JSONObject? {
        val c = open(method, path, auth)
        if (polling) poll = c
        try {
            if (method != "GET") {
                val body = raw ?: json?.toString()?.toByteArray() ?: ByteArray(0)
                c.doOutput = true
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            failUnlessOk(c)
            if (c.responseCode == HttpURLConnection.HTTP_NO_CONTENT) return null
            return try {
                JSONObject(c.inputStream.use { it.readBytes() }.decodeToString())
            } catch (e: org.json.JSONException) {
                throw IOException("unexpected reply", e) // a Wi-Fi login page, for example
            }
        } finally {
            if (polling) poll = null
            c.disconnect()
        }
    }

    private fun open(method: String, path: String, auth: Boolean = true): HttpURLConnection {
        val c = URL(BuildConfig.SERVER_URL + path).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.connectTimeout = 15_000
        c.readTimeout = 40_000 // longer than the server holds a poll
        c.instanceFollowRedirects = false // never carry our token to another address
        if (auth) c.setRequestProperty("Authorization", "Bearer ${token ?: throw NotJoinedException()}")
        return c
    }

    private fun failUnlessOk(c: HttpURLConnection) {
        val status = c.responseCode
        if (status in 200..299) return
        when {
            status == 401 -> throw NotJoinedException()
            status == 409 -> throw JobGoneException()
            status in 400..499 && status != 408 && status != 429 -> throw ServerRefusedException(errorOf(c) ?: "error $status")
            else -> throw ServerBusyException(errorOf(c) ?: "the server answered $status")
        }
    }

    private fun errorOf(c: HttpURLConnection): String? =
        runCatching { JSONObject(c.errorStream.use { it.readBytes() }.decodeToString()).getString("error") }.getOrNull()

    private companion object {
        const val KEY_TOKEN = "token"
        const val KEY_ACCOUNT = "account"
        const val KEY_REJECTED = "rejected"
    }
}
