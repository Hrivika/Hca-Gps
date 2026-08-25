package com.hrivika.hcagps;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins have to be registered before the bridge starts.
        // The updater must be present at that point too: it decides which copy
        // of the web layer this launch will run.
        registerPlugin(HcaTrackerPlugin.class);
        registerPlugin(HcaUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
