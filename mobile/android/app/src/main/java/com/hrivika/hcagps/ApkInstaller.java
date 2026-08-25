package com.hrivika.hcagps;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * Installing a new native build on a phone the app was sideloaded onto.
 *
 * Android will not install anything silently without device-owner rights, and
 * it should not: the driver taps to confirm. What this does is fetch the file,
 * check it is the one the server advertised, and hand it to the system
 * installer.
 */
final class ApkInstaller {

    private static final String TAG = "HcaApkInstaller";
    private static final long MAX_APK_BYTES = 300L * 1024 * 1024;

    private final Context context;
    private final Prefs prefs;

    ApkInstaller(Context context) {
        this.context = context.getApplicationContext();
        this.prefs = new Prefs(this.context);
    }

    /** Whether the driver has allowed this app to install builds. */
    boolean canInstall() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    /** Sends the driver to the one switch Android needs for sideloaded updates. */
    void requestInstallPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception e) {
            Log.w(TAG, "could not open the install-permission screen: " + e.getMessage());
        }
    }

    /**
     * Downloads a build, verifies it, and opens the installer.
     *
     * @return null on success, or a message explaining what went wrong.
     */
    String downloadAndInstall(String urlPath, String expectedSha256) {
        String server = prefs.serverUrl();
        String token = prefs.token();
        if (server.isEmpty() || token.isEmpty()) {
            return "Sign in before updating";
        }

        File dir = new File(context.getCacheDir(), "updates");
        if (!dir.exists() && !dir.mkdirs()) {
            return "Could not prepare the download";
        }
        // Only one build is ever kept; the previous one is of no use.
        File[] stale = dir.listFiles();
        if (stale != null) {
            for (File file : stale) {
                file.delete();
            }
        }

        File apk = new File(dir, "update.apk");
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(server + urlPath).openConnection();
            connection.setConnectTimeout(20000);
            connection.setReadTimeout(120000);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            if (connection.getResponseCode() != 200) {
                return "The server refused the download (" + connection.getResponseCode() + ")";
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            InputStream in = connection.getInputStream();
            OutputStream out = new FileOutputStream(apk);
            long total = 0;
            try {
                byte[] buffer = new byte[32768];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_APK_BYTES) {
                        return "That build is unexpectedly large";
                    }
                    digest.update(buffer, 0, read);
                    out.write(buffer, 0, read);
                }
                out.flush();
            } finally {
                try { out.close(); } catch (Exception ignored) { }
                try { in.close(); } catch (Exception ignored) { }
            }

            String actual = toHex(digest.digest());
            if (expectedSha256 != null && !expectedSha256.isEmpty() && !actual.equalsIgnoreCase(expectedSha256)) {
                apk.delete();
                return "The download did not match the expected file";
            }
        } catch (Exception e) {
            apk.delete();
            return "Download failed: " + e.getMessage();
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }

        if (!canInstall()) {
            requestInstallPermission();
            return "Allow this app to install updates, then tap Update again";
        }

        try {
            Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            context.startActivity(intent);
            return null;
        } catch (Exception e) {
            Log.w(TAG, "could not start the installer: " + e.getMessage());
            return "Could not open the installer: " + e.getMessage();
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder hex = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            hex.append(Character.forDigit((b >> 4) & 0xf, 16));
            hex.append(Character.forDigit(b & 0xf, 16));
        }
        return hex.toString();
    }
}
