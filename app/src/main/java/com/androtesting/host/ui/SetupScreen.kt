package com.androtesting.host.ui

import android.content.Intent
import android.os.Build
import android.widget.Toast
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.androtesting.host.R
import com.androtesting.host.helper.Helper
import com.androtesting.host.helper.Pairing
import com.androtesting.host.net.GoogleSignIn
import com.androtesting.host.net.SETUP_BONUS
import com.androtesting.host.service.HostService
import com.androtesting.host.setup.SetupManager
import com.androtesting.host.setup.SetupStep
import com.androtesting.host.setup.SetupStepId
import com.androtesting.host.util.SystemIntents
import kotlinx.coroutines.launch

/** Text and actions of one step. The button runs [action]; [extra] is a second, quieter button. */
private class StepText(
    val title: Int, val why: Int, val how: List<Int> = emptyList(),
    val button: Int? = null, val extra: Int? = null,
)

/** Where Build number hides, and what it is called, differs by brand. */
private val DEVELOPER_HOW: List<Int> = when (Build.MANUFACTURER.lowercase()) {
    "samsung" -> listOf(R.string.dev_open_samsung, R.string.dev_tap_build)
    "xiaomi", "redmi", "poco" -> listOf(R.string.dev_open_about, R.string.dev_tap_xiaomi)
    "oppo", "realme", "oneplus" -> listOf(R.string.dev_open_oppo, R.string.dev_tap_build)
    "vivo", "iqoo" -> listOf(R.string.dev_open_vivo, R.string.dev_tap_vivo)
    else -> listOf(R.string.dev_open_about, R.string.dev_tap_build)
} + listOf(R.string.dev_pin, R.string.dev_search, R.string.dev_back)

private val TEXTS = mapOf(
    SetupStepId.TERMS to StepText(R.string.step_terms, R.string.step_terms_why,
        listOf(R.string.terms_1, R.string.terms_2, R.string.terms_3, R.string.terms_4, R.string.terms_5, R.string.terms_6), R.string.step_terms_button),
    SetupStepId.SIGN_IN to StepText(R.string.step_signin, R.string.step_signin_why),
    SetupStepId.NOTIFICATIONS to StepText(R.string.step_notifications, R.string.step_notifications_why, button = R.string.step_notifications_button),
    SetupStepId.DEVELOPER_OPTIONS to StepText(R.string.step_developer, R.string.step_developer_why,
        DEVELOPER_HOW, R.string.step_developer_button),
    SetupStepId.WIRELESS_DEBUGGING to StepText(R.string.step_wireless, R.string.step_wireless_why,
        listOf(R.string.step_wireless_1, R.string.step_wireless_2, R.string.step_wireless_3, R.string.step_wireless_4), R.string.step_wireless_button),
    SetupStepId.PAIR to StepText(R.string.step_pair, R.string.step_pair_why,
        listOf(R.string.step_pair_1, R.string.step_pair_2, R.string.step_pair_3, R.string.step_pair_4, R.string.step_pair_5), R.string.step_pair_button),
    SetupStepId.BATTERY to StepText(R.string.step_battery, R.string.step_battery_why, button = R.string.step_battery_button),
    SetupStepId.AUTOSTART to StepText(R.string.step_autostart, R.string.step_autostart_why, button = R.string.step_autostart_button,
        extra = R.string.step_autostart_done),
)

/**
 * The guided setup: every step in order, the first unfinished one open with numbered
 * instructions and a button that goes to the exact screen. Steps tick themselves as the
 * phone reports them done (checked on every return to the app, and every 2 seconds).
 */
