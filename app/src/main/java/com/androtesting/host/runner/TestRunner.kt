package com.androtesting.host.runner

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.androtesting.host.BuildConfig
import com.androtesting.host.display.HiddenDisplayClient
import com.androtesting.host.display.TestAvailability
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

enum class Outcome {
    /** Every step passed. */
    PASSED,
    /** A step failed or the app crashed: the app's (or the script's) problem. */
    FAILED,
    /** The phone was locked or lost mid-run: nobody's fault, run it again. */
    INTERRUPTED,
    /** Not started: bad script, or the host already has this app. */
    REFUSED,
    /** The runner itself could not do its job. */
    ERROR,
}

/** Leave the app on the phone after a pass or fail, for [ms]. [id] names it to the server. */
class Keep(val id: String, val ms: Long)

/** Run on an app kept from an earlier test instead of installing one. */
class Reuse(val id: String, val pkg: String)

/**
 * Runs one app plus one [TestScript] on the hidden display, then removes the app, unless the
 * test asked to keep it ([Keep]) or runs on a kept one ([Reuse]).
 *
 * Never touches an app the host already has: a test could change the host's data in it.
 * One run at a time. Results go to [outDir]: result.json and numbered screenshots.
 */
class TestRunner(context: Context) {

    private val app = context.applicationContext
    private val shell = Helper

    private class StepFailed(message: String) : Exception(message)
    private class Interrupted(message: String) : Exception(message)
    private class Refused(message: String) : Exception(message)

    suspend fun run(
        apk: File?, script: String, outDir: File, keep: Keep? = null, reuse: Reuse? = null, play: String? = null,
    ): JSONObject = withContext(Dispatchers.IO) {
        outDir.deleteRecursively()
        outDir.mkdirs()
        val started = SystemClock.elapsedRealtime()
        val log = JSONArray()
        val report = JSONObject()
        val (outcome, message) = if (!lockSoon()) {
            Outcome.INTERRUPTED to "another test is running"
        } else try {
            execute(apk, script, outDir, log, report, keep, reuse, play)
        } finally {
            busy.unlock()
        }
        report.put("outcome", outcome.name).put("message", message)
            .put("durationMs", SystemClock.elapsedRealtime() - started).put("steps", log)
        // Renamed into place, so whoever is waiting for it never reads half a file.
        val partial = File(outDir, "result.part").apply { writeText(report.toString(2)) }
        check(partial.renameTo(File(outDir, "result.json"))) { "could not save the result" }
        Log.i(TAG, "${report.optString("package")}: $outcome $message")
        report
    }

