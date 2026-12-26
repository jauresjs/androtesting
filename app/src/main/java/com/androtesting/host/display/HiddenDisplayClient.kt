package com.androtesting.host.display

import android.content.Context
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * App-side handle on the hidden display, which lives in our shell-side helper
 * ([com.androtesting.host.helper.HelperMain]). One per process, shared by the test screen and
 * the host service, so a display outlives whichever screen made it.
 * Blocking calls: run them off the main thread.
 */
object HiddenDisplayClient {

    const val WIDTH = 720
    const val HEIGHT = 1280
    const val DPI = 320

    @Volatile var displayId = -1
        private set

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val listeners = mutableListOf<(String) -> Unit>()

    fun addListener(l: (String) -> Unit) = synchronized(listeners) { listeners += l }
    fun removeListener(l: (String) -> Unit) = synchronized(listeners) { listeners -= l }
    private fun notify(text: String) = synchronized(listeners) { listeners.toList() }.forEach { it(text) }

    /** Whether the helper that owns the display answers. Off the main thread. */
    val connected: Boolean get() = Helper.isAvailable()

    /** Starts the helper if needed; the result arrives through the listeners. Returns a status line. */
    fun bind(context: Context): String {
        TestAvailability.init(context)
        Helper.init(context)
        scope.launch {
            val up = Helper.ensureRunning()
            if (!up) displayId = -1
            notify(if (up) "Helper connected (runs as shell)." else "Helper not running: pair in setup, and keep Wireless debugging on.")
        }
        return "Connecting to the helper…"
    }

    private fun requireDisplay() {
        TestAvailability.requireRunnable()
        check(displayId >= 0) { "create the display first" }
    }

    fun create(public: Boolean = true): String {
        TestAvailability.requireRunnable()
        displayId = Helper.create(WIDTH, HEIGHT, DPI, public)
        return Helper.describe()
    }

    fun createOnVirtualDevice(associationId: Int): String {
        displayId = Helper.createOnVirtualDevice(WIDTH, HEIGHT, DPI, associationId)
        return Helper.describe()
    }

    fun launch(component: String): String {
        requireDisplay()
        val r = Helper.exec("am start --display $displayId -n $component")
        return "exit=${r.exitCode}\n${r.stdout}${r.stderr}".trim()
    }

    fun tap(x: Int = WIDTH / 2, y: Int = HEIGHT / 2): String {
        requireDisplay()
        val r = Helper.exec("input -d $displayId tap $x $y")
        return "tap ($x,$y) on display $displayId exit=${r.exitCode} ${r.stderr}".trim()
    }

    fun capture(quality: Int = 70): ByteArray {
        requireDisplay()
        return Helper.capture(quality)
    }

    fun uiSetText(target: String, value: String): String {
        requireDisplay()
        return Helper.uiSetText(target, value)
    }

    fun uiClick(target: String): String {
        requireDisplay()
        return Helper.uiClick(target)
    }

    fun uiWaitFor(target: String, visible: Boolean, timeoutMs: Int): Boolean {
        requireDisplay()
        return Helper.uiWaitFor(target, visible, timeoutMs)
    }

    fun uiDump(): String {
        requireDisplay()
        return Helper.uiDump()
    }

    fun describe(): String = runCatching { Helper.describe() }.getOrDefault("not connected")

    fun remove(): String {
        runCatching { Helper.release() }
        displayId = -1
        return "display removed"
    }
}