@Composable
fun SetupScreen(
    setup: SetupManager,
    steps: List<SetupStep>,
    onRequestNotifications: () -> Unit,
    onChanged: () -> Unit,
    onLeave: () -> Unit,
) {
    val context = LocalContext.current
    val insets = WindowInsets.safeDrawing.asPaddingValues()
    val done = steps.count { it.done }
    val current = steps.indexOfFirst { !it.done }

    fun open(intent: Intent) {
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            Toast.makeText(context, R.string.setup_open_failed, Toast.LENGTH_LONG).show()
        }
    }

    fun act(id: SetupStepId, extra: Boolean) {
        when (id) {
            SetupStepId.TERMS -> {
                setup.acceptTerms()
                onChanged()
            }
            SetupStepId.NOTIFICATIONS -> if (SystemIntents.notificationsAreRuntimePermission) onRequestNotifications()
                else open(SystemIntents.appNotificationSettings(context))
            SetupStepId.DEVELOPER_OPTIONS -> open(setup.aboutPhone())
            SetupStepId.WIRELESS_DEBUGGING -> open(SystemIntents.developerSettings())
            SetupStepId.PAIR -> {
                Pairing.start(context)
                open(SystemIntents.developerSettings())
            }
            SetupStepId.BATTERY -> open(SystemIntents.requestIgnoreBatteryOptimizations(context))
            SetupStepId.AUTOSTART -> {
                if (extra) {
                    setup.acknowledgeAutostart()
                    onChanged()
                } else {
                    setup.acknowledgeAutostart() // can't be read back; opening the page counts
                    open(SystemIntents.appDetailsSettings(context))
                }
            }
            SetupStepId.SIGN_IN -> Unit // has its own button
        }
    }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 18.dp, end = 18.dp, top = insets.calculateTopPadding() + 22.dp, bottom = insets.calculateBottomPadding() + 32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Column {
                Text(stringResource(R.string.setup_title), style = MaterialTheme.typography.headlineSmall)
                VSpace(4)
                Muted(stringResource(R.string.setup_subtitle))
                if (!setup.prefs.bonusOffered && done < steps.size) Muted(stringResource(R.string.setup_no_bonus), Modifier.padding(top = 6.dp))
                if (setup.prefs.bonusAhead) Text(stringResource(R.string.setup_bonus, money(SETUP_BONUS)), Modifier.padding(top = 6.dp),
                    style = MaterialTheme.typography.titleSmall, color = LocalExtra.current.good)
                VSpace(16)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    LinearProgressIndicator(
                        progress = { done / steps.size.toFloat() },
                        modifier = Modifier.weight(1f).height(8.dp),
                        strokeCap = StrokeCap.Round,
                        trackColor = MaterialTheme.colorScheme.surfaceVariant,
                        drawStopIndicator = {},
                    )
                    HSpace(12)
                    Text(stringResource(R.string.setup_progress, done, steps.size), style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                TextButton(onClick = onLeave, modifier = Modifier.padding(top = 4.dp)) { Text(stringResource(R.string.setup_back)) }
            }
        }
        if (!setup.supported) {
            item {
                AppCard {
                    Text(stringResource(R.string.setup_unsupported, Build.VERSION.RELEASE), color = LocalExtra.current.bad,
                        style = MaterialTheme.typography.titleMedium)
                }
            }
            return@LazyColumn
        }
        itemsIndexed(steps, key = { _, s -> s.id }) { i, step ->
            StepCard(i + 1, step, open = i == current, later = current in 0 until i, text = TEXTS.getValue(step.id),
                onAct = { act(step.id, it) }, onSignedIn = onChanged)
        }
        if (current < 0) {
            item {
                Box(Modifier.fillMaxWidth().background(LocalExtra.current.hero, MaterialTheme.shapes.large).padding(22.dp)) {
                    Column {
                        Text(stringResource(R.string.setup_done_title), style = MaterialTheme.typography.headlineSmall, color = androidx.compose.ui.graphics.Color.White)
                        VSpace(6)
                        Text(stringResource(R.string.setup_done_text), color = androidx.compose.ui.graphics.Color.White.copy(alpha = 0.9f))
                        VSpace(14)
                        Button(onClick = onLeave, colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                            containerColor = androidx.compose.ui.graphics.Color.White, contentColor = MaterialTheme.colorScheme.primary)) {
                            Text(stringResource(R.string.setup_go_dashboard))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StepCard(
    number: Int, step: SetupStep, open: Boolean, later: Boolean, text: StepText,
    onAct: (extra: Boolean) -> Unit, onSignedIn: () -> Unit,
) {
    val x = LocalExtra.current
    val shape = MaterialTheme.shapes.large
    var reading by rememberSaveable { mutableStateOf(false) } // any step's instructions can be read at any time
    Column(
        Modifier.fillMaxWidth()
            .clip(shape)
            .clickable(enabled = !open) { reading = !reading }
            .background(MaterialTheme.colorScheme.surface, shape)
            .border(if (open) 2.dp else 1.dp, if (open) MaterialTheme.colorScheme.primary else x.line, shape)
            .padding(16.dp)
            .animateContentSize(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val (fg, bg) = when {
                step.done -> x.good to x.goodSoft
                open -> MaterialTheme.colorScheme.onPrimary to MaterialTheme.colorScheme.primary
                else -> x.muted to MaterialTheme.colorScheme.surfaceVariant
            }
            Box(Modifier.size(32.dp).background(bg, CircleShape), contentAlignment = Alignment.Center) {
                if (step.done) androidx.compose.material3.Icon(Icons.Filled.Check, null, tint = fg, modifier = Modifier.size(18.dp))
                else Text("$number", style = MaterialTheme.typography.labelLarge, color = fg)
            }
            HSpace(12)
            Text(
                stringResource(text.title), style = MaterialTheme.typography.titleMedium,
                color = if (later) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f),
            )
            if (!open) androidx.compose.material3.Icon(if (reading) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (!open && !reading) return@Column
        VSpace(10)
        Muted(stringResource(text.why))
        if (text.how.isNotEmpty()) {
            VSpace(12)
            Column(
                Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant, MaterialTheme.shapes.medium).padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                text.how.forEachIndexed { i, line ->
                    Row {
                        Text("${i + 1}.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.padding(end = 8.dp))
                        Text(stringResource(line), style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
        if (!open) return@Column // only the instructions: its turn comes, or it is done
        VSpace(14)
        if (step.id == SetupStepId.SIGN_IN) GoogleButton(onSignedIn)
        else {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                text.button?.let { Button(onClick = { onAct(false) }) { Text(stringResource(it)) } }
                text.extra?.let { OutlinedButton(onClick = { onAct(true) }) { Text(stringResource(it), textAlign = TextAlign.Center) } }
            }
            if (step.id == SetupStepId.PAIR) PairingStatus()
            else if (step.id != SetupStepId.AUTOSTART && step.id != SetupStepId.TERMS) {
                VSpace(10)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    HSpace(8)
                    Text(stringResource(R.string.setup_waiting), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

/** Google's own button style: white, the coloured G, a thin grey line. */
@Composable
private fun GoogleButton(onSignedIn: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    OutlinedButton(
        onClick = {
            busy = true
            error = null
            scope.launch {
                try {
                    val problem = GoogleSignIn.signIn(context)
                    if (problem == null) {
                        HostService.start(context) // wakes the worker
                        onSignedIn()
                    } else {
                        error = problem.ifEmpty { context.getString(R.string.signin_closed) }
                    }
                } finally {
                    busy = false
                }
            }
        },
        enabled = !busy, modifier = Modifier.fillMaxWidth().height(48.dp),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = Color.White, contentColor = Color(0xFF1F1F1F),
            disabledContainerColor = Color.White, disabledContentColor = Color(0xFF747775)),
        border = BorderStroke(1.dp, Color(0xFF747775)),
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Color(0xFF747775))
        else Image(painterResource(R.drawable.ic_google), null, Modifier.size(20.dp))
        HSpace(10)
        Text(stringResource(R.string.signin_button))
    }
    error?.let { Text(it, Modifier.padding(top = 10.dp), style = MaterialTheme.typography.bodySmall, color = LocalExtra.current.bad) }
}

/** Where pairing has got, under the Start pairing button. */
@Composable
private fun PairingStatus() {
    val state by Pairing.state.collectAsState()
    // Paired already (now or before), the helper not up yet: it keeps trying, so say so
    // rather than asking the host to pair again. On some phones this takes minutes.
    val paired by produceState(Helper.paired) {
        while (true) { value = Helper.paired; kotlinx.coroutines.delay(2_000) }
    }
    val text = when (state) {
        Pairing.State.IDLE, Pairing.State.DONE -> if (paired) R.string.pair_status_connecting else R.string.setup_waiting
        Pairing.State.SEARCHING -> R.string.pair_status_searching
        Pairing.State.WAITING_FOR_CODE -> R.string.pair_status_code
        Pairing.State.PAIRING -> R.string.pair_status_pairing
        Pairing.State.STARTING -> R.string.pair_status_starting
        Pairing.State.FAILED -> if (paired) R.string.pair_status_connecting else R.string.pair_status_failed
    }
    VSpace(10)
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (state == Pairing.State.FAILED && !paired) {
            Text(stringResource(text), style = MaterialTheme.typography.bodySmall, color = LocalExtra.current.bad)
        } else {
            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            HSpace(8)
            Text(stringResource(text), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