    private suspend fun execute(
        apk: File?, script: String, outDir: File, log: JSONArray, report: JSONObject, keep: Keep?, reuse: Reuse?, play: String?,
    ): Pair<Outcome, String> {
        var installed: String? = null
        var label: String? = null
        val lockCount = TestAvailability.interruptions
        fun wasInterrupted() = TestAvailability.interruptions != lockCount || !TestAvailability.canRun()

        val result = try {
            val steps = try {
                TestScript.parse(script)
            } catch (e: ScriptException) {
                throw Refused(e.message!!)
            }
            connect()
            if (!TestAvailability.canRun()) throw Interrupted("the phone is locked or asleep")
            removeLeftovers(app)

            val pkg: String
            if (reuse != null) {
                pkg = reuse.pkg
                report.put("package", pkg)
                val mine = KeptApps.byId(app, reuse.id)
                if (mine == null || mine.pkg != pkg || !isInstalled(pkg)) {
                    if (mine != null) { // the host removed it in the phone's settings
                        KeptApps.forget(app, reuse.id)
                        KeptApps.noteRemoved(app, reuse.id, byHost = true)
                    }
                    throw Refused("the kept app is no longer on this phone")
                }
                // Its screens may be open on the host's own screen (a tapped notification): close
                // them, so the test opens it on the hidden display. Its background work keeps running.
                closeScreens(pkg)
            } else if (play != null) {
                if (keep != null && !KeptApps.allowed(app)) throw Refused("this phone does not keep apps after a test")
                if (!PACKAGE.matches(play)) throw Refused("invalid package name")
                pkg = play
                report.put("package", pkg)
                // Never the host's own copy: its data is theirs, and it must stay after the test.
                if (isInstalled(pkg)) throw Refused("$pkg is already on this phone")
                installed = pkg // from here on, removed after the test even if the install is cut short
                installFromPlay(pkg, ::wasInterrupted)
                label = labelOf(File(shell.exec("pm path $pkg").stdout.lines().first().removePrefix("package:").trim()))
            } else {
                // The Google Play version never installs an app from anywhere but Google Play.
                if (BuildConfig.PLAY_ONLY) throw Refused("this phone takes only apps from Google Play")
                if (keep != null && !KeptApps.allowed(app)) throw Refused("this phone does not keep apps after a test")
                pkg = packageOf(apk ?: error("no app to install"))
                report.put("package", pkg)
                if (isInstalled(pkg)) throw Refused("$pkg is already on this phone")
                install(apk, pkg)
                installed = pkg
                label = labelOf(apk)
            }

            val since = shell.exec("date '+%m-%d %H:%M:%S.000'").stdout
            HiddenDisplayClient.create()
            val deadline = SystemClock.elapsedRealtime() + MAX_RUN_MS
            steps.forEachIndexed { i, step ->
                val entry = JSONObject().put("line", step.line).put("step", step.source)
                log.put(entry)
                val t0 = SystemClock.elapsedRealtime()
                try {
                    currentCoroutineContext().ensureActive() // the server may have taken the test back
                    if (wasInterrupted()) throw Interrupted("the phone was locked during the test")
                    if (t0 > deadline) throw StepFailed("the test ran longer than ${MAX_RUN_MS / 60_000} minutes")
                    perform(step, pkg, i + 1, outDir, entry, ::wasInterrupted)
                    // A lock during the step makes its result worthless, above all on the last step.
                    if (wasInterrupted()) throw Interrupted("the phone was locked during the test")
                    checkApp(pkg, since)
                    entry.put("ok", true)
                } catch (t: Throwable) {
                    entry.put("ok", false).put("error", t.message)
                    if (wasInterrupted()) throw Interrupted("the phone was locked during the test")
                    if (!HiddenDisplayClient.connected) throw Interrupted("lost the connection to the phone's test service")
                    if (!entry.has("screenshot")) runCatching { screenshot(i + 1, outDir, entry) }
                    // A missing button is often just the symptom of a crash; report the cause.
                    if (t !is StepFailed) crashOf(pkg, since)?.let { entry.put("error", it); throw StepFailed(it) }
                    throw StepFailed("line ${step.line}: ${t.message}")
                } finally {
                    entry.put("ms", SystemClock.elapsedRealtime() - t0)
                }
            }
            Outcome.PASSED to "${steps.size} steps passed"
        } catch (e: Refused) {
            Outcome.REFUSED to e.message!!
        } catch (e: StepFailed) {
            Outcome.FAILED to e.message!!
        } catch (e: Interrupted) {
            Outcome.INTERRUPTED to e.message!!
        } catch (e: Exception) {
            Log.w(TAG, "runner error", e)
            Outcome.ERROR to (e.message ?: e.toString())
        } finally {
            runCatching { HiddenDisplayClient.remove() }
        }
        val pkg = installed ?: return result
        if (keep != null && (result.first == Outcome.PASSED || result.first == Outcome.FAILED)) {
            // Removing the display closed its screens without stopping the app, so a service it
            // started keeps running. The server learns of it from the result; if the result never
            // gets there, the next check-in removes the app.
            KeptApps.add(app, KeptApps.Kept(keep.id, pkg, System.currentTimeMillis() + keep.ms, label ?: pkg))
            prefs(app).edit().remove(KEY_INSTALLED).commit()
            report.put("kept", true)
            return result
        }
        val clean = runCatching { uninstall(app, pkg) }.getOrDefault(false)
        report.put("uninstalled", clean)
        return result
    }

