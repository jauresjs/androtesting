package com.androtesting.host.display

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.util.Log
import androidx.core.content.ContextCompat
import com.androtesting.host.net.ServerClient
import com.androtesting.host.runner.TestRunner
import com.androtesting.host.service.HostService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File

/**
 * Debug-build-only control of the hidden display over ADB, for tests where the physical
 * screen cannot be used (screen off, lock screen showing). Senders must hold DUMP, which
 * the shell has and ordinary apps cannot get, so other apps on the phone cannot drive it.
 *
 *   adb shell am broadcast -a com.androtesting.host.debug.DISPLAY --es cmd <bind|create|launch|tap|capture|describe|remove|status|settext|click|dump|run|join|keep --ez on B|kept>
 *       create:  --ez public true|false      createvd: --ei assoc <companion association id>
 *            launch: --es component pkg/.Activity
 *       tap:     --ei x N --ei y N           capture: writes files/frame.jpg
 *       settext: --es target T --es value V  click: --es target T
 *       signin:  --es token T   (a test server that accepts T as Google's answer)
 * Results go to logcat tag "ATDebug".
 */
class DisplayDebugReceiver(private val scope: CoroutineScope) : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val cmd = intent.getStringExtra("cmd") ?: return log("missing cmd")
        if (cmd == "bind") return log(HiddenDisplayClient.bind(context)) // main thread required
        val app = context.applicationContext
        scope.launch(Dispatchers.IO) {
            val result = try {
                when (cmd) {
                    "create" -> HiddenDisplayClient.create(intent.getBooleanExtra("public", true))
                    "createvd" -> HiddenDisplayClient.createOnVirtualDevice(intent.getIntExtra("assoc", -1))
                    "launch" -> HiddenDisplayClient.launch(intent.getStringExtra("component") ?: SETTINGS)
                    "tap" -> HiddenDisplayClient.tap(
                        intent.getIntExtra("x", HiddenDisplayClient.WIDTH / 2),
                        intent.getIntExtra("y", HiddenDisplayClient.HEIGHT / 2),
                    )
                    "capture" -> {
                        val jpeg = HiddenDisplayClient.capture()
                        val f = File(app.filesDir, "frame.jpg")
                        f.writeBytes(jpeg)
                        "captured ${jpeg.size} bytes to ${f.absolutePath}"
                    }
                    "describe" -> HiddenDisplayClient.describe()
                    "remove" -> HiddenDisplayClient.remove()
                    "settext" -> HiddenDisplayClient.uiSetText(
                        intent.getStringExtra("target")!!, intent.getStringExtra("value")!!,
                    )
                    "click" -> HiddenDisplayClient.uiClick(intent.getStringExtra("target")!!)
                    // Runs files/job/app.apk with files/job/script.txt; results in files/run/.
                    "run" -> TestRunner(app).run(
                        File(app.filesDir, "job/app.apk"),
                        File(app.filesDir, "job/script.txt").readText(),
                        File(app.filesDir, "run"),
                    ).getString("outcome")
                    "signin" -> {
                        val client = ServerClient(app)
                        client.signIn(intent.getStringExtra("token")!!, client.startSignIn().nonce)
                        HostService.start(app)
                        "signed in"
                    }
                    "keep" -> {
                        com.androtesting.host.runner.KeptApps.setAllowed(app, intent.getBooleanExtra("on", false))
                        HostService.start(app)
                        "keep allowed: ${com.androtesting.host.runner.KeptApps.allowed(app)}"
                    }
                    "kept" -> com.androtesting.host.runner.KeptApps.all(app).joinToString(" | ") { "${it.id} ${it.pkg} until ${it.until}" }
                        .ifEmpty { "none kept" } + "; pending removals ${com.androtesting.host.runner.KeptApps.pendingRemovals(app)}"
                    "dump" -> HiddenDisplayClient.uiDump()
                    "status" -> TestAvailability.describe()
                    else -> "unknown cmd $cmd"
                }
            } catch (t: Throwable) {
                "$cmd failed: ${t.javaClass.simpleName}: ${t.message}"
            }
            log("[$cmd] $result")
        }
    }

    private fun log(text: String) {
        Log.i(TAG, text)
    }

    companion object {
        private const val TAG = "ATDebug"
        const val ACTION = "com.androtesting.host.debug.DISPLAY"
        private const val SETTINGS = "com.android.settings/.Settings"

        /** Registers the receiver in debug builds only. Returns null in release builds. */
        fun registerIfDebuggable(context: Context, scope: CoroutineScope): DisplayDebugReceiver? {
            if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
            val receiver = DisplayDebugReceiver(scope)
            ContextCompat.registerReceiver(
                context, receiver, IntentFilter(ACTION),
                android.Manifest.permission.DUMP, null, ContextCompat.RECEIVER_EXPORTED,
            )
            return receiver
        }
    }
}
