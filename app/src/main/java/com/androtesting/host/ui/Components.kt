package com.androtesting.host.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.androtesting.host.R
import com.androtesting.host.net.Day
import com.androtesting.host.net.Money
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Currency
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** A white (or deep navy) card with a hairline border: the dashboard's basic block. */
@Composable
fun AppCard(modifier: Modifier = Modifier, padding: Int = 18, content: @Composable ColumnScope.() -> Unit) {
    val shape = MaterialTheme.shapes.large
    Column(
        modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surface, shape)
            .border(1.dp, LocalExtra.current.line, shape)
            .padding(padding.dp),
        content = content,
    )
}

@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.titleMedium, modifier = modifier)
}

@Composable
fun Muted(text: String, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) {
    Text(
        text, modifier = modifier, style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
    )
}

/** One number with its label, as in a SaaS stats row. */
@Composable
fun StatTile(label: String, value: String, detail: String?, modifier: Modifier = Modifier) {
    AppCard(modifier, padding = 14) {
        Text(label.uppercase(), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        Spacer(Modifier.height(6.dp))
        Text(value, style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
    }
}

enum class Tone { GOOD, BUSY, WARN, BAD, NEUTRAL }

/** A rounded label with a dot, for states: Online, Testing now, Needs attention. */
@Composable
fun StatusPill(text: String, tone: Tone) {
    val x = LocalExtra.current
    val (fg, bg) = when (tone) {
        Tone.GOOD -> x.good to x.goodSoft
        Tone.BUSY -> MaterialTheme.colorScheme.primary to MaterialTheme.colorScheme.primaryContainer
        Tone.WARN -> x.warn to x.warnSoft
        Tone.BAD -> x.bad to x.badSoft
        Tone.NEUTRAL -> x.muted to MaterialTheme.colorScheme.surfaceVariant
    }
    Row(
        Modifier.background(bg, CircleShape).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(Modifier.size(8.dp).background(fg, CircleShape))
        Text(text, style = MaterialTheme.typography.labelLarge, color = fg)
    }
}

/** Minutes worked each day, as rounded bars; today's bar in the accent colour. */
@Composable
fun DayBars(days: List<Day>, modifier: Modifier = Modifier) {
    val accent = MaterialTheme.colorScheme.primary
    val rest = MaterialTheme.colorScheme.primary.copy(alpha = 0.35f)
    val empty = MaterialTheme.colorScheme.surfaceVariant
    val top = (days.maxOfOrNull { it.ms } ?: 0L).coerceAtLeast(60_000L).toFloat()
    val total = days.sumOf { it.ms }
    val description = LocalContext.current.getString(R.string.dash_chart_total, duration(LocalContext.current, total))
    Column(modifier) {
        Canvas(Modifier.fillMaxWidth().height(120.dp).semantics { contentDescription = description }) {
            val gap = 4.dp.toPx()
            val w = ((size.width - gap * (days.size - 1)) / days.size).coerceAtLeast(1f)
            val r = CornerRadius(w / 2.5f, w / 2.5f)
            days.forEachIndexed { i, d ->
                val x = i * (w + gap)
                val h = if (d.ms == 0L) 4.dp.toPx() else (d.ms / top * size.height).coerceAtLeast(6.dp.toPx())
                val color = when {
                    d.ms == 0L -> empty
                    i == days.lastIndex -> accent
                    else -> rest
                }
                drawRoundRect(color, Offset(x, size.height - h), Size(w, h), r)
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            listOf(days.firstOrNull(), days.getOrNull(days.size / 2), days.lastOrNull()).forEach { d ->
                Text(d?.let { shortDay(it.day) } ?: "", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
fun IconBadge(color: Color, background: Color, content: @Composable () -> Unit) {
    Box(Modifier.size(40.dp).background(background, CircleShape), contentAlignment = Alignment.Center) { content() }
}

@Composable
fun HSpace(dp: Int) = Spacer(Modifier.width(dp.dp))

@Composable
fun VSpace(dp: Int) = Spacer(Modifier.height(dp.dp))

// --- formatting, in the phone's own language

fun money(m: Money): String = runCatching {
    NumberFormat.getCurrencyInstance().apply { currency = Currency.getInstance(m.currency) }.format(m.amount / 100.0)
}.getOrElse { "%.2f %s".format(m.amount / 100.0, m.currency) }

/** "45 min", "2 h 5 min", "< 1 min". */
fun duration(context: android.content.Context, ms: Long): String {
    val minutes = ms / 60_000
    return when {
        ms in 1 until 60_000 -> context.getString(R.string.under_a_minute)
        minutes < 60 -> context.getString(R.string.minutes_short, minutes.toString())
        else -> context.getString(R.string.hours_short, (minutes / 60).toString(), (minutes % 60).toString())
    }
}

private val utcDay = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).apply { timeZone = TimeZone.getTimeZone("UTC") }

fun shortDay(day: String): String = runCatching {
    SimpleDateFormat("d MMM", Locale.getDefault()).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(utcDay.parse(day)!!)
}.getOrDefault(day)

fun monthName(month: String): String = runCatching {
    val d = SimpleDateFormat("yyyy-MM", Locale.ROOT).apply { timeZone = TimeZone.getTimeZone("UTC") }.parse(month)!!
    SimpleDateFormat("LLLL yyyy", Locale.getDefault()).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(d)
        .replaceFirstChar { it.titlecase(Locale.getDefault()) }
}.getOrDefault(month)

fun shortDate(t: Long): String = java.text.DateFormat.getDateInstance(java.text.DateFormat.MEDIUM).format(Date(t))