    /**
     * Installs [pkg] with the phone's own Google Play, on the hidden display: opens its page there
     * in a screen of its own (so the host's Play, if open, is left alone), presses Install and
     * waits. Paid, unavailable or incompatible apps have no Install button: refused, so another
     * phone can try.
     */
    private suspend fun installFromPlay(pkg: String, interrupted: () -> Boolean) {
        if (!hasPlay(app)) throw Refused("Google Play is not on this phone")
        prefs(app).edit().putString(KEY_INSTALLED, pkg).commit() // cleaned up even after a crash
        HiddenDisplayClient.create()
        try {
            // NEW_TASK | MULTIPLE_TASK: a new screen on the hidden display, never Play's existing one.
            val out = HiddenDisplayClient.launch("$PLAY_ACTIVITY -a android.intent.action.VIEW -d 'market://details?id=$pkg' -f 0x18000000")
            if ("Error" in out || "Exception" in out) error("Google Play did not open: $out")
            var pressed = false
            var shown = ""
            val offerBy = SystemClock.elapsedRealtime() + PLAY_OFFER_MS
            while (!pressed) {
                if (interrupted()) throw Interrupted("the phone was locked during the test")
                shown = runCatching { HiddenDisplayClient.uiDump() }.getOrDefault("")
                val texts = shown.lines().map { it.substringAfter(" text=", "").trim() }
                if (texts.any { it.equals("Sign in", ignoreCase = true) }) throw Refused("Google Play is not signed in on this phone")
                val word = texts.firstOrNull { t -> INSTALL_WORDS.any { it.equals(t, ignoreCase = true) } }
                if (word != null) {
                    HiddenDisplayClient.uiClick(word)
                    pressed = true
                } else if (SystemClock.elapsedRealtime() > offerBy) {
                    throw Refused("Google Play did not offer to install $pkg on this phone: it may be paid, not sold in this country, or not made for this phone")
                } else delay(1_000)
            }
            val doneBy = SystemClock.elapsedRealtime() + PLAY_INSTALL_MS
            while (!isInstalled(pkg)) {
                currentCoroutineContext().ensureActive()
                if (interrupted()) throw Interrupted("the phone was locked during the test")
                if (SystemClock.elapsedRealtime() > doneBy) error("Google Play did not finish installing $pkg in ${PLAY_INSTALL_MS / 60_000} minutes")
                delay(1_000)
            }
        } finally {
            // Removing the display closes Play's screen on it; the test gets a fresh display.
            runCatching { HiddenDisplayClient.remove() }
        }
    }

    /** Closes every screen of [pkg] without stopping its process. */
    private fun closeScreens(pkg: String) {
        val tasks = mutableSetOf<String>()
        shell.exec("dumpsys activity activities").stdout.lineSequence().forEach { line ->
            TASK.find(line)?.takeIf { " $pkg/" in line || "A=$pkg" in line || ":$pkg" in line }?.let { tasks += it.groupValues[1] }
        }
        tasks.forEach { shell.exec("am stack remove $it") }
        if (tasks.isNotEmpty()) Log.i(TAG, "closed ${tasks.size} screen(s) of $pkg")
    }

    /** Waits a little: right after a restart, [cleanUpAfterRestart] may still be at work. */
    private suspend fun lockSoon() = withTimeoutOrNull(20_000L) { busy.lock(); true } ?: false

    private suspend fun connect() {
        repeat(CONNECT_TRIES) { attempt ->
            if (Helper.ensureRunning()) return
            Log.w(TAG, "helper did not start, attempt ${attempt + 1}")
            delay(2_000)
        }
        error("the helper did not start: is Wireless debugging on?")
    }

    private suspend fun perform(
        step: Step, pkg: String, n: Int, outDir: File, entry: JSONObject, interrupted: () -> Boolean,
    ) {
        when (step) {
            is Step.Open -> open(pkg)
            is Step.Type -> HiddenDisplayClient.uiSetText(step.into, step.text)
            is Step.Tap -> {
                HiddenDisplayClient.uiClick(step.target)
                delay(SETTLE_MS)
            }
            is Step.Check -> if (!HiddenDisplayClient.uiWaitFor(step.target, step.visible, CHECK_TIMEOUT_MS)) {
                throw StepFailed(if (step.visible) "\"${step.target}\" is not visible" else "\"${step.target}\" is still visible")
            }
            is Step.Wait -> {
                // Short naps, so a lock ends the wait at once.
                val end = SystemClock.elapsedRealtime() + step.seconds * 1000L
                while (!interrupted()) {
                    val left = end - SystemClock.elapsedRealtime()
                    if (left <= 0) break
                    delay(minOf(left, 500L))
                }
            }
            is Step.Screenshot -> {
                delay(SETTLE_MS)
                screenshot(n, outDir, entry)
            }
        }
    }

