package com.androtesting.sample

import android.app.ActivityOptions
import android.content.Intent
import android.util.Log
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.closeSoftKeyboard
import androidx.test.espresso.action.ViewActions.typeText
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test
import org.junit.runner.RunWith

/** The same test started three ways, to learn which of them works on the hidden display. */
@RunWith(AndroidJUnit4::class)
class GreetingTest {

    /** As any developer would write it. */
    @Test
    fun unchanged() {
        ActivityScenario.launch(SampleActivity::class.java).use { greet(it) }
    }

    /** Asks for the display passed as `-e displayId N`. */
    @Test
    fun aimed() {
        val id = InstrumentationRegistry.getArguments().getString("displayId")!!.toInt()
        val intent = Intent(ApplicationProvider.getApplicationContext(), SampleActivity::class.java)
        val options = ActivityOptions.makeBasic().setLaunchDisplayId(id).toBundle()
        ActivityScenario.launch<SampleActivity>(intent, options).use { greet(it) }
    }

    /** Starts normally, then leaves time for the shell to move the task to another display. */
    @Test
    fun moved() {
        ActivityScenario.launch(SampleActivity::class.java).use {
            Thread.sleep(6_000)
            greet(it)
        }
    }

    private fun greet(scenario: ActivityScenario<SampleActivity>) {
        logDisplay("before", scenario)
        onView(withId(R.id.name)).perform(typeText("Ada"), closeSoftKeyboard())
        onView(withId(R.id.greet)).perform(click())
        onView(withId(R.id.result)).check(matches(withText("Hello, Ada!")))
        logDisplay("after", scenario)
    }

    @Suppress("DEPRECATION")
    private fun logDisplay(step: String, scenario: ActivityScenario<SampleActivity>) =
        scenario.onActivity { Log.i("ATSample", "$step: display ${it.windowManager.defaultDisplay.displayId}") }
}
