package com.androtesting.sample

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Type a name, tap the button, read the greeting. "Crash" is there to test crash reports.
 * "Start counting" starts a background counter, to test apps kept on a phone after a test.
 */
class SampleActivity : Activity() {
    private lateinit var counted: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val name = EditText(this).apply { id = R.id.name; hint = "Name" }
        val result = TextView(this).apply { id = R.id.result; textSize = 24f }
        val greet = Button(this).apply {
            id = R.id.greet
            text = "Greet"
            setOnClickListener { result.text = "Hello, ${name.text}!" }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 48)
            addView(name); addView(greet); addView(result)
            addView(Button(this@SampleActivity).apply {
                text = "Crash"
                setOnClickListener { error("crashed on purpose") }
            })
            addView(Button(this@SampleActivity).apply {
                text = "Start counting"
                setOnClickListener {
                    startForegroundService(Intent(this@SampleActivity, CounterService::class.java))
                    counted.text = "Counting started"
                }
            })
            counted = TextView(this@SampleActivity).apply { textSize = 18f }
            addView(counted)
        })
    }

    override fun onResume() {
        super.onResume()
        val n = CounterService.count(this)
        if (n > 0) counted.text = "Counted $n seconds" + if (n >= 20) "\nCounted 20 seconds or more" else ""
    }
}
