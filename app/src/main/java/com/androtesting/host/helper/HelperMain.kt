package com.androtesting.host.helper

import android.content.AttributionSource
import android.content.Context
import android.net.LocalServerSocket
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.Parcelable
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Log
import com.androtesting.host.display.HiddenDisplayService
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.InputStream
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * Our own privileged helper. The app starts it over its wireless-debugging connection with
 * `app_process`, loading this class from our APK, so it runs as the shell user (uid 2000):
 * the same powers `adb shell` has. It replaces the separate Shizuku app.
 *
 * Android's security policy doesn't let an app connect to a socket of the shell user, but it
 * does let it call a shell process's Binder. So the helper hands our app a Binder (through
 * [HelperLinkProvider], which only the shell user can reach) and serves only our app's uid on
 * it. Each request asks the Binder for a fresh pair of pipes and runs over them, so large
 * transfers (an APK to install, a screenshot) don't hit Binder's size limit.
 */
object HelperMain {
    private const val TAG = "ATHelper"

    @JvmStatic
    fun main(args: Array<String>) {
        val appUid = args.getOrNull(0)?.toIntOrNull() ?: run { System.err.println("usage: HelperMain <app uid> <version>"); exitProcess(2) }
        val version = args.getOrNull(1) ?: ""
        Looper.prepareMainLooper()
        val context = systemContext()
        val display = HiddenDisplayService(context)
        // Only a lock: one helper at a time. Nobody connects to it.
        val lock = try {
            LocalServerSocket(Helper.SOCKET)
        } catch (e: Exception) {
            Log.e(TAG, "another helper is running: $e")
            exitProcess(1)
        }
        val pkg = context.packageManager.getPackagesForUid(appUid)?.firstOrNull()
            ?: run { Log.e(TAG, "no app with uid $appUid"); exitProcess(2) }
        val link = Link(appUid, version, display)
        Log.i(TAG, "helper $version up for $pkg ($appUid), lock $lock")
        // Hand the app our Binder, and again whenever its process restarts.
        thread(name = "helper-link", isDaemon = true) {
            var sentTo = -1
            while (true) {
                val pid = pidOf(pkg)
                if (pid != null && pid != sentTo && sendLink(pkg, appUid, link)) sentTo = pid
                Thread.sleep(if (sentTo == -1) 1_000 else 2_000)
            }
        }
        // App uninstalled or updated: this copy of our code is gone, so stop.
        val apk = System.getProperty("java.class.path")?.split(':')?.firstOrNull()
        thread(name = "helper-watch", isDaemon = true) {
            while (true) {
                Thread.sleep(10_000)
                if (apk != null && !File(apk).exists()) { Log.i(TAG, "our APK is gone, stopping"); runCatching { display.release() }; exitProcess(0) }
            }
        }
        Looper.loop()
    }

    private fun systemContext(): Context {
        val at = Class.forName("android.app.ActivityThread")
        val thread = at.getMethod("systemMain").invoke(null)
        return at.getMethod("getSystemContext").invoke(thread) as Context
    }

