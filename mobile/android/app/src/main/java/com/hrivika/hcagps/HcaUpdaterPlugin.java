package com.hrivika.hcagps;

import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/**
 * Over-the-air updates, from the app's side.
 *
 * At launch this decides which copy of the web layer to run — the one inside
 * the APK, or a newer one downloaded earlier — and starts a timer. If the app
 * does not report a healthy start before the timer runs out, the new copy is
 * thrown away and the phone goes back to the one that worked. That is what
 * makes it safe to push a change to a fleet that is already out on the road.
 */
@CapacitorPlugin(name = "HcaUpdater")
public class HcaUpdaterPlugin extends Plugin {

    private static final String TAG = "HcaUpdater";

    /** How long a new bundle has to prove it can start. */
    private static final long HEALTH_TIMEOUT_MS = 25000L;

    private Updater updater;
    private Handler mainHandler;
    private Runnable healthCheck;

    @Override
    public void load() {
        updater = new Updater(getContext());
        mainHandler = new Handler(Looper.getMainLooper());

        String path;
        try {
            path = updater.activateAtLaunch();
        } catch (Exception e) {
            Log.w(TAG, "could not choose a bundle: " + e.getMessage());
            return;
        }

        if (path != null) {
            try {
                getBridge().setServerBasePath(path);
            } catch (Exception e) {
                // Falling back to the copy inside the APK is always safe.
                Log.w(TAG, "could not switch to the downloaded bundle: " + e.getMessage());
                updater.rollBackNow();
                return;
            }
        }

        armHealthCheck();
    }

    /**
     * A downloaded bundle that never confirms a healthy start is rolled back
     * without anybody having to touch the phone.
     */
    private void armHealthCheck() {
        if (!updater.awaitingConfirmation()) {
            return;
        }
        healthCheck = new Runnable() {
            @Override
            public void run() {
                if (!updater.awaitingConfirmation()) {
                    return;
                }
                Log.w(TAG, "the new bundle did not start properly — going back to the built-in app");
                updater.rollBackNow();
                try {
                    getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
                } catch (Exception e) {
                    Log.w(TAG, "could not reload the built-in app: " + e.getMessage());
                }
            }
        };
        mainHandler.postDelayed(healthCheck, HEALTH_TIMEOUT_MS);
    }

    /** Called by the app once its own code has loaded and run. */
    @PluginMethod
    public void markLaunchOk(PluginCall call) {
        if (healthCheck != null) {
            mainHandler.removeCallbacks(healthCheck);
            healthCheck = null;
        }
        updater.confirmHealthy();
        call.resolve(info());
    }

    @PluginMethod
    public void info(PluginCall call) {
        call.resolve(info());
    }

    private JSObject info() {
        JSObject result = new JSObject();
        result.put("webVersion", updater.activeVersion());
        result.put("versionCode", versionCode());
        result.put("versionName", versionName());
        result.put("pendingRestart", !new Prefs(getContext()).pendingBundle().isEmpty());
        return result;
    }

    /**
     * Asks the server what is available and, if there is a newer web bundle,
     * fetches it in the background. It is applied at the next launch, never
     * while somebody is in the middle of a delivery.
     */
    @PluginMethod
    public void check(final PluginCall call) {
        final boolean download = call.getBoolean("download", Boolean.TRUE);
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSObject result = new JSObject();
                try {
                    JSONObject manifest = updater.checkManifest(versionCode());
                    if (manifest == null) {
                        result.put("checked", false);
                        result.put("reason", "Could not reach the server");
                        call.resolve(result);
                        return;
                    }

                    JSONObject web = manifest.optJSONObject("web");
                    boolean fetched = false;
                    if (web != null && web.optBoolean("update", false) && download) {
                        fetched = updater.fetchBundle(
                                web.optString("version"),
                                web.optString("sha256"),
                                web.optString("url", "/api/app/web.zip"));
                    }

                    result.put("checked", true);
                    result.put("webVersion", updater.activeVersion());
                    result.put("webUpdateAvailable", web != null && web.optBoolean("update", false));
                    result.put("webUpdateReady", fetched || !new Prefs(getContext()).pendingBundle().isEmpty());

                    JSONObject apk = manifest.optJSONObject("apk");
                    if (apk != null && apk.optBoolean("update", false)) {
                        JSObject build = new JSObject();
                        build.put("versionName", apk.optString("version_name"));
                        build.put("versionCode", apk.optInt("version_code"));
                        build.put("notes", apk.optString("notes"));
                        build.put("mandatory", apk.optBoolean("mandatory"));
                        build.put("url", apk.optString("url"));
                        build.put("sha256", apk.optString("sha256"));
                        build.put("size", apk.optLong("size"));
                        result.put("apkUpdate", build);
                    }
                    call.resolve(result);
                } catch (Exception e) {
                    Log.w(TAG, "update check failed: " + e.getMessage());
                    result.put("checked", false);
                    result.put("reason", e.getMessage());
                    call.resolve(result);
                }
            }
        }).start();
    }

    /**
     * Switches to a downloaded bundle straight away, rather than waiting for
     * the next launch. The app only asks for this when no shift is running, so
     * nothing is interrupted — and the same health check applies, so a bad
     * bundle still rolls itself back.
     */
    @PluginMethod
    public void applyPending(PluginCall call) {
        if (new Prefs(getContext()).pendingBundle().isEmpty()) {
            call.resolve(info());
            return;
        }
        String path;
        try {
            path = updater.activateAtLaunch();
        } catch (Exception e) {
            call.reject("Could not apply the update: " + e.getMessage());
            return;
        }
        if (path == null) {
            call.resolve(info());
            return;
        }
        try {
            getBridge().setServerBasePath(path);
        } catch (Exception e) {
            updater.rollBackNow();
            call.reject("Could not apply the update: " + e.getMessage());
            return;
        }
        armHealthCheck();
        JSObject result = info();
        result.put("applied", true);
        call.resolve(result);
    }

    /** Downloads a new native build and hands it to the system installer. */
    @PluginMethod
    public void installApk(final PluginCall call) {
        final String url = call.getString("url", "");
        final String sha256 = call.getString("sha256", "");
        if (url == null || url.isEmpty()) {
            call.reject("No build to install");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                ApkInstaller installer = new ApkInstaller(getContext());
                String problem = installer.downloadAndInstall(url, sha256);
                JSObject result = new JSObject();
                result.put("started", problem == null);
                if (problem != null) {
                    result.put("problem", problem);
                }
                call.resolve(result);
            }
        }).start();
    }

    private int versionCode() {
        try {
            PackageInfo info = getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return (int) info.getLongVersionCode();
            }
            return info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    private String versionName() {
        try {
            return getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "unknown";
        }
    }
}
