package com.androtesting.host.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Colours the Material scheme has no slot for: states, and the hero card's gradient. */
@Immutable
data class Extra(
    val good: Color, val goodSoft: Color,
    val warn: Color, val warnSoft: Color,
    val bad: Color, val badSoft: Color,
    val muted: Color, val line: Color,
    val hero: Brush,
)

private val Indigo = Color(0xFF6366F1)
private val Violet = Color(0xFF8B5CF6)

private val LightColors = lightColorScheme(
    primary = Color(0xFF4F46E5), onPrimary = Color.White,
    primaryContainer = Color(0xFFE0E7FF), onPrimaryContainer = Color(0xFF1E1B4B),
    background = Color(0xFFF5F6FA), onBackground = Color(0xFF0F172A),
    surface = Color.White, onSurface = Color(0xFF0F172A),
    surfaceVariant = Color(0xFFF1F3F9), onSurfaceVariant = Color(0xFF64748B),
    outline = Color(0xFFE2E8F0), outlineVariant = Color(0xFFE2E8F0),
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF8B8CFB), onPrimary = Color(0xFF14123A),
    primaryContainer = Color(0xFF2A2A5E), onPrimaryContainer = Color(0xFFE0E7FF),
    background = Color(0xFF0B0E14), onBackground = Color(0xFFE5E9F2),
    surface = Color(0xFF131824), onSurface = Color(0xFFE5E9F2),
    surfaceVariant = Color(0xFF1A2030), onSurfaceVariant = Color(0xFF94A0B8),
    outline = Color(0xFF242B3B), outlineVariant = Color(0xFF242B3B),
)

private val LightExtra = Extra(
    good = Color(0xFF059669), goodSoft = Color(0xFFD1FAE5),
    warn = Color(0xFFB45309), warnSoft = Color(0xFFFEF3C7),
    bad = Color(0xFFDC2626), badSoft = Color(0xFFFEE2E2),
    muted = Color(0xFF64748B), line = Color(0xFFE2E8F0),
    hero = Brush.linearGradient(listOf(Color(0xFF4F46E5), Violet)),
)

private val DarkExtra = Extra(
    good = Color(0xFF34D399), goodSoft = Color(0xFF0E3A2C),
    warn = Color(0xFFFBBF24), warnSoft = Color(0xFF3A2E10),
    bad = Color(0xFFF87171), badSoft = Color(0xFF3B1616),
    muted = Color(0xFF94A0B8), line = Color(0xFF242B3B),
    hero = Brush.linearGradient(listOf(Indigo, Color(0xFF7C3AED))),
)

val LocalExtra = staticCompositionLocalOf { LightExtra }

private val AppTypography = Typography(
    headlineLarge = TextStyle(fontSize = 34.sp, lineHeight = 40.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.5).sp),
    headlineSmall = TextStyle(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.2).sp),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
    titleSmall = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 21.sp),
    bodySmall = TextStyle(fontSize = 12.sp, lineHeight = 17.sp),
    labelLarge = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.3.sp),
)

private val AppShapes = Shapes(
    small = androidx.compose.foundation.shape.RoundedCornerShape(10.dp),
    medium = androidx.compose.foundation.shape.RoundedCornerShape(14.dp),
    large = androidx.compose.foundation.shape.RoundedCornerShape(20.dp),
)

@Composable
fun HostTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    CompositionLocalProvider(LocalExtra provides if (dark) DarkExtra else LightExtra) {
        MaterialTheme(
            colorScheme = if (dark) DarkColors else LightColors,
            typography = AppTypography,
            shapes = AppShapes,
            content = content,
        )
    }
}
