package com.androtesting.host

import android.Manifest
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.androtesting.host.net.JobWorker
import com.androtesting.host.net.MIN_CASHOUT
import com.androtesting.host.net.ServerClient
import com.androtesting.host.net.usd
import com.androtesting.host.runner.KeptApps
import com.androtesting.host.service.HostService
import com.androtesting.host.setup.SetupManager
import com.androtesting.host.setup.SetupStepId
import com.androtesting.host.helper.Helper
import com.androtesting.host.ui.BonusOverlay
import com.androtesting.host.ui.DashboardScreen
import com.androtesting.host.ui.EarningsState
import com.androtesting.host.ui.HostTheme
import com.androtesting.host.ui.SetupScreen
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The host's app: the dashboard, which leads to the guided setup and its bonus. */
class MainActivity : ComponentActivity() {

    /** Bumped when the helper comes or goes, so the screens re-read it. */
    private val shellChanges = mutableIntStateOf(0)
    private val helperListener: (Boolean) -> Unit = { runOnUiThread { shellChanges.intValue++ } }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        Helper.addListener(helperListener)
        HostService.start(this) // the always-on service; BootReceiver starts it after a restart too
        setContent {
            HostTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    HostApp(shellChanges.intValue)
                }
            }
        }
    }

    override fun onDestroy() {
        Helper.removeListener(helperListener)
        super.onDestroy()
    }
}

@Composable
private fun HostApp(shellChanges: Int) {
    val context = LocalContext.current
    val setup = remember { SetupManager(context) }
    var tick by remember { mutableIntStateOf(0) }
    val steps = remember(tick, shellChanges) { setup.steps() }
    val complete = steps.all { it.done }
    var inSetup by rememberSaveable { mutableStateOf(false) }
    var celebrating by rememberSaveable { mutableStateOf(0L) } // the bonus just received, in cents, while its animation shows
    LaunchedEffect(complete) { if (complete) setup.prefs.finished = true }

    // Steps are done in other apps: re-check on every return, and every 2 s while setup shows.
    LifecycleResumeEffect(Unit) {
        tick++
        HostService.start(context) // a newly started helper or a new sign-in: the worker picks it up
        onPauseOrDispose { }
    }
    val owner = LocalLifecycleOwner.current
    LaunchedEffect(inSetup, complete) {
        if (inSetup || !complete) owner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) { delay(2_000); tick++ }
        }
    }

    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { tick++ }
    val status by JobWorker.status.collectAsStateWithLifecycle()
    val keptVersion by KeptApps.changes.collectAsStateWithLifecycle()
    val kept = remember(keptVersion) { KeptApps.all(context) }
    var earnings by remember { mutableStateOf(EarningsState(loading = true)) }
    val scope = rememberCoroutineScope()
    val account = remember(steps) { ServerClient(context).account }
    val joined = remember(steps) { ServerClient(context).joined }

    suspend fun load() {
        val client = ServerClient(context)
        if (!client.joined) { earnings = EarningsState(); return }
        earnings = earnings.copy(loading = true)
        earnings = try {
            EarningsState(withContext(Dispatchers.IO) { client.earnings() })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            earnings.copy(failed = true, loading = false)
        }
    }
    // The numbers change slowly: on opening, then every minute while the dashboard is in front.
    LaunchedEffect(inSetup, joined, account) {
        if (!inSetup) owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) { load(); delay(60_000) }
        }
    }

    // The last step was just done: tell the server, and show the bonus arriving. Offline: keep trying.
    LaunchedEffect(complete) {
        while (complete && !setup.prefs.bonusReceived) {
            try {
                val bonus = withContext(Dispatchers.IO) { ServerClient(context).setupDone(SetupManager.TERMS_VERSION) }
                setup.prefs.bonusReceived = true
                if (setup.prefs.bonusOffered) celebrating = bonus.amount
                inSetup = false
                load()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                delay(10_000)
            }
        }
    }

    BackHandler(enabled = inSetup) { inSetup = false }

    Crossfade(inSetup, label = "screen") { showSetup ->
        if (showSetup) SetupScreen(
            setup = setup, steps = steps,
            onRequestNotifications = { notifications.launch(Manifest.permission.POST_NOTIFICATIONS) },
            onChanged = { tick++ },
            onLeave = { inSetup = false },
        ) else DashboardScreen(
            status = status, earnings = earnings, kept = kept, setupDone = steps.count { it.done }, setupSteps = steps.size,
            // After the first time, a helper that is briefly down is the header's business, not a new setup.
            offerSetup = !complete && (!setup.prefs.finished || !setup.prefs.bonusReceived ||
                steps.any { !it.done && (it.id == SetupStepId.TERMS || it.id == SetupStepId.SIGN_IN) }),
            bonusAhead = setup.prefs.bonusAhead, account = account, arriving = celebrating,
            onRefresh = { scope.launch { load() } },
            onOpenSetup = { inSetup = true },
            onCashOut = {
                try {
                    withContext(Dispatchers.IO) { ServerClient(context).cashOut() }
                    load()
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
            },
        )
    }
    if (celebrating > 0) BonusOverlay(usd(celebrating), earnings.earnings?.minCashout ?: MIN_CASHOUT) { celebrating = 0 }
}
