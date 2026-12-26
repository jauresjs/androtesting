package com.androtesting.host.ui

import android.content.Intent
import android.os.Build
import androidx.compose.animation.core.animateIntAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.androtesting.host.R
import com.androtesting.host.net.Earnings
import com.androtesting.host.net.HostStatus
import com.androtesting.host.net.MIN_CASHOUT
import com.androtesting.host.net.SETUP_BONUS
import com.androtesting.host.net.usd
import com.androtesting.host.runner.KeptApps
import com.androtesting.host.runner.TestRunner
import com.androtesting.host.service.HostService
import kotlinx.coroutines.launch

/** What the dashboard knows of the server's numbers: not yet loaded, loaded, or failed to load. */
data class EarningsState(val earnings: Earnings? = null, val failed: Boolean = false, val loading: Boolean = false)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DashboardScreen(
    status: HostStatus,
    earnings: EarningsState,
    kept: List<KeptApps.Kept>,
    setupDone: Int,
    setupSteps: Int,
    /** Offer the setup at the top: it was never finished, or there are terms to accept. */
    offerSetup: Boolean,
    /** The setup bonus can still be earned. */
    bonusAhead: Boolean,
    /** The Google account this phone works for. */
    account: String?,
    /** Money the bonus animation is still showing: the balance counts up to include it afterwards. */
    arriving: Long,
    onRefresh: () -> Unit,
    onOpenSetup: () -> Unit,
    onCashOut: suspend () -> Boolean,
) {
    val insets = WindowInsets.safeDrawing.asPaddingValues()
    PullToRefreshBox(isRefreshing = earnings.loading, onRefresh = onRefresh, modifier = Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(
                start = 18.dp, end = 18.dp,
                top = insets.calculateTopPadding() + 18.dp, bottom = insets.calculateBottomPadding() + 28.dp,
            ),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            item { Header(status, onOpenSetup.takeUnless { offerSetup }) }
            if (offerSetup) item { OfferCard(setupDone, setupSteps, bonusAhead, onOpenSetup) }
            item { Hero(earnings, arriving, onCashOut) }
            item { Stats(earnings.earnings) }
            item { Chart(earnings) }
            earnings.earnings?.takeIf { it.payouts.isNotEmpty() }?.let { e -> item { Payments(e) } }
            if (kept.isNotEmpty()) item { KeptCard(kept) }
            item { HowCard() }
            item { SettingsCard(setupDone == setupSteps, account, onOpenSetup) }
        }
    }
}

@Composable
private fun Header(status: HostStatus, onFix: (() -> Unit)?) {
    val (pill, tone) = when (status) {
        HostStatus.READY -> R.string.pill_ready to Tone.GOOD
        HostStatus.TESTING -> R.string.pill_testing to Tone.BUSY
        HostStatus.WAITING_APPROVAL -> R.string.pill_waiting_approval to Tone.BUSY
        HostStatus.PAUSED -> R.string.pill_paused to Tone.NEUTRAL
        HostStatus.OFFLINE -> R.string.pill_offline to Tone.BAD
        HostStatus.NO_SHELL -> R.string.pill_attention to Tone.WARN
        HostStatus.NOT_JOINED, HostStatus.REJECTED -> R.string.pill_not_connected to Tone.WARN
    }
    val fixable = status == HostStatus.NO_SHELL || status == HostStatus.NOT_JOINED || status == HostStatus.REJECTED
    Column {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.dash_title), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(Build.MODEL, style = MaterialTheme.typography.headlineSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            StatusPill(stringResource(pill), tone)
        }
        VSpace(6)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Muted(stringResource(status.text), Modifier.weight(1f))
            if (fixable && onFix != null) TextButton(onClick = onFix) { Text(stringResource(R.string.fix)) }
        }
    }
}

