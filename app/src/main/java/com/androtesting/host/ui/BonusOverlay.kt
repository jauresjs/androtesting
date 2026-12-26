package com.androtesting.host.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.androtesting.host.R
import com.androtesting.host.net.Money
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin
import kotlin.random.Random

private val Pink = Color(0xFFF9A8D4)
private val PinkDark = Color(0xFFEC7FB8)
private val Ink = Color(0xFF4A1D3A)
private val Gold = Color(0xFFFBBF24)
private val GoldDark = Color(0xFFD97706)
private val Party = listOf(Gold, Color(0xFF34D399), Color(0xFF818CF8), Color(0xFFF472B6), Color.White)

private class Bit(val angle: Float, val speed: Float, val size: Float, val color: Color, val spin: Float)

/** The setup bonus arriving: a coin drops into a piggy bank, which is delighted. */
@Composable
fun BonusOverlay(bonus: Money, minCashout: Money, onDone: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    val pig = remember { Animatable(0f) }      // pops in
    val fall = remember { Animatable(0f) }     // the coin, from above the screen to inside the pig
    val squash = remember { Animatable(0f) }   // the pig giving way under the coin
    val burst = remember { Animatable(0f) }    // confetti
    val text = remember { Animatable(0f) }
    val bits = remember {
        List(34) {
            Bit((-PI * (0.08 + 0.84 * Random.nextDouble())).toFloat(), 90f + Random.nextFloat() * 130f,
                4f + Random.nextFloat() * 5f, Party[it % Party.size], Random.nextFloat() * 720f - 360f)
        }
    }
    LaunchedEffect(Unit) {
        pig.animateTo(1f, spring(dampingRatio = 0.55f, stiffness = Spring.StiffnessMediumLow))
        fall.animateTo(1f, tween(850, easing = CubicBezierEasing(0.5f, 0f, 0.9f, 0.6f)))
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        launch { burst.animateTo(1f, tween(1500, easing = LinearOutSlowInEasing)) }
        launch { text.animateTo(1f, spring(dampingRatio = 0.5f, stiffness = Spring.StiffnessMediumLow)) }
        squash.animateTo(1f, tween(90))
        squash.animateTo(0f, spring(dampingRatio = 0.3f, stiffness = Spring.StiffnessMedium))
    }
    BackHandler(onBack = onDone)

    Box(
        Modifier.fillMaxSize().background(Color(0xF0141233)).pointerInput(Unit) { detectTapGestures { } },
        contentAlignment = Alignment.Center,
    ) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Canvas(Modifier.size(300.dp).graphicsLayer { scaleX = pig.value; scaleY = pig.value }) {
                val u = size.width / 300f
                scale(u, u, pivot = Offset.Zero) {
                    // Wider and lower while the coin lands; its feet stay on the floor.
                    scale(1f + 0.07f * squash.value, 1f - 0.12f * squash.value, pivot = Offset(150f, 270f)) {
                        piggy(happy = fall.value >= 1f)
                    }
                    if (fall.value < 1f) clipRect(-100f, -400f, 400f, 131f) {
                        coin(Offset(150f, -60f + 215f * fall.value), turn = cos(fall.value * 4 * PI).toFloat())
                    }
                    if (burst.value > 0f && burst.value < 1f) confetti(bits, burst.value)
                }
            }
            Column(
                Modifier.graphicsLayer {
                    alpha = text.value.coerceIn(0f, 1f)
                    scaleX = 0.6f + 0.4f * text.value
                    scaleY = 0.6f + 0.4f * text.value
                },
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text("+" + money(bonus), style = MaterialTheme.typography.headlineLarge, color = Gold)
                VSpace(8)
                Text(stringResource(R.string.bonus_title), style = MaterialTheme.typography.headlineSmall, color = Color.White, textAlign = TextAlign.Center)
                VSpace(8)
                Text(stringResource(R.string.bonus_text, money(bonus), money(minCashout)), style = MaterialTheme.typography.bodyLarge,
                    color = Color.White.copy(alpha = 0.85f), textAlign = TextAlign.Center)
                VSpace(24)
                Button(onClick = onDone, colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = Color(0xFF4F46E5))) {
                    Text(stringResource(R.string.bonus_button))
                }
            }
        }
    }
}

