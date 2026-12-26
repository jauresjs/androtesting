package com.androtesting.host.runner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TestScriptTest {

    private fun error(text: String) = assertThrows(ScriptException::class.java) { TestScript.parse(text) }.message!!

    @Test
    fun readsEveryKindOfStep() {
        val steps = TestScript.parse(
            """
            # a comment
            - open app
            - type "Ada" into "Name"
            tap "Greet"

            - CHECK "Hello, Ada!" is visible
            - check "Error" is not visible
            - wait 1 second
            - screenshot
            """.trimIndent()
        )
        assertEquals(
            listOf(
                Step.Open(2, "open app"),
                Step.Type(3, "type \"Ada\" into \"Name\"", "Ada", "Name"),
                Step.Tap(4, "tap \"Greet\"", "Greet"),
                Step.Check(6, "CHECK \"Hello, Ada!\" is visible", "Hello, Ada!", true),
                Step.Check(7, "check \"Error\" is not visible", "Error", false),
                Step.Wait(8, "wait 1 second", 1),
                Step.Screenshot(9, "screenshot"),
            ),
            steps,
        )
    }

    @Test
    fun handlesEscapesEmptyTextAndWindowsFiles() {
        val steps = TestScript.parse("\uFEFF- open app\r\n- type \"say \\\"hi\\\" \\\\ \$1\" into \"Name\"\r\n- type \"\" into \"Name\"\r\n")
        assertEquals("say \"hi\" \\ \$1", (steps[1] as Step.Type).text)
        assertEquals("", (steps[2] as Step.Type).text)
    }

    @Test
    fun namesTheBadLine() {
        assertTrue(error("- open app\n- press \"Greet\"").startsWith("Line 2:"))
        assertTrue(error("- open app\n- tap Greet").startsWith("Line 2:"))
        assertTrue(error("- open app\n- tap \" \"").startsWith("Line 2:"))
        assertTrue(error("- open app\n- wait 61 seconds").startsWith("Line 2:"))
        assertTrue(error("- open app\n- wait 0 seconds").startsWith("Line 2:"))
        assertTrue(error("\n- tap \"Greet\"").startsWith("Line 2:"))
    }

    @Test
    fun rejectsEmptyAndOversizedScripts() {
        error("# nothing\n\n")
        error("open app\n" + "screenshot\n".repeat(TestScript.MAX_STEPS))
    }
}
