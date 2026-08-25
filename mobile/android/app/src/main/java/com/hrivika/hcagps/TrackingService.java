package com.hrivika.hcagps;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * The part that makes tracking work with the phone in a pocket.
 *
 * This is a foreground service, so Android keeps it running when the screen is
 * off and the app is not on screen. It does not depend on the WebView at all:
 * it collects fixes, writes them straight to disk, and uploads them itself. If
 * Android destroys the user interface to reclaim memory — which it will — the
 * service and the day's trail carry on regardless.
 */
public class TrackingService extends Service implements LocationListener {

    private static final String TAG = "HcaTracking";

    static final String ACTION_START = "com.hrivika.hcagps.START";
    static final String ACTION_STOP = "com.hrivika.hcagps.STOP";
    static final String ACTION_SYNC = "com.hrivika.hcagps.SYNC";

    private static final String CHANNEL_ID = "hca_tracking";
    private static final int NOTIFICATION_ID = 4711;

    /**
     * How often a fix is kept while the vehicle is moving, and while it is not.
     * Ten seconds is what makes the dashboard feel live rather than lagging;
     * dropping to once a minute when parked is what keeps the battery sane.
     */
    private static final long MOVING_INTERVAL_MS = 10000L;
    private static final long STILL_INTERVAL_MS = 60000L;
    private static final float MOVING_DISPLACEMENT_M = 15f;
    private static final double MOVING_SPEED_KMH = 6d;

    /** A safety net only: each fix already triggers its own upload. */
    private static final long UPLOAD_TICK_MS = 20000L;

    private static volatile boolean running = false;

    private LocationManager locationManager;
    private PointQueue queue;
    private Uploader uploader;
    private Prefs prefs;
    private PowerManager.WakeLock wakeLock;

    private HandlerThread worker;
    private Handler workerHandler;

    private Location lastKept;
    private long lastKeptAt = 0L;
    private boolean movingMode = false;

    static boolean isRunning() {
        return running;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = new Prefs(this);
        queue = new PointQueue(this);
        uploader = new Uploader(this, queue, new Uploader.Listener() {
            @Override
            public void onAuthenticationLost() {
                stopTracking();
            }
        });
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);

        worker = new HandlerThread("hca-uploader");
        worker.start();
        workerHandler = new Handler(worker.getLooper());

        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();

        if (ACTION_STOP.equals(action)) {
            stopTracking();
            return START_NOT_STICKY;
        }

        // Android 12+ refuses to let a background app start a foreground service,
        // so the notification must go up immediately, before anything else.
        startInForeground(statusText());

        if (ACTION_SYNC.equals(action)) {
            scheduleUpload();
            return START_STICKY;
        }

