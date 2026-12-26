package com.androtesting.host.helper

import android.content.Context
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.provider.Settings
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import android.util.Log
import com.androtesting.host.adb.AdbConnection
import com.androtesting.host.adb.AdbDiscovery
import com.androtesting.host.adb.AdbKey
import com.androtesting.host.shell.ShellProvider
import com.androtesting.host.shell.ShellResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.SocketTimeoutException

/**
 * The app's side of [HelperMain]: starts it through wireless debugging when it isn't running,
 * and sends it requests. Takes Shizuku's place: no second app for the host to install.
 */
object Helper : ShellProvider {
    private const val TAG = "Helper"
    /** Name of the helper's one-at-a-time lock, and its process name. */
    const val SOCKET = "androtesting_helper"
    const val SHELL_UID = 2000
    const val TX_OPEN = 1
    const val LINK_METHOD = "link"
    const val LINK_KEY = "binder"

    const val HELLO = 0; const val EXEC = 1; const val CREATE = 2; const val CREATE_ON_DEVICE = 3
    const val CAPTURE = 4; const val RELEASE = 5; const val DESCRIBE = 6; const val SET_TEXT = 7
    const val CLICK = 8; const val DUMP = 9; const val WAIT = 10; const val EXIT = 11

    private lateinit var app: Context
    private val starting = Mutex()
    private val listeners = mutableListOf<(Boolean) -> Unit>()
    @Volatile private var lastUp: Boolean? = null
    /** The helper's Binder, handed to us by [HelperLinkProvider]. */
    @Volatile private var link: IBinder? = null

    fun init(context: Context) {
        app = context.applicationContext
    }

    /** Called with true or false whenever the helper is seen to come up or go away. */
    fun addListener(l: (Boolean) -> Unit) = synchronized(listeners) { listeners += l }
    fun removeListener(l: (Boolean) -> Unit) = synchronized(listeners) { listeners -= l }

    private fun seen(up: Boolean) {
        if (lastUp == up) return
        lastUp = up
        synchronized(listeners) { listeners.toList() }.forEach { runCatching { it(up) } }
    }

    /** Each install of our app gets its own version, so an update restarts the helper with the new code. */
    private val version: String
        get() {
            val info = app.packageManager.getPackageInfo(app.packageName, 0)
            return "${info.longVersionCode}:${info.lastUpdateTime}"
        }

    // --- pairing state

    private val prefs get() = app.getSharedPreferences("helper", Context.MODE_PRIVATE)

    /** Whether this phone's wireless debugging has accepted our key. */
    var paired: Boolean
        get() = prefs.getBoolean("paired", false)
        set(value) { prefs.edit().putBoolean("paired", value).apply() }

    fun key(): AdbKey = AdbKey.load(File(app.filesDir, "adb"), "androtesting@" + android.os.Build.MODEL.replace(' ', '_'))

    /** From [HelperLinkProvider]: a helper (as the shell user) sent us its Binder. */
    internal fun onLink(binder: IBinder) {
        link = binder
        runCatching { binder.linkToDeath({ if (link === binder) { link = null; seen(false) } }, 0) }
        Thread { isAvailable() }.start() // tells listeners, off the Binder thread
    }

    // --- ShellProvider

