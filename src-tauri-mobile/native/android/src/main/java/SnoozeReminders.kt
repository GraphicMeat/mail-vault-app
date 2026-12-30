// MailVault mobile: the reminder at a snoozed message's time. A background run may come long after
// it, so (as Background.swift does on iOS) the engine's reminders are read each time the app leaves
// the front and after each run, and one alarm waits for the soonest. They are kept in the app's
// own preferences, so the alarm posts without opening the engine. The message itself moves back
// at the next run or launch.
// shortcut: Android 12 and later deliver this alarm up to about an hour late when the phone sleeps;
// a prompt one needs the "Alarms & reminders" permission, which Play keeps for clocks and calendars.
// A restart drops the alarm: WorkManager's next run posts what came due and sets it again.

package com.mailvault.mvnative

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

class SnoozeAlarm : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = SnoozeReminders.postDue(context)
}

object SnoozeReminders {
    private const val KEY = "snoozes"

    /** The soonest of `times` (Unix ms) still to come, or null. */
    @JvmStatic
    fun next(times: List<Long>, now: Long): Long? = times.filter { it > now }.minOrNull()

    /** Held while the engine's reminders are read, never by the alarm (on the main thread). */
    private val reading = Any()

    /** Replaces the kept reminders with the engine's, and sets the alarm. Reads the database: call
     *  it off the main thread. */
    fun schedule(context: Context) {
        synchronized(reading) {
            val reply = try {
                JSONObject(nativeSnoozes(context.dataDir.absolutePath, context.cacheDir.absolutePath) ?: return)
            } catch (e: Throwable) {
                Log.w("MailVault", "MV_MOBILE {\"snoozeReminderError\":\"${e.javaClass.simpleName}\"}")
                return
            }
            // Without the list the engine could not be read: what is kept stays.
            if (reply.has("reminders")) replace(context, reply)
        }
    }

    @Synchronized
    private fun replace(context: Context, reply: JSONObject) {
        // One time for both, so a reminder due between the two is not dropped unposted. One already
        // past was posted when it came; the engine wakes its message at its next pass.
        val now = System.currentTimeMillis()
        postDue(context, now)
        keep(context, reply, now)
    }

    /** Posts the kept reminders whose time has come, and sets the alarm for the rest. */
    @Synchronized
    fun postDue(context: Context, now: Long = System.currentTimeMillis()) {
        val reply = try { JSONObject(store(context).getString(KEY, null) ?: return) } catch (e: Exception) { return }
        val due = JSONArray()
        for (note in notes(reply)) if (note.optLong("at") <= now) due.put(note)
        keep(context, reply, now)
        if (due.length() > 0) {
            Notifier.post(context, JSONObject().put("channel", reply.optString("channel")).put("sound", reply.optBoolean("sound", true)).put("notes", due).toString())
        }
    }

    private fun store(context: Context) = context.getSharedPreferences("mv-snooze", Context.MODE_PRIVATE)

    private fun notes(reply: JSONObject): List<JSONObject> {
        val all = reply.optJSONArray("reminders") ?: return emptyList()
        return (0 until all.length()).mapNotNull { all.optJSONObject(it) }
    }

    /** Keeps `reply` with only the reminders after `now`, and sets the alarm for the soonest. */
    private fun keep(context: Context, reply: JSONObject, now: Long) {
        val later = notes(reply).filter { it.optLong("at") > now }
        // On disk before a note is posted: a process that dies here never posts it twice.
        store(context).edit().putString(KEY, reply.put("reminders", JSONArray(later)).toString()).commit()
        val alarms = context.getSystemService(AlarmManager::class.java) ?: return
        val alarm = PendingIntent.getBroadcast(
            context, 0, Intent(context, SnoozeAlarm::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val at = next(later.map { it.optLong("at") }, now)
        when {
            at == null -> alarms.cancel(alarm)
            Build.VERSION.SDK_INT < 31 -> alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm)
            else -> alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm)
        }
    }

    /** The shell's `Java_com_mailvault_mvnative_SnoozeReminders_nativeSnoozes`. */
    @JvmStatic
    private external fun nativeSnoozes(dataDir: String, cacheDir: String): String?
}
