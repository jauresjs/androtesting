package com.androtesting.host.net

import android.content.Context
import android.util.Log
import com.androtesting.host.BuildConfig
import com.androtesting.host.display.TestAvailability
import com.androtesting.host.runner.KeptApps
import com.androtesting.host.runner.Outcome
import com.androtesting.host.runner.TestRunner
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.File
import java.io.IOException

/**
 * Asks the server for tests whenever this phone can run one, runs them and sends back the
 * results. One at a time. If the app dies mid-test, its next request tells the server so,
 * and the test goes back in the queue.
 */
class JobWorker(context: Context, private val scope: CoroutineScope) {

    private val app = context.applicationContext
    private val client = ServerClient(app)
    private val changed = Channel<Unit>(Channel.CONFLATED)

    fun start() {
        scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        scope.launch(Dispatchers.IO + NonCancellable) { client.stopWaiting() }
    }

    /** Call when the lock, the shell or the membership may have changed. */
    fun stateChanged() {
        val reason = cannotWork()
        if (reason != null) {
            scope.launch(Dispatchers.IO) { client.stopWaiting() }
            if (current.value != HostStatus.TESTING) current.value = reason
        }
        changed.trySend(Unit)
    }

    private fun cannotWork(): HostStatus? = when {
        !client.joined -> HostStatus.NOT_JOINED
        !Helper.isAvailable() -> HostStatus.NO_SHELL
        !TestAvailability.canRun() -> HostStatus.PAUSED
        else -> null
    }

    /** The server's last word on the host's account. */
    private var approved = true

    private suspend fun loop() {
        var failures = 0
        while (currentCoroutineContext().isActive) {
            val reason = cannotWork()
            if (reason != null) {
                current.value = reason
                pause(IDLE_MS)
                continue
            }
            if (failures == 0) current.value = if (approved) HostStatus.READY else HostStatus.WAITING_APPROVAL
            removeExpired() // even offline: the host comes first
            try {
                syncKept()
                client.rejected = false
                current.value = if (approved) HostStatus.READY else HostStatus.WAITING_APPROVAL
                val job = client.next()
                failures = 0
                if (job != null) runJob(job)
            } catch (e: CancellationException) {
                throw e
            } catch (e: NotJoinedException) {
                client.rejected = true
                current.value = HostStatus.REJECTED
                pause(MAX_BACKOFF_MS)
            } catch (e: Exception) {
                if (cannotWork() != null) continue // we hung up ourselves
                Log.w(TAG, "server: $e")
                current.value = HostStatus.OFFLINE
                pause(minOf(MAX_BACKOFF_MS, 3_000L shl minOf(failures++, 5)))
            }
        }
    }

    /** Removes kept apps whose time is up by this phone's own clock. */
    private suspend fun removeExpired() {
        val now = System.currentTimeMillis()
        for (kept in KeptApps.all(app)) {
            if (kept.until <= now) runCatching { TestRunner.removeKept(app, kept.id, byHost = false) }
        }
    }

    /**
     * Agrees with the server on which kept apps stay. The server's list wins: an app it does not
     * list was uninstalled by the developer, ran out of time, or never reached the server.
     */
    private suspend fun syncKept() {
        TestRunner.noticeRemovedByHost(app)
        val removed = KeptApps.pendingRemovals(app)
        val ids = (0 until removed.length()).map { removed.getJSONObject(it).getString("id") }.toSet()
        val reply = client.sync(KeptApps.allowed(app), removed, TestRunner.hasPlay(app), BuildConfig.PLAY_ONLY)
        val onServer = reply.kept
        approved = reply.approved
        KeptApps.reported(app, ids)
        val wanted = onServer.associateBy { it.id }
        for (kept in KeptApps.all(app)) {
            val server = wanted[kept.id]
            if (server == null) {
                TestRunner.removeKept(app, kept.id, byHost = false)
            } else {
                // Never later than the server allows, even if this phone's clock runs slow.
                val until = minOf(kept.until, System.currentTimeMillis() + server.leftMs)
                if (until != kept.until) KeptApps.add(app, kept.copy(until = until))
            }
        }
        // The server thinks we hold an app we do not: tell it next time.
        for (s in onServer) if (KeptApps.byId(app, s.id) == null) KeptApps.noteRemoved(app, s.id, byHost = false)
        if (KeptApps.pendingRemovals(app).length() > 0) {
            val more = KeptApps.pendingRemovals(app)
            val moreIds = (0 until more.length()).map { more.getJSONObject(it).getString("id") }.toSet()
            client.sync(KeptApps.allowed(app), more, TestRunner.hasPlay(app), BuildConfig.PLAY_ONLY)
            KeptApps.reported(app, moreIds)
        }
    }

    private suspend fun pause(ms: Long) {
        withTimeoutOrNull(ms) { changed.receive() }
    }

    private suspend fun runJob(job: Job) = supervisorScope {
        current.value = HostStatus.TESTING
        Log.i(TAG, "test ${job.id} started")
        val work = async { work(job) }
        val heartbeat = launch {
            while (true) {
                delay(ALIVE_MS)
                try {
                    client.alive(job)
                } catch (e: JobGoneException) {
                    Log.i(TAG, "test ${job.id} was taken back")
                    work.cancel()
                    break
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.w(TAG, "alive: $e") // the server allows for a few missed ones
                }
            }
        }
        try {
            work.await()
        } catch (e: CancellationException) {
            currentCoroutineContext().ensureActive() // only the test was cancelled, not us
        } catch (e: JobGoneException) {
            Log.i(TAG, "test ${job.id} was taken back")
        } finally {
            heartbeat.cancel()
        }
    }

    private suspend fun work(job: Job) {
        val dir = File(app.filesDir, "served").apply { deleteRecursively(); mkdirs() }
        try {
            // A test on a kept app uses the copy already on the phone: nothing to download.
            // Nor for an app from Google Play: the phone installs that from Google Play. The Google
            // Play version of this app never downloads an app at all; the runner refuses the test.
            val apk = if (job.reuse != null || job.play != null || BuildConfig.PLAY_ONLY) null else File(dir, "app.apk").also { f -> persist { client.downloadApp(job, f) } }
            val result = TestRunner(app).run(apk, job.script, File(dir, "run"), job.keep, job.reuse, job.play)
            send(job, result, File(dir, "run"))
            Log.i(TAG, "test ${job.id} sent: ${result.getString("outcome")}")
        } finally {
            dir.deleteRecursively()
        }
    }

    private suspend fun send(job: Job, result: JSONObject, dir: File) {
        if (result.getString("outcome") in listOf(Outcome.PASSED.name, Outcome.FAILED.name)) {
            dir.listFiles { f -> f.name.endsWith(".jpg") }.orEmpty().sorted()
                .forEach { shot -> persist { client.sendScreenshot(job, shot) } }
        }
        persist { client.sendResult(job, result) }
    }

    /** Retries through network gaps. Ends when the server takes the test back, at the latest. */
    private suspend fun persist(request: suspend () -> Unit) {
        while (true) {
            currentCoroutineContext().ensureActive()
            try {
                return request()
            } catch (e: IOException) {
                Log.w(TAG, "retrying: $e")
                delay(RETRY_MS)
            }
        }
    }

    companion object {
        private const val TAG = "JobWorker"
        private const val IDLE_MS = 30_000L
        private const val ALIVE_MS = 30_000L
        private const val RETRY_MS = 3_000L
        private const val MAX_BACKOFF_MS = 60_000L

        private val current = MutableStateFlow(HostStatus.NOT_JOINED)
        val status: StateFlow<HostStatus> = current
    }
}
