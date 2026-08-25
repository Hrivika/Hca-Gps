package com.hrivika.hcagps;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Over-the-air updates for the app's screens and logic.
 *
 * The web layer lives in the APK to start with. When the server publishes a
 * newer one, it is downloaded in the background, checked against the checksum
 * the server advertised, unpacked, and switched to at the next launch — never
 * mid-shift, because reloading the interface while somebody is completing a
 * delivery would be unforgivable.
 *
 * A bundle is only trusted once the app has started on it. If the app fails to
 * confirm a healthy start, that version is rolled back and never tried again,
 * so a bad release cannot brick a fleet of phones that are miles away.
 */
final class Updater {

    private static final String TAG = "HcaUpdater";
    private static final String BUNDLE_DIR = "bundles";
    private static final int CONNECT_TIMEOUT_MS = 20000;
    private static final int READ_TIMEOUT_MS = 60000;
    private static final long MAX_BUNDLE_BYTES = 60L * 1024 * 1024;

    private final Context context;
    private final Prefs prefs;
    private String builtIn;

    Updater(Context context) {
        this.context = context.getApplicationContext();
        this.prefs = new Prefs(this.context);
    }

    /* ------------------------------------------------------------------ *
     * Choosing what to run, at launch
     * ------------------------------------------------------------------ */
    /**
     * Decides which bundle this launch should use and returns its path, or null
     * to use the copy inside the APK.
     *
     * Called before the web layer loads.
     */
    String activateAtLaunch() {
        String pending = prefs.pendingBundle();
        String active = prefs.activeBundle();

        // A bundle that was activated last time and never confirmed did not
        // start properly. Drop it and go back to what worked.
        if (!active.isEmpty() && !prefs.bundleConfirmed()) {
            Log.w(TAG, "bundle " + active + " never confirmed a healthy start — rolling back");
            prefs.rejectBundle(active);
            deleteBundle(active);
            prefs.setActiveBundle("");
            prefs.setBundleConfirmed(true);
            active = "";
        }

        if (!pending.isEmpty() && !prefs.rejectedBundles().contains(pending)) {
            File dir = bundleDir(pending);
            if (new File(dir, "index.html").exists()) {
                Log.i(TAG, "switching to bundle " + pending);
                String previous = active;
                prefs.setActiveBundle(pending);
                prefs.setPendingBundle("");
                prefs.setBundleConfirmed(false);   // proved only once the app starts
                if (!previous.isEmpty() && !previous.equals(pending)) {
                    // Keep the previous bundle until the new one is confirmed.
                    prefs.setPendingBundle("");
                }
                return dir.getAbsolutePath();
            }
            prefs.setPendingBundle("");
        }

        if (active.isEmpty()) {
            return null;
        }
        File dir = bundleDir(active);
        if (!new File(dir, "index.html").exists()) {
            prefs.setActiveBundle("");
            return null;
        }
        return dir.getAbsolutePath();
    }

    /** The app started and its code ran: this version is good. */
    void confirmHealthy() {
        if (!prefs.bundleConfirmed()) {
            Log.i(TAG, "bundle " + prefs.activeBundle() + " confirmed healthy");
            prefs.setBundleConfirmed(true);
            pruneOldBundles();
        }
    }

    boolean awaitingConfirmation() {
        return !prefs.activeBundle().isEmpty() && !prefs.bundleConfirmed();
    }

    /**
     * Gives up on the bundle now running and returns the path to fall back to,
     * or null for the copy inside the APK.
     */
    String rollBackNow() {
        String active = prefs.activeBundle();
        if (active.isEmpty()) {
            return null;
        }
        Log.w(TAG, "rolling back bundle " + active);
        prefs.rejectBundle(active);
        deleteBundle(active);
        prefs.setActiveBundle("");
        prefs.setBundleConfirmed(true);
        return null;
    }

    /** The bundle in use: a downloaded one, or the copy inside the APK. */
    String activeVersion() {
        String active = prefs.activeBundle();
        return active.isEmpty() ? builtInVersion() : active;
    }

