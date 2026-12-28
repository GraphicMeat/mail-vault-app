package com.mailvault.mvnative

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.webkit.WebView

/**
 * A shake: for a quarter to half a second, three of four readings are well above gravity. A step, a
 * knock or the phone put down has one peak with calm (or a fall) around it.
 */
class ShakeDetector {
    private val readings = ArrayDeque<Pair<Long, Boolean>>()
    private var quietUntil = Long.MIN_VALUE

    /** One accelerometer reading (m/s², gravity included); true once per shake. */
    fun add(timeMs: Long, x: Float, y: Float, z: Float): Boolean {
        if (timeMs < quietUntil) return false
        readings.addLast(Pair(timeMs, x * x + y * y + z * z > HARD * HARD))
        while (timeMs - readings.first().first > WINDOW_MS) readings.removeFirst()
        if (timeMs - readings.first().first < SPAN_MS || readings.size < 4) return false
        if (readings.count { it.second } * 4 < readings.size * 3) return false
        readings.clear()
        quietUntil = timeMs + REST_MS
        return true
    }

    private companion object {
        const val HARD = 13f
        const val WINDOW_MS = 500L
        const val SPAN_MS = 250L
        // The same shake goes on for a moment: it must not undo twice.
        const val REST_MS = 1000L
    }
}

/** Tells the page that the phone was shaken, as `mv-shake` (src/preview/shake.js). Main thread. */
class ShakeWatch(context: Context, private val webView: WebView) : SensorEventListener {
    private val sensors = context.getSystemService(SensorManager::class.java)
    private var detector = ShakeDetector()

    fun start() {
        val sensor = sensors?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return
        detector = ShakeDetector()
        sensors.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME)
    }

    fun stop() {
        sensors?.unregisterListener(this)
    }

    override fun onSensorChanged(event: SensorEvent) {
        val (x, y, z) = event.values
        if (detector.add(event.timestamp / 1_000_000, x, y, z)) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('mv-shake',{cancelable:true}))", null)
        }
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {}
}