/** Why finish the setup: the bonus, how far it has got, and one button. */
@Composable
private fun OfferCard(done: Int, steps: Int, bonusAhead: Boolean, onOpenSetup: () -> Unit) {
    val x = LocalExtra.current
    val shape = MaterialTheme.shapes.large
    Column(Modifier.fillMaxWidth().background(x.warnSoft, shape).border(1.dp, x.warn.copy(alpha = 0.35f), shape).padding(18.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (bonusAhead) {
                Canvas(Modifier.size(52.dp)) { coin(center, turn = 1f, r = size.minDimension / 2) }
                HSpace(14)
            }
            Column(Modifier.weight(1f)) {
                Text(if (bonusAhead) stringResource(R.string.offer_title, money(SETUP_BONUS)) else stringResource(R.string.offer_finish_title),
                    style = MaterialTheme.typography.titleLarge)
                VSpace(4)
                Muted(if (bonusAhead) stringResource(R.string.offer_text, money(SETUP_BONUS)) else stringResource(R.string.offer_finish_text))
            }
        }
        VSpace(16)
        Row(verticalAlignment = Alignment.CenterVertically) {
            LinearProgressIndicator(progress = { done / steps.toFloat() }, modifier = Modifier.weight(1f).height(8.dp), color = x.warn,
                strokeCap = StrokeCap.Round, trackColor = MaterialTheme.colorScheme.surface, drawStopIndicator = {})
            HSpace(12)
            Text(stringResource(R.string.setup_progress, done, steps), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        VSpace(14)
        Button(onClick = onOpenSetup, modifier = Modifier.fillMaxWidth()) {
            Text(if (bonusAhead) stringResource(R.string.offer_button, money(SETUP_BONUS)) else stringResource(R.string.offer_finish_button))
        }
    }
}

/** The headline: the host's balance and the way to cash it out, on the accent gradient. */
@Composable
private fun Hero(state: EarningsState, arriving: Long, onCashOut: suspend () -> Boolean) {
    val e = state.earnings
    val balance = e?.balance ?: usd(0)
    val shown by animateIntAsState((balance.amount - arriving).coerceAtLeast(0).toInt(), tween(900), label = "balance")
    var cashingOut by remember { mutableStateOf(false) }
    Box(
        Modifier.fillMaxWidth().background(LocalExtra.current.hero, MaterialTheme.shapes.large).padding(22.dp),
    ) {
        Column {
            Text(stringResource(R.string.dash_balance), style = MaterialTheme.typography.labelLarge, color = Color.White.copy(alpha = 0.8f))
            VSpace(6)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(money(usd(shown.toLong())), style = MaterialTheme.typography.headlineLarge, color = Color.White, modifier = Modifier.weight(1f))
                Button(onClick = { cashingOut = true }, enabled = e?.cashoutAsked != true,
                    colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = Color(0xFF4F46E5),
                        disabledContainerColor = Color.White.copy(alpha = 0.25f), disabledContentColor = Color.White)) {
                    Text(stringResource(if (e?.cashoutAsked == true) R.string.cashout_requested else R.string.cashout))
                }
            }
            VSpace(8)
            val last = e?.payouts?.firstOrNull()
            Text(if (last != null) stringResource(R.string.dash_paid_so_far, e.paid.joinToString(" + ") { money(it) }, shortDate(last.paid))
                else stringResource(R.string.dash_no_payments_text, money(e?.minCashout ?: MIN_CASHOUT)),
                style = MaterialTheme.typography.bodyMedium, color = Color.White.copy(alpha = 0.85f))
            if (state.failed && e == null) {
                VSpace(10)
                Text(stringResource(R.string.dash_offline_data), style = MaterialTheme.typography.bodySmall, color = Color.White.copy(alpha = 0.85f))
            }
        }
    }
    if (cashingOut) CashOutDialog(balance.amount, (e?.minCashout ?: MIN_CASHOUT).amount, onCashOut) { cashingOut = false }
}

/** Under the minimum: says so, and how far there is to go. Otherwise asks for the payment, which an admin sends. */
@Composable
private fun CashOutDialog(balance: Long, minimum: Long, onCashOut: suspend () -> Boolean, onClose: () -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val enough = balance >= minimum
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(if (enough) stringResource(R.string.cashout_title, money(usd(balance))) else stringResource(R.string.cashout_min_title, money(usd(minimum)))) },
        text = {
            Column {
                Text(if (enough) stringResource(R.string.cashout_text)
                    else stringResource(R.string.cashout_min_text, money(usd(balance)), money(usd(minimum - balance))))
                if (!enough) {
                    VSpace(16)
                    LinearProgressIndicator(progress = { balance / minimum.toFloat() }, modifier = Modifier.fillMaxWidth().height(8.dp),
                        strokeCap = StrokeCap.Round, trackColor = MaterialTheme.colorScheme.surfaceVariant, drawStopIndicator = {})
                }
                if (failed) Text(stringResource(R.string.cashout_failed), color = LocalExtra.current.bad, modifier = Modifier.padding(top = 12.dp))
            }
        },
        confirmButton = {
            if (!enough) Button(onClick = onClose) { Text(stringResource(R.string.cashout_ok)) }
            else Button(enabled = !busy, onClick = {
                busy = true
                failed = false
                scope.launch {
                    if (onCashOut()) onClose() else failed = true
                    busy = false
                }
            }) { Text(stringResource(R.string.cashout)) }
        },
        dismissButton = { if (enough) TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
private fun Stats(e: Earnings?) {
    val c = LocalContext.current
    fun time(ms: Long?) = ms?.let { duration(c, it).ifEmpty { "0 min" } } ?: "—"
    fun zero(ms: Long?) = if (ms == 0L) c.getString(R.string.minutes_short, "0") else time(ms)
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        StatTile(stringResource(R.string.dash_this_month), zero(e?.thisMonth?.ms), e?.let { stringResource(R.string.dash_tests, it.thisMonth.tests) }, Modifier.weight(1f))
        StatTile(stringResource(R.string.dash_last_month), zero(e?.lastMonth?.ms), e?.let { stringResource(R.string.dash_tests, it.lastMonth.tests) }, Modifier.weight(1f))
        StatTile(stringResource(R.string.dash_all_time), zero(e?.allTime?.ms), e?.let { stringResource(R.string.dash_tests, it.allTime.tests) }, Modifier.weight(1f))
    }
}