/** Drawn on a 300 x 300 board, facing us, the coin slot at the top of its head. */
private fun DrawScope.piggy(happy: Boolean) {
    for (x in listOf(98f, 176f)) drawRoundRect(PinkDark, Offset(x, 236f), Size(26f, 34f), CornerRadius(10f))
    for (side in listOf(-1f, 1f)) {
        val ear = Path().apply {
            moveTo(150f + side * 40f, 142f)
            quadraticTo(150f + side * 78f, 98f, 150f + side * 84f, 112f)
            quadraticTo(150f + side * 88f, 140f, 150f + side * 72f, 166f)
            close()
        }
        drawPath(ear, PinkDark)
    }
    drawOval(Pink, Offset(66f, 122f), Size(168f, 134f))
    drawOval(Color.White.copy(alpha = 0.28f), Offset(92f, 136f), Size(42f, 20f))
    drawRoundRect(Ink, Offset(124f, 128f), Size(52f, 7f), CornerRadius(4f)) // the slot
    for (x in listOf(116f, 184f)) {
        if (happy) drawArc(Ink, 200f, 140f, false, Offset(x - 9f, 174f), Size(18f, 16f), style = Stroke(4.5f, cap = StrokeCap.Round))
        else {
            drawCircle(Ink, 6.5f, Offset(x, 180f))
            drawCircle(Color.White, 2.2f, Offset(x + 2f, 178f))
        }
    }
    for (x in listOf(98f, 202f)) drawCircle(Color(0xFFFB7185).copy(alpha = if (happy) 0.6f else 0.3f), 9f, Offset(x, 200f))
    drawOval(PinkDark, Offset(124f, 188f), Size(52f, 34f))
    for (x in listOf(141f, 159f)) drawOval(Ink, Offset(x - 3.5f, 199f), Size(7f, 11f))
    drawArc(Ink, 20f, 140f, false, Offset(137f, if (happy) 218f else 222f), Size(26f, if (happy) 18f else 9f), style = Stroke(3.5f, cap = StrokeCap.Round))
}

/** [turn] is how much of its face we see: 1 is flat towards us, 0 is its edge. */
fun DrawScope.coin(at: Offset, turn: Float, r: Float = 24f) {
    val w = r * abs(turn).coerceAtLeast(0.14f)
    drawOval(GoldDark, Offset(at.x - w, at.y - r), Size(w * 2, r * 2))
    drawOval(Gold, Offset(at.x - w * 0.86f, at.y - r * 0.86f), Size(w * 1.72f, r * 1.72f))
    // The dollar sign: an S of two arcs with a bar through it, narrowing as the coin turns.
    scale(w / r, 1f, pivot = at) {
        val line = Stroke(r * 0.15f, cap = StrokeCap.Round)
        val s = r * 0.42f
        drawArc(GoldDark, 330f, -240f, false, Offset(at.x - s / 1.4f, at.y - s), Size(s * 1.43f, s), style = line)
        drawArc(GoldDark, 270f, 240f, false, Offset(at.x - s / 1.4f, at.y), Size(s * 1.43f, s), style = line)
        drawLine(GoldDark, Offset(at.x, at.y - r * 0.62f), Offset(at.x, at.y + r * 0.62f), r * 0.11f, StrokeCap.Round)
    }
}

private fun DrawScope.confetti(bits: List<Bit>, t: Float) {
    for (b in bits) {
        val x = 150f + cos(b.angle) * b.speed * t
        val y = 126f + sin(b.angle) * b.speed * t + 130f * t * t
        val flat = abs(cos(b.spin * t * PI / 180).toFloat()).coerceAtLeast(0.25f)
        drawRoundRect(b.color, Offset(x - b.size / 2, y - b.size * flat / 2), Size(b.size, b.size * flat), CornerRadius(1.5f), alpha = (1f - t * t).coerceIn(0f, 1f))
    }
}
