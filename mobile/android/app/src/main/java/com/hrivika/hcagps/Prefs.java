package com.hrivika.hcagps;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * The few things the background service must remember across process death:
 * where to send points, who is sending them, and whether a shift is running.
 */
final class Prefs {

    private static final String FILE = "hca_tracker";

    private final SharedPreferences prefs;

    Prefs(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    String serverUrl() {
        return prefs.getString("server_url", "");
    }

    String token() {
        return prefs.getString("token", "");
    }

    String staffName() {
        return prefs.getString("staff_name", "");
    }

    /** True while a shift is running. The watchdog and boot receiver key off this. */
    boolean tracking() {
        return prefs.getBoolean("tracking", false);
    }

    long lastFixAt() {
        return prefs.getLong("last_fix_at", 0L);
    }

    long lastUploadAt() {
        return prefs.getLong("last_upload_at", 0L);
    }

    String lastError() {
        return prefs.getString("last_error", "");
    }

    void setSession(String serverUrl, String token, String staffName) {
        prefs.edit()
                .putString("server_url", stripTrailingSlash(serverUrl))
                .putString("token", token)
                .putString("staff_name", staffName == null ? "" : staffName)
                .apply();
    }

    void setTracking(boolean value) {
        prefs.edit().putBoolean("tracking", value).apply();
    }

    void setLastFixAt(long value) {
        prefs.edit().putLong("last_fix_at", value).apply();
    }

    void setLastUploadAt(long value) {
        prefs.edit().putLong("last_upload_at", value).apply();
    }

    void setLastError(String value) {
        prefs.edit().putString("last_error", value == null ? "" : value).apply();
    }

    /* ---------------------------- updates ---------------------------- */

    /** The bundle the app is running now, or empty for the one inside the APK. */
    String activeBundle() {
        return prefs.getString("active_bundle", "");
    }

    /** Downloaded and waiting to be switched to at the next launch. */
    String pendingBundle() {
        return prefs.getString("pending_bundle", "");
    }

    /**
     * False between activating a bundle and the app confirming it started
     * properly. A bundle still unconfirmed at the next launch is treated as
     * broken and rolled back.
     */
    boolean bundleConfirmed() {
        return prefs.getBoolean("bundle_confirmed", true);
    }

    /** Versions that failed to start, so a bad build is never retried. */
    java.util.Set<String> rejectedBundles() {
        return new java.util.HashSet<>(prefs.getStringSet("rejected_bundles", new java.util.HashSet<String>()));
    }

    void setActiveBundle(String version) {
        prefs.edit().putString("active_bundle", version == null ? "" : version).apply();
    }

    void setPendingBundle(String version) {
        prefs.edit().putString("pending_bundle", version == null ? "" : version).apply();
    }

    void setBundleConfirmed(boolean value) {
        prefs.edit().putBoolean("bundle_confirmed", value).apply();
    }

    void rejectBundle(String version) {
        if (version == null || version.isEmpty()) {
            return;
        }
        java.util.Set<String> rejected = rejectedBundles();
        rejected.add(version);
        // Keep the list from growing without bound over the app's lifetime.
        while (rejected.size() > 20) {
            rejected.remove(rejected.iterator().next());
        }
        prefs.edit().putStringSet("rejected_bundles", rejected).apply();
    }

    void clearSession() {
        prefs.edit().remove("token").remove("tracking").apply();
    }

    private static String stripTrailingSlash(String url) {
        if (url == null) {
            return "";
        }
        String trimmed = url.trim();
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed;
    }
}
