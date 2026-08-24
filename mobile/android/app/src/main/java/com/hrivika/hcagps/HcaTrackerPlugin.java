package com.hrivika.hcagps;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * The bridge between the staff app and the background service.
 *
 * The web layer never handles a location itself in the app build: it hands over
 * the server address and the driver's token, and the service does the rest.
 */
@CapacitorPlugin(
        name = "HcaTracker",
        permissions = {
                @Permission(alias = "location", strings = {
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                }),
                @Permission(alias = "background", strings = {
                        Manifest.permission.ACCESS_BACKGROUND_LOCATION
                }),
                @Permission(alias = "notifications", strings = {
                        Manifest.permission.POST_NOTIFICATIONS
                })
        }
)
public class HcaTrackerPlugin extends Plugin {

    /** Begin a shift: remember the session and start the foreground service. */
    @PluginMethod
    public void start(PluginCall call) {
        String serverUrl = call.getString("serverUrl", "");
        String token = call.getString("token", "");
        String staffName = call.getString("staffName", "");

        if (serverUrl == null || serverUrl.isEmpty() || token == null || token.isEmpty()) {
            call.reject("A server address and a signed-in driver are both needed");
            return;
        }
        if (!hasLocationPermission()) {
            call.reject("Location permission has not been granted");
            return;
        }

        Prefs prefs = new Prefs(getContext());
        prefs.setSession(serverUrl, token, staffName);
        prefs.setLastError("");
        prefs.setTracking(true);
        TrackingService.start(getContext());

        JSObject result = new JSObject();
        result.put("started", true);
        call.resolve(result);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        TrackingService.stop(getContext());
        new Prefs(getContext()).setTracking(false);
        call.resolve();
    }

    /** Everything the app needs to tell the driver what is and is not set up. */
    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObject());
    }

    private JSObject statusObject() {
        Context context = getContext();
        Prefs prefs = new Prefs(context);
        PointQueue queue = new PointQueue(context);

        JSObject status = new JSObject();
        status.put("platform", "android");
        status.put("tracking", prefs.tracking());
        status.put("serviceRunning", TrackingService.isRunning());
        status.put("queued", queue.count());
        status.put("lastFixAt", prefs.lastFixAt());
        status.put("lastUploadAt", prefs.lastUploadAt());
        status.put("lastError", prefs.lastError());

        status.put("locationPermission", hasLocationPermission());
        status.put("backgroundPermission", hasBackgroundPermission());
        status.put("notificationsPermission", hasNotificationPermission());
        status.put("locationServicesOn", locationServicesOn());
        status.put("batteryUnrestricted", isIgnoringBatteryOptimisations());

        status.put("manufacturer", Build.MANUFACTURER);
        status.put("model", Build.MODEL);
        status.put("osVersion", Build.VERSION.RELEASE);
        status.put("sdkInt", Build.VERSION.SDK_INT);
        status.put("appVersion", appVersion());
        status.put("needsAutostartSetup", isKnownAggressiveVendor());
        return status;
    }

    /* ------------------------------------------------------------------ *
     * Permissions
     * ------------------------------------------------------------------ */
    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        if (hasLocationPermission()) {
            call.resolve(statusObject());
            return;
        }
        requestPermissionForAlias("location", call, "afterLocationPermission");
    }

    @PermissionCallback
    private void afterLocationPermission(PluginCall call) {
        call.resolve(statusObject());
    }

    /**
     * Android 11 and later will not grant "all the time" from a dialogue; the
     * driver has to choose it in Settings. The app detects that and sends them
     * to the right screen rather than asking again pointlessly.
     */
    @PluginMethod
    public void requestBackgroundPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || hasBackgroundPermission()) {
            call.resolve(statusObject());
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            openAppSettingsScreen();
            call.resolve(statusObject());
            return;
        }
        requestPermissionForAlias("background", call, "afterBackgroundPermission");
    }

    @PermissionCallback
    private void afterBackgroundPermission(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || hasNotificationPermission()) {
            call.resolve(statusObject());
            return;
        }
        requestPermissionForAlias("notifications", call, "afterNotificationPermission");
    }

    @PermissionCallback
    private void afterNotificationPermission(PluginCall call) {
        call.resolve(statusObject());
    }

    /** Asks Android to stop putting the app to sleep. Without this, OEM battery managers win. */
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || isIgnoringBatteryOptimisations()) {
            call.resolve(statusObject());
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception e) {
            openBatterySettingsScreen();
        }
        call.resolve(statusObject());
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        openAppSettingsScreen();
        call.resolve();
    }

    /**
     * Xiaomi, Oppo, Vivo and others hide a separate "autostart" switch that has
     * to be on or the app is killed regardless of every Android-level setting.
     */
    @PluginMethod
    public void openAutostartSettings(PluginCall call) {
        String[][] candidates = {
                {"com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"},
                {"com.letv.android.letvsafe", "com.letv.android.letvsafe.AutobootManageActivity"},
                {"com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"},
                {"com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"},
                {"com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"},
                {"com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"},
                {"com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"},
                {"com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"},
                {"com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"},
                {"com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"},
                {"com.asus.mobilemanager", "com.asus.mobilemanager.autostart.AutoStartActivity"}
        };

        for (String[] candidate : candidates) {
            Intent intent = new Intent();
            intent.setClassName(candidate[0], candidate[1]);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (getContext().getPackageManager().resolveActivity(intent, 0) != null) {
                try {
                    getContext().startActivity(intent);
                    call.resolve();
                    return;
                } catch (Exception ignored) {
                    // Try the next one.
                }
            }
        }
        openAppSettingsScreen();
        call.resolve();
    }

    /** Sends the phone's setup to the server so a manager sees problems early. */
    @PluginMethod
    public void reportDeviceStatus(PluginCall call) {
        final JSObject status = statusObject();
        final Context context = getContext();
        new Thread(new Runnable() {
            @Override
            public void run() {
                PointQueue queue = new PointQueue(context);
                Uploader uploader = new Uploader(context, queue, null);
                uploader.postDeviceStatus(status);
            }
        }).start();
        call.resolve(status);
    }

    /* ------------------------------------------------------------------ */
    private void openAppSettingsScreen() {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception ignored) {
            // Nothing else to try.
        }
    }

    private void openBatterySettingsScreen() {
        try {
            Intent intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception ignored) {
            openAppSettingsScreen();
        }
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasBackgroundPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return hasLocationPermission();
        }
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean locationServicesOn() {
        LocationManager manager = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (manager == null) {
            return false;
        }
        try {
            return manager.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    || manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception e) {
            return false;
        }
    }

    private boolean isIgnoringBatteryOptimisations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        PowerManager power = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        if (power == null) {
            return false;
        }
        return power.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    private boolean isKnownAggressiveVendor() {
        String vendor = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase();
        return vendor.contains("xiaomi") || vendor.contains("redmi") || vendor.contains("poco")
                || vendor.contains("oppo") || vendor.contains("realme") || vendor.contains("oneplus")
                || vendor.contains("vivo") || vendor.contains("iqoo") || vendor.contains("huawei")
                || vendor.contains("honor") || vendor.contains("meizu") || vendor.contains("asus")
                || vendor.contains("tecno") || vendor.contains("infinix") || vendor.contains("itel");
    }

    private String appVersion() {
        try {
            return getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "unknown";
        }
    }
}