    private suspend fun open(pkg: String) {
        val component = shell.exec(
            "cmd package resolve-activity --brief --user 0 -a android.intent.action.MAIN -c android.intent.category.LAUNCHER $pkg"
        ).stdout.lines().last().trim()
        if (!COMPONENT.matches(component) || !component.startsWith("$pkg/")) throw StepFailed("the app has no screen to open")
        val out = HiddenDisplayClient.launch("'$component'")
        if ("Error" in out || "Exception" in out) throw StepFailed("the app did not open: $out")
        repeat(25) {
            if (displaysOf(pkg).isNotEmpty()) return delay(SETTLE_MS)
            delay(200)
        }
        throw StepFailed("the app did not open")
    }

    /** The app must be alive, and must not have put itself on the host's own screen. */
    private fun checkApp(pkg: String, since: String) {
        crashOf(pkg, since)?.let { throw StepFailed(it) }
        val elsewhere = displaysOf(pkg) - HiddenDisplayClient.displayId
        if (elsewhere.isNotEmpty()) throw StepFailed("the app opened a window on the phone's own screen")
        if (shell.exec("pidof $pkg").stdout.isEmpty()) throw StepFailed("the app stopped running")
    }

    private fun displaysOf(pkg: String): Set<Int> {
        var display = -1
        val found = mutableSetOf<Int>()
        shell.exec("dumpsys activity activities").stdout.lineSequence().forEach { line ->
            DISPLAY.find(line)?.let { display = it.groupValues[1].toInt() }
            if ("* Hist" in line && " $pkg/" in line) found += display
        }
        return found
    }

    /** The tested app's own Java crash since the run began, or null. Other apps' entries are dropped. */
    private fun crashOf(pkg: String, since: String): String? {
        val lines = shell.exec("logcat -b crash -d -v brief -T '$since'").stdout.lines()
        val header = lines.indexOfFirst { l -> Regex("""Process: ${Regex.escape(pkg)}(:\S+)?, PID""").containsMatchIn(l) }
        if (header < 0) return null
        val prefix = lines[header].substringBefore("):") + "):"
        val trace = lines.drop(header + 1).takeWhile { it.startsWith(prefix) && "FATAL EXCEPTION" !in it }
            .map { it.removePrefix(prefix).trim() }
        return "the app crashed: " + trace.take(CRASH_LINES).joinToString("\n")
    }

    private fun screenshot(n: Int, outDir: File, entry: JSONObject) {
        val jpeg = HiddenDisplayClient.capture()
        check(jpeg.isNotEmpty()) { "nothing has been drawn yet" }
        val name = "step%03d.jpg".format(Locale.ROOT, n)
        File(outDir, name).writeBytes(jpeg)
        entry.put("screenshot", name)
    }

    private fun packageOf(apk: File): String {
        val info = app.packageManager.getPackageArchiveInfo(apk.path, 0)
            ?: throw Refused("that file is not an app Android can read")
        // The name goes into shell commands, so accept only what a package name can be.
        if (!PACKAGE.matches(info.packageName)) throw Refused("invalid package name")
        return info.packageName
    }

    /** The app's name as its launcher shows it, read from the file: Android hides other apps' names from us. */
    private fun labelOf(apk: File): String? = runCatching {
        val info = app.packageManager.getPackageArchiveInfo(apk.path, 0)!!.applicationInfo!!
        info.sourceDir = apk.path
        info.publicSourceDir = apk.path
        info.loadLabel(app.packageManager).toString().take(60)
    }.getOrNull()

    /** Includes apps removed with their data kept, and apps in the host's other profiles. */
    private fun isInstalled(pkg: String): Boolean {
        val r = shell.exec("pm list packages -u $pkg")
        check(r.isSuccess) { "could not check installed apps: ${r.stderr}" }
        return r.stdout.lines().any { it.trim() == "package:$pkg" }
    }

    private fun install(apk: File, pkg: String) {
        // No -r: Android itself then refuses to replace an app that is already there.
        val r = shell.execWithInput("pm install -t --user 0 -S ${apk.length()}", apk)
        if ("Success" !in r.stdout) {
            val why = "${r.stdout} ${r.stderr}".trim()
            if ("ALREADY_EXISTS" in why) throw Refused("$pkg is already on this phone")
            check("INSUFFICIENT_STORAGE" !in why) { "this phone is full" } // not the app's fault
            throw StepFailed("the app did not install: $why")
        }
        prefs(app).edit().putString(KEY_INSTALLED, pkg).commit()
    }

