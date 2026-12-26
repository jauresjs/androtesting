package com.androtesting.host.runner

/** One line of a test script. [source] is the line as written, for reports. */
sealed interface Step {
    val line: Int
    val source: String

    data class Open(override val line: Int, override val source: String) : Step
    data class Type(override val line: Int, override val source: String, val text: String, val into: String) : Step
    data class Tap(override val line: Int, override val source: String, val target: String) : Step
    data class Check(override val line: Int, override val source: String, val target: String, val visible: Boolean) : Step
    data class Wait(override val line: Int, override val source: String, val seconds: Int) : Step
    data class Screenshot(override val line: Int, override val source: String) : Step
}

class ScriptException(message: String) : Exception(message)

/**
 * Reads the test format. One step per line; a leading "- " is optional, blank lines and
 * lines starting with # are skipped. Inside quotes, \" is a quote and \\ a backslash.
 *
 *     - open app
 *     - type "Ada" into "Name"
 *     - tap "Greet"
 *     - check "Hello, Ada!" is visible
 *     - check "Error" is not visible
 *     - wait 2 seconds
 *     - screenshot
 *
 * The whole script is checked before anything is installed.
 */
object TestScript {

    const val MAX_STEPS = 200
    const val MAX_WAIT_SECONDS = 60

    private const val QUOTED = """"((?:[^"\\]|\\.)*)""""
    private val OPEN = Regex("""open app""", RegexOption.IGNORE_CASE)
    private val TYPE = Regex("""type $QUOTED into $QUOTED""", RegexOption.IGNORE_CASE)
    private val TAP = Regex("""tap $QUOTED""", RegexOption.IGNORE_CASE)
    private val CHECK = Regex("""check $QUOTED is (not )?visible""", RegexOption.IGNORE_CASE)
    private val WAIT = Regex("""wait (\d{1,4}) seconds?""", RegexOption.IGNORE_CASE)
    private val SCREENSHOT = Regex("""screenshot""", RegexOption.IGNORE_CASE)

    fun parse(text: String): List<Step> {
        val steps = text.removePrefix("\uFEFF").lines().mapIndexedNotNull { i, raw ->
            val source = raw.trim().removePrefix("-").trim()
            if (source.isEmpty() || source.startsWith("#")) null else parseLine(i + 1, source)
        }
        if (steps.isEmpty()) throw ScriptException("The script has no steps.")
        if (steps.size > MAX_STEPS) throw ScriptException("The script has ${steps.size} steps; the limit is $MAX_STEPS.")
        if (steps.first() !is Step.Open) throw ScriptException("Line ${steps.first().line}: the first step must be: open app")
        return steps
    }

    private fun parseLine(n: Int, s: String): Step {
        if (OPEN.matches(s)) return Step.Open(n, s)
        if (SCREENSHOT.matches(s)) return Step.Screenshot(n, s)
        TYPE.matchEntire(s)?.let { return Step.Type(n, s, unescape(it.groupValues[1]), target(n, it.groupValues[2])) }
        TAP.matchEntire(s)?.let { return Step.Tap(n, s, target(n, it.groupValues[1])) }
        CHECK.matchEntire(s)?.let { return Step.Check(n, s, target(n, it.groupValues[1]), it.groupValues[2].isEmpty()) }
        WAIT.matchEntire(s)?.let {
            val seconds = it.groupValues[1].toInt()
            if (seconds !in 1..MAX_WAIT_SECONDS) throw ScriptException("Line $n: wait must be 1 to $MAX_WAIT_SECONDS seconds.")
            return Step.Wait(n, s, seconds)
        }
        throw ScriptException("Line $n: not a step I know: $s")
    }

    private fun target(n: Int, raw: String): String =
        unescape(raw).ifBlank { throw ScriptException("Line $n: the name in quotes is empty.") }

    private fun unescape(s: String) = s.replace(Regex("""\\(.)"""), "$1")
}
