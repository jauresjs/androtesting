package com.androtesting.host.display

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.PowerManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Decides whether tests may run on this phone right now.
 *
 * Unlocked with the screen on: always. Locked or asleep: only on phones that were seen
 * keeping a hidden app running in that state. That is measured, not inferred from the
 * Android version: an Android 17 phone can grant an always-unlocked display and still put
 * it to sleep together with the real screen.
 */
object TestAvailability {

    private const val TAG = "TestAvailability"
    private const val PREFS = "test_availability"
    private const val KEY_SUPPORTED = "locked_supported"
    private const val KEY_BUILD = "locked_supported_build"
    private const val PROBE_DELAY_MS = 10_000L

    private lateinit var app: Context

    /** Goes up each time tests had to pause, so a run can tell it was interrupted even after an unlock. */
    @Volatile var interruptions = 0
        private set

    /** Safe to call repeatedly. App process only, never the shell-side service. */
    fun init(context: Context) {
        app = context.applicationContext
    }

    private val prefs get() = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun isInteractive() = app.getSystemService(PowerManager::class.java).isInteractive
    private fun isLocked() = app.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    /** True once measured on this exact Android build; an OS update needs a new measurement. */
    var lockedSupported: Boolean
        get() = prefs.getString(KEY_BUILD, null) == Build.FINGERPRINT && prefs.getBoolean(KEY_SUPPORTED, false)
        private set(value) {
            prefs.edit().putString(KEY_BUILD, Build.FINGERPRINT).putBoolean(KEY_SUPPORTED, value).apply()
        }

    fun canRun(): Boolean = (isInteractive() && !isLocked()) || lockedSupported

    fun requireRunnable() = check(canRun()) { "paused: phone is locked or asleep" }

    fun describe() =
        "canRun=${canRun()} interactive=${isInteractive()} locked=${isLocked()} lockedSupported=$lockedSupported"

    /** Reports [canRun] on every screen or lock change, and measures locked support. */
    class Watcher(
        private val context: Context,
        private val scope: CoroutineScope,
        private val onChanged: (canRun: Boolean) -> Unit,
    ) : BroadcastReceiver() {

        private var probe: Job? = null

        fun start() {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            // Exported on purpose: SystemUI, not the system server, sends USER_PRESENT, and below
            // Android 13 a non-exported receiver would drop it. All three are protected
            // broadcasts, so other apps cannot forge them.
            ContextCompat.registerReceiver(context, this, filter, ContextCompat.RECEIVER_EXPORTED)
        }

        fun stop() {
            probe?.cancel()
            context.unregisterReceiver(this)
        }

        override fun onReceive(context: Context, intent: Intent) {
            probe?.cancel()
            if (intent.action == Intent.ACTION_SCREEN_OFF) {
                probe = scope.launch(Dispatchers.IO) { measure() }
            }
            if (!canRun()) interruptions++
            Log.i(TAG, "${intent.action}: ${describe()}")
            onChanged(canRun())
        }

        /** With a hidden app open, checks whether it survived the phone locking and sleeping. */
        private suspend fun measure() {
            delay(PROBE_DELAY_MS)
            val id = HiddenDisplayClient.displayId
            if (id < 0 || isInteractive() || !isLocked()) return
            val running = runCatching { appRunningOn(id) }.getOrNull() ?: return
            if (isInteractive() || !isLocked()) return // woke up while measuring
            lockedSupported = running
            Log.i(TAG, "measured on display $id: app running while locked=$running")
            scope.launch(Dispatchers.Main) { onChanged(canRun()) }
        }

        /** Null when no app is on the display, so there is nothing to conclude from. */
        private fun appRunningOn(displayId: Int): Boolean? {
            val section = Helper.exec("dumpsys activity activities").stdout.lineSequence()
                .dropWhile { !it.trim().startsWith("Display #$displayId ") }
                .drop(1)
                .takeWhile { !it.trim().startsWith("Display #") }
            val states = section.mapNotNull { STATE.find(it)?.groupValues?.get(1) }.toList()
            return if (states.isEmpty()) null else "RESUMED" in states
        }
    }

    private val STATE = Regex("""^\s*state=([A-Z_]+)""")
}