    /** The Binder our app holds. Its one call opens a request: two pipes, one each way. */
    private class Link(val appUid: Int, val version: String, val display: HiddenDisplayService) : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code != Helper.TX_OPEN) return super.onTransact(code, data, reply, flags)
            if (getCallingUid() != appUid) {
                Log.w(TAG, "refused a caller with uid ${getCallingUid()}")
                return false
            }
            val request = ParcelFileDescriptor.createPipe() // the app writes [1], we read [0]
            val response = ParcelFileDescriptor.createPipe() // we write [1], the app reads [0]
            request[1].writeToParcel(reply!!, Parcelable.PARCELABLE_WRITE_RETURN_VALUE)
            response[0].writeToParcel(reply, Parcelable.PARCELABLE_WRITE_RETURN_VALUE)
            thread(name = "helper-call", isDaemon = true) {
                // One failed request (the app gave up on it, say) must never end the helper.
                Thread.currentThread().setUncaughtExceptionHandler { _, e -> Log.w(TAG, "request dropped: $e") }
                serve(
                    ParcelFileDescriptor.AutoCloseInputStream(request[0]),
                    ParcelFileDescriptor.AutoCloseOutputStream(response[1]),
                    version, display,
                )
            }
            return true
        }
    }

    /** The pid of the app's main process, or null if it isn't running. */
    private fun pidOf(pkg: String): Int? = File("/proc").listFiles()?.firstNotNullOfOrNull { dir ->
        dir.name.toIntOrNull()?.takeIf {
            runCatching { File(dir, "cmdline").readBytes().takeWhile { it != 0.toByte() }.toByteArray().decodeToString() == pkg }
                .getOrDefault(false)
        }
    }

    /**
     * Calls the app's [HelperLinkProvider] with our Binder. As the shell user we may reach a
     * provider other apps can't (it needs INTERACT_ACROSS_USERS_FULL). Uses the same hidden
     * calls as `adb shell content call`.
     */
    private fun sendLink(pkg: String, appUid: Int, link: IBinder): Boolean = runCatching {
        val authority = "$pkg.helper"
        val am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null)!!
        val token = Binder()
        val userId = appUid / 100_000
        val holder = am.javaClass.getMethod(
            "getContentProviderExternal", String::class.java, Int::class.javaPrimitiveType, IBinder::class.java, String::class.java,
        ).invoke(am, authority, userId, token, "androtesting") ?: error("no provider $authority")
        try {
            val provider = holder.javaClass.getField("provider").get(holder)!!
            val extras = Bundle().apply { putBinder(Helper.LINK_KEY, link) }
            val call = provider.javaClass.methods.first { m ->
                m.name == "call" && m.parameterTypes.size == (if (Build.VERSION.SDK_INT >= 31) 5 else 6)
            }
            if (Build.VERSION.SDK_INT >= 31) {
                val source = AttributionSource.Builder(Process.myUid()).setPackageName("com.android.shell").build()
                call.invoke(provider, source, authority, Helper.LINK_METHOD, null, extras)
            } else {
                call.invoke(provider, "com.android.shell", null, authority, Helper.LINK_METHOD, null, extras)
            }
        } finally {
            runCatching {
                am.javaClass.getMethod("removeContentProviderExternalAsUser", String::class.java, IBinder::class.java, Int::class.javaPrimitiveType)
                    .invoke(am, authority, token, userId)
            }
        }
        Log.i(TAG, "sent our Binder to $pkg")
        true
    }.getOrElse { Log.w(TAG, "could not reach the app: $it"); false }

    private fun serve(inStream: InputStream, outStream: java.io.OutputStream, version: String, display: HiddenDisplayService) {
        DataOutputStream(outStream.buffered()).use { out ->
            val input = DataInputStream(inStream.buffered())
            try {
                val op = input.readInt()
                val reply = java.io.ByteArrayOutputStream()
                val r = DataOutputStream(reply)
                when (op) {
                    Helper.HELLO -> r.writeStr(version)
                    Helper.EXEC -> exec(input, r)
                    Helper.CREATE -> r.writeInt(display.create(input.readInt(), input.readInt(), input.readInt(), input.readBoolean()))
                    Helper.CREATE_ON_DEVICE -> r.writeInt(display.createOnVirtualDevice(input.readInt(), input.readInt(), input.readInt(), input.readInt()))
                    Helper.CAPTURE -> r.writeBlob(display.capture(input.readInt()))
                    Helper.RELEASE -> display.release()
                    Helper.DESCRIBE -> r.writeStr(display.describe())
                    Helper.SET_TEXT -> r.writeStr(display.uiSetText(input.readStr(), input.readStr()))
                    Helper.CLICK -> r.writeStr(display.uiClick(input.readStr()))
                    Helper.DUMP -> r.writeStr(display.uiDump())
                    Helper.WAIT -> r.writeBoolean(display.uiWaitFor(input.readStr(), input.readBoolean(), input.readInt()))
                    Helper.EXIT -> {
                        out.writeByte(0); out.writeInt(0); out.flush()
                        runCatching { display.release() }
                        exitProcess(0)
                    }
                    else -> error("unknown request $op")
                }
                out.writeByte(0)
                out.writeInt(reply.size())
                reply.writeTo(out)
            } catch (e: Throwable) {
                Log.w(TAG, "request failed", e)
                out.writeByte(1)
                out.writeStr(e.message ?: e.toString())
            }
            out.flush()
            input.close()
        }
    }

    /** sh -c, with optional standard input sent after the command. */
    private fun exec(input: DataInputStream, r: DataOutputStream) {
        val command = input.readStr()
        val inputLength = input.readLong()
        val process = ProcessBuilder("sh", "-c", command).start()
        var stderr = ByteArray(0)
        val errReader = thread { stderr = process.errorStream.readBytes() }
        var stdout = ByteArray(0)
        val outReader = thread { stdout = process.inputStream.readBytes() }
        process.outputStream.use { stdin ->
            if (inputLength >= 0) copy(input, stdin, inputLength)
        }
        val code = process.waitFor()
        outReader.join(); errReader.join()
        r.writeInt(code)
        r.writeBlob(stdout)
        r.writeBlob(stderr)
    }

    private fun copy(from: InputStream, to: java.io.OutputStream, length: Long) {
        val buf = ByteArray(64 * 1024)
        var left = length
        var open = true
        while (left > 0) {
            val n = from.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
            if (n < 0) break
            // If the command stops reading early, keep draining the socket so the app isn't left blocked.
            if (open) open = runCatching { to.write(buf, 0, n) }.isSuccess
            left -= n
        }
    }
}
