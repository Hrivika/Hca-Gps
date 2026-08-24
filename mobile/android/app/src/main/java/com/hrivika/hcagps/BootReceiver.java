package com.hrivika.hcagps;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * A driver whose phone restarts mid-round should not have to notice. If a shift
 * was running when the phone went down, tracking resumes as soon as it is back.
 */
public class BootReceiver extends BroadcastReceiver {

    private static final String TAG = "HcaBoot";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) {
            return;
        }
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }

        Prefs prefs = new Prefs(context);
        if (!prefs.tracking()) {
            return;
        }
        Log.i(TAG, "resuming tracking after " + action);
        try {
            TrackingService.start(context);
        } catch (Exception e) {
            Log.w(TAG, "could not resume: " + e.getMessage());
            Watchdog.scheduleSoon(context);
        }
    }
}
