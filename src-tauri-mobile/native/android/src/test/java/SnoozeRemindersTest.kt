package com.mailvault.mvnative

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SnoozeRemindersTest {
    @Test
    fun the_alarm_waits_for_the_soonest_time_to_come() {
        assertEquals(20L, SnoozeReminders.next(listOf(30L, 5L, 20L), 10L))
        assertNull(SnoozeReminders.next(listOf(5L, 10L), 10L))
    }
}
