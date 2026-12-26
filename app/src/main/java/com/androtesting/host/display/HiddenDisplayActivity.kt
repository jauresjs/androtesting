package com.androtesting.host.display

import android.graphics.BitmapFactory
import android.os.Bundle
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Developer test bench for the hidden display: create it, launch an app onto it,
 * inject a tap, and pull a frame back - all without touching the physical screen.
 */
class HiddenDisplayActivity : AppCompatActivity() {

    private lateinit var status: TextView
    private lateinit var preview: ImageView
    private val listener: (String) -> Unit = { show(it) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = "Hidden display"

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 48)
        }
        fun button(label: String, onClick: () -> Unit) = Button(this).apply {
            text = label
            setOnClickListener { onClick() }
            column.addView(this, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        button("1. Create hidden display") { work("create") { HiddenDisplayClient.create() } }
        button("2. Launch Settings on it") { work("launch") { HiddenDisplayClient.launch(SETTINGS) } }
        button("3. Tap its centre") { work("tap") { HiddenDisplayClient.tap() } }
        button("4. Capture frame") { capture() }
        button("5. Remove display") {
            work("remove") {
                withContext(Dispatchers.Main) { preview.setImageDrawable(null) }
                HiddenDisplayClient.remove()
            }
        }
        status = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(0, 24, 0, 24)
        }
        column.addView(status, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        preview = ImageView(this).apply {
            adjustViewBounds = true
            setBackgroundColor(0xFF202020.toInt())
        }
        column.addView(preview, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        setContentView(ScrollView(this).apply { addView(column) })

        HiddenDisplayClient.addListener(listener)
        show(HiddenDisplayClient.bind(this))
    }

    override fun onDestroy() {
        HiddenDisplayClient.removeListener(listener)
        super.onDestroy()
    }

    private fun capture() = work("capture") {
        val jpeg = HiddenDisplayClient.capture()
        if (jpeg.isEmpty()) return@work "No frame yet (nothing has drawn on the display)."
        val bmp = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size)
        withContext(Dispatchers.Main) { preview.setImageBitmap(bmp) }
        "frame ${bmp.width}x${bmp.height}, ${jpeg.size / 1024} KB"
    }

    private fun work(label: String, block: suspend () -> String) {
        lifecycleScope.launch {
            val text = withContext(Dispatchers.IO) {
                try {
                    block()
                } catch (t: Throwable) {
                    "$label failed: ${t.javaClass.simpleName}: ${t.message}"
                }
            }
            show("[$label] $text")
        }
    }

    private fun show(text: String) = runOnUiThread { status.text = text }

    companion object {
        private const val SETTINGS = "com.android.settings/.Settings"
    }
}