@Composable
private fun Chart(state: EarningsState) {
    val days = state.earnings?.days ?: return
    val c = LocalContext.current
    AppCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            SectionTitle(stringResource(R.string.dash_chart_title), Modifier.weight(1f))
            Text(duration(c, days.sumOf { it.ms }).ifEmpty { c.getString(R.string.minutes_short, "0") },
                style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
        }
        Muted(stringResource(R.string.dash_testing_time))
        VSpace(14)
        DayBars(days)
        if (days.all { it.ms == 0L }) {
            VSpace(10)
            Muted(stringResource(R.string.dash_chart_empty))
        }
    }
}

@Composable
private fun Payments(e: Earnings) {
    AppCard {
        SectionTitle(stringResource(R.string.dash_payments))
        e.payouts.forEachIndexed { i, p ->
            if (i > 0) HorizontalDivider(color = LocalExtra.current.line)
            Row(Modifier.padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                IconBadge(LocalExtra.current.good, LocalExtra.current.goodSoft) {
                    Icon(Icons.Filled.CheckCircle, null, tint = LocalExtra.current.good)
                }
                HSpace(12)
                Column(Modifier.weight(1f)) {
                    Text(money(p.money), style = MaterialTheme.typography.titleMedium)
                    val what = listOfNotNull(p.month?.let { stringResource(R.string.dash_payment_for, monthName(it)) }, p.note.takeIf { it.isNotBlank() })
                    if (what.isNotEmpty()) Muted(what.joinToString(" · "), maxLines = 2)
                }
                Text(shortDate(p.paid), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** Developers' apps left on the phone, as the terms allow. The host can remove any of them. */
@Composable
private fun KeptCard(kept: List<KeptApps.Kept>) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var removing by remember { mutableStateOf<KeptApps.Kept?>(null) }
    var failed by remember { mutableStateOf(false) }
    val busy = remember { mutableStateOf(setOf<String>()) }
    AppCard {
        SectionTitle(stringResource(R.string.kept_title))
        VSpace(4)
        Muted(stringResource(R.string.kept_explained))
        kept.forEach { k ->
            Row(Modifier.fillMaxWidth().padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(k.label, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Muted(stringResource(R.string.kept_until, shortDate(k.until)))
                }
                OutlinedButton(onClick = { removing = k }, enabled = k.id !in busy.value) { Text(stringResource(R.string.kept_remove)) }
            }
        }
        if (failed) Text(stringResource(R.string.kept_remove_failed), color = LocalExtra.current.bad, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 8.dp))
    }
    removing?.let { k ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text(stringResource(R.string.kept_remove_title, k.label)) },
            text = { Text(stringResource(R.string.kept_remove_text)) },
            confirmButton = {
                Button(onClick = {
                    removing = null
                    failed = false
                    busy.value = busy.value + k.id
                    scope.launch {
                        val gone = runCatching { TestRunner.removeKept(context, k.id, byHost = true) }.getOrDefault(false)
                        busy.value = busy.value - k.id
                        if (gone) HostService.start(context) else failed = true // tells the server at once
                    }
                }) { Text(stringResource(R.string.kept_remove)) }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun HowCard() {
    AppCard {
        Row(verticalAlignment = Alignment.Top) {
            IconBadge(MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.primaryContainer) {
                Icon(Icons.Filled.Info, null, tint = MaterialTheme.colorScheme.primary)
            }
            HSpace(12)
            Column {
                SectionTitle(stringResource(R.string.dash_how_title))
                VSpace(4)
                Muted(stringResource(R.string.dash_how_text))
            }
        }
    }
}

@Composable
private fun SettingsCard(setupComplete: Boolean, account: String?, onOpenSetup: () -> Unit) {
    val context = LocalContext.current
    var advanced by rememberSaveable { mutableStateOf(false) }
    AppCard(padding = 6) {
        Row(Modifier.fillMaxWidth().clickable(onClick = onOpenSetup).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(if (setupComplete) Icons.Filled.CheckCircle else Icons.Filled.Warning, null,
                tint = if (setupComplete) LocalExtra.current.good else LocalExtra.current.warn)
            HSpace(12)
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.dash_setup), style = MaterialTheme.typography.titleSmall)
                Muted(stringResource(if (setupComplete) R.string.dash_setup_ok else R.string.dash_setup_open))
            }
            Icon(Icons.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (account != null) {
            HorizontalDivider(color = LocalExtra.current.line)
            Column(Modifier.padding(12.dp)) {
                Text(stringResource(R.string.dash_account), style = MaterialTheme.typography.titleSmall)
                Muted(account)
            }
        }
        HorizontalDivider(color = LocalExtra.current.line)
        Row(Modifier.fillMaxWidth().clickable { advanced = !advanced }.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.dash_advanced), style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
            Icon(if (advanced) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (advanced) {
            TextButton(onClick = { context.startActivity(Intent(context, com.androtesting.host.display.HiddenDisplayActivity::class.java)) },
                modifier = Modifier.padding(horizontal = 4.dp)) { Text(stringResource(R.string.dash_debug_display)) }
        }
    }
}