    /** True when our helper (this version of it) answers. Quick; safe to call often, off the main thread. */
    override fun isAvailable(): Boolean {
        // On the main thread (the setup screen polls it), answer from the last real check:
        // waiting on the helper there is not allowed. Those checks run when the link arrives
        // and whenever a background caller asks.
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper())
            return link?.isBinderAlive == true && lastUp == true
        val up = link?.isBinderAlive == true && runCatching {
            val theirs = hello()
            if (theirs != version) Log.i(TAG, "helper is version $theirs, we are $version")
            theirs == version
        }.getOrElse { Log.w(TAG, "helper did not answer", it); false }
        seen(up)
        return up
    }

    override fun hasPermission(): Boolean = isAvailable()

    override fun requestPermission(requestCode: Int) = Unit // nothing to grant: pairing is the permission

    override fun exec(command: String): ShellResult = execute(command, null)

    override fun execWithInput(command: String, input: File): ShellResult = execute(command, input)

    private fun execute(command: String, input: File?): ShellResult = call(EXEC, 0, {
        writeStr(command)
        if (input == null) writeLong(-1) else {
            writeLong(input.length())
            input.inputStream().use { it.copyTo(this) }
        }
    }) { ShellResult(readInt(), String(readBlob()).trim(), String(readBlob()).trim()) }

    // --- the hidden display, which lives in the helper

    fun create(width: Int, height: Int, dpi: Int, public: Boolean): Int =
        call(CREATE, 30_000, { writeInt(width); writeInt(height); writeInt(dpi); writeBoolean(public) }) { readInt() }

    fun createOnVirtualDevice(width: Int, height: Int, dpi: Int, association: Int): Int =
        call(CREATE_ON_DEVICE, 30_000, { writeInt(width); writeInt(height); writeInt(dpi); writeInt(association) }) { readInt() }

    fun capture(quality: Int): ByteArray = call(CAPTURE, 30_000, { writeInt(quality) }) { readBlob() }
    fun release() { call(RELEASE, 30_000, {}) { } }
    fun describe(): String = call(DESCRIBE, 10_000, {}) { readStr() }
    fun uiSetText(target: String, value: String): String = call(SET_TEXT, 60_000, { writeStr(target); writeStr(value) }) { readStr() }
    fun uiClick(target: String): String = call(CLICK, 60_000, { writeStr(target) }) { readStr() }
    fun uiDump(): String = call(DUMP, 60_000, {}) { readStr() }
    fun uiWaitFor(target: String, visible: Boolean, timeoutMs: Int): Boolean =
        call(WAIT, timeoutMs + 30_000, { writeStr(target); writeBoolean(visible); writeInt(timeoutMs) }) { readBoolean() }

    private fun hello(): String = call(HELLO, 3_000, {}) { readStr() }

    /**
     * One request: asks the helper's Binder for a pair of pipes, sends the request on one and
     * reads the reply on the other. [timeoutMs] 0 waits as long as the request takes.
     */
    private fun <T> call(op: Int, timeoutMs: Int, write: DataOutputStream.() -> Unit, parse: DataInputStream.() -> T): T {
        val binder = link ?: throw IOException("the helper is not connected")
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        val toHelper: ParcelFileDescriptor
        val fromHelper: ParcelFileDescriptor
        try {
            if (!binder.transact(TX_OPEN, data, reply, 0)) throw IOException("the helper refused us")
            toHelper = ParcelFileDescriptor.CREATOR.createFromParcel(reply)
            fromHelper = ParcelFileDescriptor.CREATOR.createFromParcel(reply)
        } catch (e: android.os.RemoteException) {
            throw IOException("the helper is gone", e)
        } finally {
            data.recycle(); reply.recycle()
        }
        val deadline = if (timeoutMs > 0) System.currentTimeMillis() + timeoutMs else 0L
        DataInputStream(TimedInput(fromHelper, deadline).buffered()).use { input ->
            DataOutputStream(ParcelFileDescriptor.AutoCloseOutputStream(toHelper).buffered()).use { out ->
                out.writeInt(op)
                out.write()
            }
            if (input.readByte().toInt() != 0) throw IOException(input.readStr())
            input.readInt() // reply size
            return input.parse()
        }
    }

    /** Reads a pipe, giving up at [deadline] (0: never). Closing a pipe doesn't wake a blocked read, so poll. */
    private class TimedInput(private val pfd: ParcelFileDescriptor, private val deadline: Long) : InputStream() {
        override fun read(): Int {
            val one = ByteArray(1)
            return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            if (deadline > 0) waitReadable()
            while (true) {
                try {
                    val n = Os.read(pfd.fileDescriptor, b, off, len)
                    return if (n == 0) -1 else n
                } catch (e: ErrnoException) {
                    if (e.errno != OsConstants.EINTR) throw IOException(e)
                }
            }
        }

        private fun waitReadable() {
            while (true) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) throw SocketTimeoutException("the helper did not answer in time")
                val fds = arrayOf(StructPollfd().apply { fd = pfd.fileDescriptor; events = OsConstants.POLLIN.toShort() })
                try {
                    if (Os.poll(fds, left.toInt()) > 0) return
                } catch (e: ErrnoException) {
                    if (e.errno != OsConstants.EINTR) throw IOException(e)
                }
            }
        }

        override fun close() = pfd.close()
    }

    // --- starting it

    /**
     * Makes sure the helper runs, starting it through wireless debugging if needed. Waits up to
     * about [discoveryMs] for wireless debugging to be found. False if it can't be started now:
     * not paired yet, wireless debugging off, or not on Wi-Fi.
     */
    suspend fun ensureRunning(discoveryMs: Long = 15_000): Boolean = withContext(Dispatchers.IO) {
        if (isAvailable()) return@withContext true
        if (!paired) return@withContext false
        starting.withLock {
            if (isAvailable()) return@withLock true
            turnOnWirelessDebugging()
            val port = findConnectPort(discoveryMs) ?: run {
                Log.i(TAG, "wireless debugging not found")
                return@withLock false
            }
            lastPort = port
            try {
                AdbConnection.open(key(), "127.0.0.1", port).use { adb ->
                    stopOld()
                    // Any older helper (one we can no longer reach) holds the lock: end it.
                    adb.run("kill \$(pidof $SOCKET) 2>/dev/null; sleep 0.3; true")
                    adb.run(startCommand())
                }
            } catch (e: AdbConnection.NotPaired) {
                Log.w(TAG, "wireless debugging no longer knows our key: ${e.message}")
                paired = false
                return@withLock false
            } catch (e: Exception) {
                Log.w(TAG, "could not start the helper", e)
                return@withLock false
            }
            repeat(50) {
                if (isAvailable()) {
                    afterStart()
                    return@withLock true
                }
                delay(200)
            }
            Log.w(TAG, "helper did not come up; see /data/local/tmp/androtesting_helper.log")
            false
        }
    }

    /** The wireless-debugging port that worked last; it stays the same until debugging restarts. */
    private var lastPort: Int
        get() = prefs.getInt("port", -1)
        set(value) { prefs.edit().putInt("port", value).apply() }

    /** Last port first, then mDNS, then a scan of this phone's own ports (some phones hide theirs). */
    private suspend fun findConnectPort(discoveryMs: Long): Int? {
        lastPort.takeIf { it > 0 && AdbDiscovery.isAdbTls(it) }?.let { return it }
        AdbDiscovery.find(app, AdbDiscovery.CONNECT, minOf(discoveryMs, 5_000))?.let { return it }
        // Its announcement can go stale (seen on a Samsung S10). Restarting wireless debugging
        // announces it afresh. Only possible once the helper has granted WRITE_SECURE_SETTINGS.
        if (restartWirelessDebugging()) {
            AdbDiscovery.find(app, AdbDiscovery.CONNECT, 10_000)?.let { return it }
        }
        return AdbDiscovery.scanForAdb(near = lastPort)
    }

    /** An older copy (from before an app update) still holds the socket: ask it to leave. */
    private fun stopOld() {
        if (link != null) runCatching { call(EXIT, 3_000, {}) { } }
        link = null
    }

    private fun startCommand(): String {
        val apk = app.applicationInfo.sourceDir
        val uid = app.applicationInfo.uid
        val main = HelperMain::class.java.name
        // setsid and nohup: its own session, deaf to the hang-up when this ADB connection closes.
        // "sleep 1": adbd kills what is left of the session the moment the command returns,
        // which can be before setsid has moved the helper out of it (seen on a Samsung S10).
        return "setsid nohup sh -c 'echo starting; CLASSPATH=$apk exec app_process /system/bin --nice-name=$SOCKET $main $uid $version'" +
            " </dev/null >/data/local/tmp/androtesting_helper.log 2>&1 & sleep 1"
    }

    /**
     * With this, the app can switch wireless debugging back on by itself after a restart, on
     * Wi-Fi networks the host has already allowed. The shell user may grant it; nothing else changes.
     */
    private fun afterStart() {
        runCatching { exec("pm grant ${app.packageName} android.permission.WRITE_SECURE_SETTINGS") }
    }

    private suspend fun restartWirelessDebugging(): Boolean = runCatching {
        Settings.Global.putInt(app.contentResolver, "adb_wifi_enabled", 0)
        delay(1_500)
        Settings.Global.putInt(app.contentResolver, "adb_wifi_enabled", 1)
        Log.i(TAG, "restarted wireless debugging")
        true
    }.getOrElse { false } // no WRITE_SECURE_SETTINGS yet

    private fun turnOnWirelessDebugging() {
        runCatching {
            if (Settings.Global.getInt(app.contentResolver, "adb_wifi_enabled", 0) != 1)
                Settings.Global.putInt(app.contentResolver, "adb_wifi_enabled", 1)
        }
    }

    /** Stops the helper (it is started again when needed). */
    fun stop() {
        stopOld()
        seen(false)
    }
}

internal fun DataOutputStream.writeStr(s: String) = writeBlob(s.toByteArray())
internal fun DataOutputStream.writeBlob(b: ByteArray) { writeInt(b.size); write(b) }
internal fun DataInputStream.readStr(): String = String(readBlob())
internal fun DataInputStream.readBlob(): ByteArray = ByteArray(readInt()).also { readFully(it) }
