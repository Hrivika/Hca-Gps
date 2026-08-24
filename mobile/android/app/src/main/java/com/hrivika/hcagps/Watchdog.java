package com.hrivika.hcagps;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * Phones from several manufacturers stop background apps aggressively, whatever
 * the platform rules say. This alarm checks periodically that tracking is still
 * running during a shift and restarts it if it is not.
 *
 * Restarting a service from the background is only permitted on Android 12 and
 * later when the app is exempt from battery optimisation — which is exactly the
 * exemption the app asks the driver for during setup.
 */
public class Watchdog extends BroadcastReceiver {

    private static final String TAG = "HcaWatchdog";
    private static final String ACTION = "com.hrivika.hcagps.WATCHDOG";
    private static final long INTERVAL_MS = 15 * 60 * 1000L;
    private static final long SOON_MS = 5000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        Prefs prefs = new Prefs(context);
        if (!prefs.tracking()) {
            cancel(context);
            return;
        }
        if (!TrackingService.isRunning()) {
            Log.w(TAG, "tracking service was not running during a shift — restarting");
            try {
                TrackingService.start(context);
            } catch (Exception e) {
                Log.w(TAG, "could not restart: " + e.getMessage());
            }
        }
        schedule(context);
    }

    static void schedule(Context context) {
        arm(context, System.currentTimeMillis() + INTERVAL_MS);
    }

    static void scheduleSoon(Context context) {
        arm(context, System.currentTimeMillis() + SOON_MS);
    }

    private static void arm(Context context, long triggerAt) {
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms == null) {
            return;
        }
        try {
            // Inexact on purpose: an exact alarm would need a permission the
            // Play Store restricts, and a quarter of an hour is close enough.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending(context));
            } else {
                alarms.set(AlarmManager.RTC_WAKEUP, triggerAt, pending(context));
            }
        } catch (Exception e) {
            Log.w(TAG, "could not schedule: " + e.getMessage());
        }
    }

    static void cancel(Context context) {
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms != null) {
            alarms.cancel(pending(context));
        }
    }

    private static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, Watchdog.class);
        intent.setAction(ACTION);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags = flags | PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, 1, intent, flags);
    }
}