    /**
     * The version stamped into the copy that shipped with the APK. Without it
     * a freshly installed phone would report that it is running nothing, and
     * immediately download a bundle identical to the one it already has.
     */
    String builtInVersion() {
        if (builtIn != null) {
            return builtIn;
        }
        builtIn = "";
        InputStream stream = null;
        try {
            stream = context.getAssets().open("public/server-config.js");
            String text = readAll(stream);
            int at = text.indexOf("HCA_WEB_VERSION");
            if (at >= 0) {
                int open = text.indexOf('"', at);
                int close = open >= 0 ? text.indexOf('"', open + 1) : -1;
                if (open >= 0 && close > open) {
                    builtIn = text.substring(open + 1, close);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "could not read the built-in version: " + e.getMessage());
        } finally {
            if (stream != null) {
                try { stream.close(); } catch (IOException ignored) { }
            }
        }
        return builtIn;
    }

    /* ------------------------------------------------------------------ *
     * Fetching
     * ------------------------------------------------------------------ */
    /** Asks the server what this phone should be running. Returns null on failure. */
    JSONObject checkManifest(int versionCode) {
        String server = prefs.serverUrl();
        String token = prefs.token();
        if (server.isEmpty() || token.isEmpty()) {
            return null;
        }
        HttpURLConnection connection = null;
        try {
            String url = server + "/api/app/manifest?web=" + enc(activeVersion()) + "&code=" + versionCode;
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept", "application/json");

            if (connection.getResponseCode() != 200) {
                return null;
            }
            return new JSONObject(readAll(connection.getInputStream()));
        } catch (Exception e) {
            Log.w(TAG, "manifest check failed: " + e.getMessage());
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * Downloads and unpacks a bundle, ready for the next launch.
     * Returns true only if the whole thing succeeded and the checksum matched.
     */
    boolean fetchBundle(String version, String expectedSha256, String urlPath) {
        if (version == null || version.isEmpty()) {
            return false;
        }
        if (prefs.rejectedBundles().contains(version)) {
            Log.w(TAG, "refusing bundle " + version + ": it failed to start before");
            return false;
        }
        if (version.equals(prefs.activeBundle()) || version.equals(prefs.pendingBundle())) {
            return true;
        }

        File temp = new File(context.getCacheDir(), "bundle-" + version + ".zip");
        try {
            String digest = download(prefs.serverUrl() + urlPath, temp);
            if (digest == null) {
                return false;
            }
            if (expectedSha256 != null && !expectedSha256.isEmpty() && !digest.equalsIgnoreCase(expectedSha256)) {
                Log.w(TAG, "checksum mismatch for " + version + " — discarding");
                return false;
            }

            File target = bundleDir(version);
            deleteRecursively(target);
            if (!target.mkdirs()) {
                return false;
            }
            if (!unzip(temp, target)) {
                deleteRecursively(target);
                return false;
            }
            if (!new File(target, "index.html").exists()) {
                Log.w(TAG, "bundle " + version + " has no index.html — discarding");
                deleteRecursively(target);
                return false;
            }

            prefs.setPendingBundle(version);
            Log.i(TAG, "bundle " + version + " ready; it will be used at the next launch");
            return true;
        } catch (Exception e) {
            Log.w(TAG, "bundle download failed: " + e.getMessage());
            return false;
        } finally {
            temp.delete();
        }
    }

    /** Downloads to a file and returns the SHA-256 of what arrived. */
    private String download(String url, File destination) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + prefs.token());
            if (connection.getResponseCode() != 200) {
                Log.w(TAG, "download refused with " + connection.getResponseCode());
                return null;
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            InputStream in = connection.getInputStream();
            OutputStream out = new FileOutputStream(destination);
            long total = 0;
            try {
                byte[] buffer = new byte[16384];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_BUNDLE_BYTES) {
                        Log.w(TAG, "download larger than expected — abandoning");
                        return null;
                    }
                    digest.update(buffer, 0, read);
                    out.write(buffer, 0, read);
                }
                out.flush();
            } finally {
                closeQuietly(out);
                closeQuietly(in);
            }
            return toHex(digest.digest());
        } catch (Exception e) {
            Log.w(TAG, "download failed: " + e.getMessage());
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /** Unpacks the archive, refusing any entry that tries to escape the folder. */
    private boolean unzip(File archive, File target) {
        ZipInputStream zip = null;
        try {
            zip = new ZipInputStream(new java.io.BufferedInputStream(new java.io.FileInputStream(archive)));
            String root = target.getCanonicalPath() + File.separator;
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File out = new File(target, entry.getName());
                if (!out.getCanonicalPath().startsWith(root)) {
                    Log.w(TAG, "refusing entry outside the bundle: " + entry.getName());
                    return false;
                }
                if (entry.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null) {
                    parent.mkdirs();
                }
                OutputStream stream = new FileOutputStream(out);
                try {
                    byte[] buffer = new byte[16384];
                    int read;
                    while ((read = zip.read(buffer)) != -1) {
                        stream.write(buffer, 0, read);
                    }
                } finally {
                    closeQuietly(stream);
                }
                zip.closeEntry();
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "could not unpack: " + e.getMessage());
            return false;
        } finally {
            closeQuietly(zip);
        }
    }

    /* ------------------------------------------------------------------ *
     * Housekeeping
     * ------------------------------------------------------------------ */
    private File bundleDir(String version) {
        return new File(new File(context.getFilesDir(), BUNDLE_DIR), version);
    }

    private void deleteBundle(String version) {
        if (version != null && !version.isEmpty()) {
            deleteRecursively(bundleDir(version));
        }
    }

    /** Keeps only what is in use; old downloads are of no further value. */
    private void pruneOldBundles() {
        File root = new File(context.getFilesDir(), BUNDLE_DIR);
        File[] children = root.listFiles();
        if (children == null) {
            return;
        }
        String active = prefs.activeBundle();
        String pending = prefs.pendingBundle();
        for (File child : children) {
            String name = child.getName();
            if (!name.equals(active) && !name.equals(pending)) {
                deleteRecursively(child);
            }
        }
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) {
            return;
        }
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        file.delete();
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (IOException ignored) {
            // Nothing useful to do.
        }
    }

    private static String readAll(InputStream stream) throws IOException {
        java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = stream.read(chunk)) != -1) {
            buffer.write(chunk, 0, read);
        }
        return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String toHex(byte[] bytes) {
        StringBuilder hex = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            hex.append(Character.forDigit((b >> 4) & 0xf, 16));
            hex.append(Character.forDigit(b & 0xf, 16));
        }
        return hex.toString();
    }

    private static String enc(String value) {
        try {
            return java.net.URLEncoder.encode(value == null ? "" : value, "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }
}
