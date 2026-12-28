package com.mailvault.mvnative

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import org.junit.Assert.assertEquals
import org.junit.Test

class ShakeDetectorTest {
    /** Shakes counted over `ms` of readings, one each 20 ms, of `x` across the phone lying flat. */
    private fun shakes(ms: Long, x: (Long) -> Double): Int {
        val detector = ShakeDetector()
        return (0L..ms step 20).count { detector.add(it, x(it).toFloat(), 0f, 9.8f) }
    }

    @Test
    fun a_shake_counts_once() {
        assertEquals(1, shakes(900) { 30 * sin(2 * PI * 5 * it / 1000) })
    }

    @Test
    fun a_second_shake_after_a_rest_counts_again() {
        assertEquals(2, shakes(3000) { if (it < 600 || it > 2000 && it < 2600) 30 * sin(2 * PI * 5 * it / 1000) else 0.0 })
    }

    @Test
    fun lying_still_a_knock_and_steps_are_no_shake() {
        assertEquals(0, shakes(3000) { 0.0 })
        assertEquals(0, shakes(3000) { if (it in 1000..1100) 40.0 else 0.0 })
        // Running: a hard peak at each step, near three a second.
        assertEquals(0, shakes(5000) { val s = abs(sin(PI * 2.8 * it / 1000)); if (s > 0.8) 25 * s else 0.0 })
    }
}
