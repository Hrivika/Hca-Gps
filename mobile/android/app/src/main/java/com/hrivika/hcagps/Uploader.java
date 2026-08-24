package com.hrivika.hcagps;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Sends queued points to the server, oldest first, and only deletes them once
 * the server has said yes. Everything here runs off the main thread.
 */
final class Uploader {

    private static final String TAG = "HcaUploader";
    private static final int BATCH = 200;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 20000;

    /** Backoff after a failure, so a server outage does not drain the battery. */
    private static final long[] BACKOFF_MS = {0L, 5000L, 15000L, 60000L, 180000L, 600000L};

    private final Context context;
    private final Prefs prefs;
    private final PointQueue queue;

    private int failures = 0;
    private long nextAttemptAt = 0L;

    interface Listener {
        /** The session is no longer valid; tracking must stop. */
        void onAuthenticationLost();
    }

    private final Listener listener;

    Uploader(Context context, PointQueue queue, Listener listener) {
        this.context = context.getApplicationContext();
        this.prefs = new Prefs(this.context);
        this.queue = queue;
        this.listener = listener;
    }

    boolean readyToTry() {
        return System.currentTimeMillis() >= nextAttemptAt;
    }

    /**
     * Drains as much of the queue as the server will take. Safe to call often —
     * it returns immediately when there is nothing to do or a backoff is running.
     */
    void flush() {
        if (!readyToTry()) {
            return;
        }
        String server = prefs.serverUrl();
        String token = prefs.token();
        if (server.isEmpty() || token.isEmpty()) {
            return;
        }

        for (int round = 0; round < 20; round++) {
            PointQueue.Batch batch = queue.take(BATCH);
            if (batch == null) {
                failures = 0;
                nextAttemptAt = 0L;
                return;
            }

            int status = post(server, token, batch);
            if (status == 200) {
                queue.deleteUpTo(batch.highestId);
                prefs.setLastUploadAt(System.currentTimeMillis());
                prefs.setLastError("");
                failures = 0;
                nextAttemptAt = 0L;
                if (batch.points.length() < BATCH) {
                    return;
                }
                continue;
            }

            if (status == 401 || status == 403) {
                // The driver has been signed out. Keep the points; stop trying.
                prefs.setLastError("Signed out — sign in again to resume tracking");
                if (listener != null) {
                    listener.onAuthenticationLost();
                }
                nextAttemptAt = System.currentTimeMillis() + BACKOFF_MS[BACKOFF_MS.length - 1];
                return;
            }

            failures = Math.min(failures + 1, BACKOFF_MS.length - 1);
            nextAttemptAt = System.currentTimeMillis() + BACKOFF_MS[failures];
            prefs.setLastError(status == 0 ? "No connection to the server" : ("Server replied " + status));
            return;
        }
    }

    private int post(String server, String token, PointQueue.Batch batch) {
        HttpURLConnection connection = null;
        try {
            JSONObject body = new JSONObject();
            body.put("pings", batch.points);

            connection = (HttpURLConnection) new URL(server + "/api/track").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("X-HCA-Client", "android");

            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            OutputStream out = connection.getOutputStream();
            try {
                out.write(payload);
                out.flush();
            } finally {
                out.close();
            }

            int status = connection.getResponseCode();
            drain(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
            return status;
        } catch (Exception e) {
            Log.w(TAG, "upload failed: " + e.getMessage());
            return 0;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /** Reading the response lets the connection be reused rather than torn down. */
    private static void drain(InputStream stream) {
        if (stream == null) {
            return;
        }
        try {
            BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
            try {
                while (reader.readLine() != null) {
                    // discard
                }
            } finally {
                reader.close();
            }
        } catch (Exception ignored) {
            // Nothing useful to do with a failure to read the reply body.
        }
    }

    /**
     * Reports how this phone is configured, so a manager can see a device that
     * is going to stop reporting before it actually does.
     */
    int postDeviceStatus(JSONObject status) {
        String server = prefs.serverUrl();
        String token = prefs.token();
        if (server.isEmpty() || token.isEmpty()) {
            return 0;
        }
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(server + "/api/staff/device").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Authorization", "Bearer " + token);

            byte[] payload = status.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            OutputStream out = connection.getOutputStream();
            try {
                out.write(payload);
                out.flush();
            } finally {
                out.close();
            }
            int code = connection.getResponseCode();
            drain(code >= 400 ? connection.getErrorStream() : connection.getInputStream());
            return code;
        } catch (Exception e) {
            Log.w(TAG, "device status failed: " + e.getMessage());
            return 0;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }
}