        if (!prefs.tracking()) {
            prefs.setTracking(true);
        }
        running = true;
        acquireWakeLock();
        requestUpdates(false);
        Watchdog.schedule(this);
        scheduleUploadLoop();
        return START_STICKY;
    }

    /* ------------------------------------------------------------------ *
     * Location
     * ------------------------------------------------------------------ */
    private void requestUpdates(boolean moving) {
        if (!hasLocationPermission()) {
            prefs.setLastError("Location permission is off");
            updateNotification();
            return;
        }
        movingMode = moving;
        long interval = moving ? MOVING_INTERVAL_MS : STILL_INTERVAL_MS;
        float displacement = moving ? MOVING_DISPLACEMENT_M : 0f;

        try {
            locationManager.removeUpdates(this);
        } catch (Exception ignored) {
            // No updates were registered yet.
        }

        boolean any = false;
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER,
                        interval, displacement, this, worker.getLooper());
                any = true;
            }
            // The network provider keeps something arriving indoors and in
            // multi-storey markets where GPS gives up.
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.NETWORK_PROVIDER,
                        interval, displacement, this, worker.getLooper());
                any = true;
            }
        } catch (SecurityException e) {
            prefs.setLastError("Location permission is off");
        } catch (Exception e) {
            Log.w(TAG, "requestLocationUpdates: " + e.getMessage());
        }

        if (!any) {
            prefs.setLastError("Location is switched off on this phone");
        }
        updateNotification();
    }

    @Override
    public void onLocationChanged(Location location) {
        if (location == null) {
            return;
        }
        long now = System.currentTimeMillis();
        double speedKmh = location.hasSpeed() ? location.getSpeed() * 3.6d : 0d;
        boolean movingNow = speedKmh >= MOVING_SPEED_KMH
                || (lastKept != null && lastKept.distanceTo(location) > 60f);

        long minGap = movingNow ? MOVING_INTERVAL_MS : STILL_INTERVAL_MS;
        boolean movedFar = lastKept == null || lastKept.distanceTo(location) > 20f;
        if (lastKeptAt != 0L && now - lastKeptAt < minGap && !movedFar) {
            return;
        }

        lastKept = location;
        lastKeptAt = now;
        prefs.setLastFixAt(now);
        queue.add(location, batteryLevel());

        // Switch cadence when the vehicle starts or stops moving.
        if (movingNow != movingMode) {
            requestUpdates(movingNow);
        } else {
            updateNotification();
        }
        scheduleUpload();
    }

    @Override
    public void onProviderEnabled(String provider) {
        requestUpdates(movingMode);
    }

    @Override
    public void onProviderDisabled(String provider) {
        updateNotification();
    }

    /** Required for Android 11 and below, where this method is still abstract. */
    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {
        // Nothing to do; provider availability is handled above.
    }

    /* ------------------------------------------------------------------ *
     * Uploading
     * ------------------------------------------------------------------ */
    private void scheduleUpload() {
        workerHandler.post(new Runnable() {
            @Override
            public void run() {
                uploader.flush();
                updateNotification();
            }
        });
    }

    /** A steady tick so a queue built up offline drains as soon as signal returns. */
    private void scheduleUploadLoop() {
        workerHandler.removeCallbacksAndMessages(null);
        workerHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (!running) {
                    return;
                }
                uploader.flush();
                updateNotification();
                workerHandler.postDelayed(this, UPLOAD_TICK_MS);
            }
        }, UPLOAD_TICK_MS);
    }

    /* ------------------------------------------------------------------ *
     * Foreground notification
     * ------------------------------------------------------------------ */
    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
                "Shift tracking", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shown while your location is being shared during a shift");
        channel.setShowBadge(false);
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags = flags | PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pending = PendingIntent.getActivity(this, 0, open, flags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("Shift in progress")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentIntent(pending)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .build();
    }

    private void startInForeground(String text) {
        Notification notification = buildNotification(text);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void updateNotification() {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.notify(NOTIFICATION_ID, buildNotification(statusText()));
        }
    }

    private String statusText() {
        String error = prefs.lastError();
        if (error != null && !error.isEmpty()) {
            return error;
        }
        int waiting = queue == null ? 0 : queue.count();
        if (waiting > 0) {
            return "Sharing location · " + waiting + " point" + (waiting == 1 ? "" : "s") + " waiting to send";
        }
        return "Sharing location with your manager";
    }

    /* ------------------------------------------------------------------ *
     * Lifecycle
     * ------------------------------------------------------------------ */
    private void stopTracking() {
        running = false;
        prefs.setTracking(false);
        try {
            locationManager.removeUpdates(this);
        } catch (Exception ignored) {
            // Nothing was registered.
        }
        Watchdog.cancel(this);
        releaseWakeLock();
        // One last attempt to send whatever is left before shutting down.
        workerHandler.post(new Runnable() {
            @Override
            public void run() {
                uploader.flush();
            }
        });
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(Service.STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    private void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            return;
        }
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (power == null) {
            return;
        }
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hca:tracking");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        wakeLock = null;
    }

    @Override
    public void onDestroy() {
        running = false;
        releaseWakeLock();
        try {
            locationManager.removeUpdates(this);
        } catch (Exception ignored) {
            // Already removed.
        }
        if (worker != null) {
            worker.quitSafely();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /**
     * Some manufacturers kill the app when its task is swiped away. If the shift
     * is still running, ask to be restarted.
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (prefs.tracking()) {
            Watchdog.scheduleSoon(this);
        }
        super.onTaskRemoved(rootIntent);
    }

    /* ------------------------------------------------------------------ */
    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private int batteryLevel() {
        try {
            BatteryManager battery = (BatteryManager) getSystemService(Context.BATTERY_SERVICE);
            if (battery == null) {
                return -1;
            }
            return battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
        } catch (Exception e) {
            return -1;
        }
    }

    /** Starts the service, from wherever. */
    static void start(Context context) {
        Intent intent = new Intent(context, TrackingService.class);
        intent.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    static void stop(Context context) {
        Intent intent = new Intent(context, TrackingService.class);
        intent.setAction(ACTION_STOP);
        try {
            context.startService(intent);
        } catch (Exception ignored) {
            // The service was not running.
        }
    }
}