    companion object {
        private const val TAG = "TestRunner"
        private const val KEY_INSTALLED = "installed_by_runner"
        private const val CONNECT_TRIES = 3
        private const val MAX_RUN_MS = 10 * 60_000L
        private const val PLAY_OFFER_MS = 45_000L
        private const val PLAY_INSTALL_MS = 10 * 60_000L
        private const val PLAY_ACTIVITY = "com.android.vending/com.google.android.finsky.activities.MainActivity"
        /** Play's Install button in the languages hosts are likely to use. */
        private val INSTALL_WORDS = listOf(
            "Install", "Installer", "Instalar", "Installieren", "Installa", "Installeren", "Instaluj", "Instalovat",
            "Установить", "Встановити", "Yükle", "Pasang", "Instal", "Sakinisha", "Cài đặt", "ติดตั้ง", "تثبيت", "نصب",
            "इंस्टॉल करें", "ইনস্টল করুন", "安装", "安裝", "インストール", "설치", "Εγκατάσταση", "Telepítés", "Instalați",
        )

        /** True if Google Play is here and enabled: the server then sends this phone tests of Play apps. */
        fun hasPlay(context: Context) = runCatching {
            context.packageManager.getApplicationInfo("com.android.vending", 0).enabled
        }.getOrDefault(false)
        private const val CHECK_TIMEOUT_MS = 5_000
        private const val SETTLE_MS = 700L
        private const val CRASH_LINES = 8
        private val PACKAGE = Regex("""[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+""")
        private val COMPONENT = Regex("""[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+""")
        private val DISPLAY = Regex("""^\s*Display #(\d+) """)
        private val TASK = Regex("""^\s*\* Task\{[0-9a-f]+ #(\d+) """)
        private val busy = Mutex()

        fun newRunId(): String = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT).format(Date())

        private fun prefs(context: Context) = context.getSharedPreferences("test_runner", Context.MODE_PRIVATE)

        private fun uninstall(context: Context, pkg: String): Boolean {
            Helper.exec("am force-stop $pkg")
            val gone = "Success" in Helper.exec("pm uninstall $pkg").stdout
            if (gone && prefs(context).getString(KEY_INSTALLED, null) == pkg) prefs(context).edit().remove(KEY_INSTALLED).commit()
            return gone
        }

        /**
         * Removes a kept app: the developer asked, its time is up, or the host wants it gone.
         * Waits for a running test to end first, so a test never loses its app halfway.
         * True once the app is off the phone (or was already).
         */
        suspend fun removeKept(context: Context, id: String, byHost: Boolean): Boolean = withContext(Dispatchers.IO) {
            val app = context.applicationContext
            busy.withLock {
                val kept = KeptApps.byId(app, id) ?: return@withLock true
                val gone = uninstall(app, kept.pkg) ||
                    "package:${kept.pkg}" !in Helper.exec("pm list packages -u ${kept.pkg}").stdout.lines()
                if (gone) {
                    KeptApps.forget(app, id)
                    KeptApps.noteRemoved(app, id, byHost)
                    Log.i(TAG, "removed kept ${kept.pkg} (${if (byHost) "by the host" else "asked"})")
                }
                gone
            }
        }

        /** Forgets kept apps the host removed in the phone's own settings, and reports them. */
        fun noticeRemovedByHost(context: Context) {
            val app = context.applicationContext
            for (kept in KeptApps.all(app)) {
                val listed = Helper.exec("pm list packages -u ${kept.pkg}")
                if (listed.isSuccess && "package:${kept.pkg}" !in listed.stdout.lines()) {
                    KeptApps.forget(app, kept.id)
                    KeptApps.noteRemoved(app, kept.id, byHost = true)
                }
            }
        }

        /** Removes an app a killed or cut-off run left behind. Only ever one we installed. */
        private fun removeLeftovers(context: Context) {
            val pkg = prefs(context).getString(KEY_INSTALLED, null) ?: return
            if (!uninstall(context, pkg)) {
                // Already gone (the host removed it): nothing left to track.
                val listed = Helper.exec("pm list packages -u $pkg").stdout
                if ("package:$pkg" !in listed.lines()) prefs(context).edit().remove(KEY_INSTALLED).commit()
            }
        }

        /** Call when the shell becomes reachable. Does nothing while a test is running. */
        fun cleanUpAfterRestart(context: Context) {
            if (!busy.tryLock()) return
            try {
                if (Helper.isAvailable()) {
                    runCatching { removeLeftovers(context.applicationContext) }
                }
            } finally {
                busy.unlock()
            }
        }
    }
}
