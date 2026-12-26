package com.androtesting.host.helper

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.androtesting.host.MainActivity
import com.androtesting.host.R
import com.androtesting.host.adb.AdbDiscovery
import com.androtesting.host.adb.AdbPairing
import com.androtesting.host.service.HostService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * Pairing, as the host sees it: they open "Pair device with pairing code" in Settings, a
 * notification from us asks for the 6 digits shown there, they type them into the
 * notification, and we pair and start the helper. No second app, no computer.
 */
object Pairing {
    private const val TAG = "Pairing"
    private const val CHANNEL = "pairing"
    private const val ID = 3
    private const val KEY_CODE = "code"
    const val ACTION_CODE = "com.androtesting.host.PAIRING_CODE"

    enum class State { IDLE, SEARCHING, WAITING_FOR_CODE, PAIRING, STARTING, DONE, FAILED }

    private val _state = MutableStateFlow(State.IDLE)
    val state: StateFlow<State> = _state

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var search: Job? = null
    @Volatile private var port = -1

    /** Starts looking for the pairing screen; the notification follows the host through Settings. */
    fun start(context: Context) {
        val app = context.applicationContext
        Helper.init(app)
        ensureChannel(app)
        search?.cancel()
        _state.value = State.SEARCHING
        show(app, app.getString(R.string.pair_n_searching_title), app.getString(R.string.pair_n_searching_text), input = false)
        search = scope.launch {
            val found = AdbDiscovery.find(app, AdbDiscovery.PAIRING, 10 * 60_000L)
            if (found == null) {
                _state.value = State.FAILED
                show(app, app.getString(R.string.pair_n_timeout_title), app.getString(R.string.pair_n_timeout_text), input = false, ongoing = false)
                return@launch
            }
            port = found
            _state.value = State.WAITING_FOR_CODE
            show(app, app.getString(R.string.pair_n_code_title), app.getString(R.string.pair_n_code_text), input = true)
        }
    }

    fun cancel(context: Context) {
        search?.cancel()
        _state.value = State.IDLE
        NotificationManagerCompat.from(context).cancel(ID)
    }

    /** The host typed a code into the notification. */
    internal fun onCode(context: Context, code: String, done: () -> Unit) {
        val app = context.applicationContext
        Helper.init(app)
        scope.launch {
            try {
                if (port < 0) {
                    port = AdbDiscovery.find(app, AdbDiscovery.PAIRING, 15_000) ?: -1
                    if (port < 0) {
                        show(app, app.getString(R.string.pair_n_lost_title), app.getString(R.string.pair_n_lost_text), input = false, ongoing = false)
                        _state.value = State.FAILED
                        return@launch
                    }
                }
                _state.value = State.PAIRING
                show(app, app.getString(R.string.pair_n_pairing), null, input = false, progress = true)
                AdbPairing.pair(Helper.key(), "127.0.0.1", port, code.filter { it.isDigit() })
                Helper.paired = true
                _state.value = State.STARTING
                show(app, app.getString(R.string.pair_n_starting), null, input = false, progress = true)
                if (Helper.ensureRunning(discoveryMs = 20_000)) {
                    _state.value = State.DONE
                    show(app, app.getString(R.string.pair_n_done_title), app.getString(R.string.pair_n_done_text), input = false, ongoing = false)
                    HostService.start(app)
                } else {
                    _state.value = State.FAILED
                    show(app, app.getString(R.string.pair_n_start_failed_title), app.getString(R.string.pair_n_start_failed_text), input = false, ongoing = false)
                    HostService.start(app) // its loop keeps trying every minute
                }
            } catch (e: AdbPairing.WrongCode) {
                _state.value = State.WAITING_FOR_CODE
                show(app, app.getString(R.string.pair_n_wrong_title), app.getString(R.string.pair_n_wrong_text), input = true)
            } catch (e: Exception) {
                Log.w(TAG, "pairing failed", e)
                port = -1 // the screen may have closed; look again next time
                _state.value = State.WAITING_FOR_CODE
                show(app, app.getString(R.string.pair_n_error_title), app.getString(R.string.pair_n_error_text), input = true)
            } finally {
                done()
            }
        }
    }

    private fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL) == null) {
            // High importance: it has to show over Settings while the code is on screen.
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, context.getString(R.string.pair_channel), NotificationManager.IMPORTANCE_HIGH),
            )
        }
    }

    private fun show(context: Context, title: String, text: String?, input: Boolean, ongoing: Boolean = true, progress: Boolean = false) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val b = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_host)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(text?.let { NotificationCompat.BigTextStyle().bigText(it) })
            .setPriority(if (input) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH)
            // A message-like category, so phones show it as a pop-up over Settings and list it first.
            .setCategory(if (input) NotificationCompat.CATEGORY_MESSAGE else NotificationCompat.CATEGORY_STATUS)
            .setOnlyAlertOnce(!input)
            .setOngoing(ongoing)
            .setAutoCancel(!ongoing)
            .setContentIntent(open)
        if (progress) b.setProgress(0, 0, true)
        if (input) {
            val reply = PendingIntent.getBroadcast(
                context, 1, Intent(context, PairingCodeReceiver::class.java).setAction(ACTION_CODE),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE, // the code is filled in by the system
            )
            val remote = RemoteInput.Builder(KEY_CODE).setLabel(context.getString(R.string.pair_n_code_hint)).build()
            b.addAction(
                NotificationCompat.Action.Builder(0, context.getString(R.string.pair_n_enter), reply)
                    .addRemoteInput(remote)
                    .setAllowGeneratedReplies(false)
                    .build(),
            )
        }
        if (input) {
            b.setDefaults(NotificationCompat.DEFAULT_ALL)
            // A fresh notification, not an update: Samsung and others only pop up new ones.
            NotificationManagerCompat.from(context).cancel(ID)
        }
        NotificationManagerCompat.from(context).notify(ID, b.build())
    }

    internal fun codeFrom(intent: Intent): String? = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_CODE)?.toString()
}

/** Receives the code typed into the pairing notification. */
class PairingCodeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val code = Pairing.codeFrom(intent) ?: return
        val pending = goAsync()
        Pairing.onCode(context, code) { pending.finish() }
    }
}
