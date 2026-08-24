package com.hrivika.hcagps;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.location.Location;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Points are written to disk the moment they are received and only deleted once
 * the server has confirmed them. A van can spend an hour out of coverage, the
 * phone can be rebooted, the app can be force-stopped — the day's trail is still
 * there when the connection comes back.
 */
final class PointQueue extends SQLiteOpenHelper {

    private static final String DB = "hca_points.db";
    private static final int VERSION = 1;
    private static final String TABLE = "points";

    /** Roughly a week of movement. Beyond this the oldest points are dropped. */
    private static final int MAX_ROWS = 20000;

    private static final SimpleDateFormat ISO;

    static {
        ISO = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        ISO.setTimeZone(TimeZone.getTimeZone("UTC"));
    }

    PointQueue(Context context) {
        super(context.getApplicationContext(), DB, null, VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE " + TABLE + " ("
                + "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                + "recorded_at TEXT NOT NULL,"
                + "lat REAL NOT NULL,"
                + "lng REAL NOT NULL,"
                + "accuracy_m REAL,"
                + "speed_kmh REAL,"
                + "heading REAL,"
                + "altitude REAL,"
                + "battery INTEGER,"
                + "mock INTEGER NOT NULL DEFAULT 0)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        db.execSQL("DROP TABLE IF EXISTS " + TABLE);
        onCreate(db);
    }

    synchronized void add(Location location, int battery) {
        ContentValues values = new ContentValues();
        values.put("recorded_at", ISO.format(new Date(location.getTime() > 0 ? location.getTime() : System.currentTimeMillis())));
        values.put("lat", location.getLatitude());
        values.put("lng", location.getLongitude());
        if (location.hasAccuracy()) {
            values.put("accuracy_m", (double) location.getAccuracy());
        }
        if (location.hasSpeed()) {
            values.put("speed_kmh", (double) location.getSpeed() * 3.6d);
        }
        if (location.hasBearing()) {
            values.put("heading", (double) location.getBearing());
        }
        if (location.hasAltitude()) {
            values.put("altitude", location.getAltitude());
        }
        if (battery >= 0) {
            values.put("battery", Integer.valueOf(battery));
        }
        values.put("mock", isMock(location) ? 1 : 0);

        SQLiteDatabase db = getWritableDatabase();
        db.insert(TABLE, null, values);
        db.execSQL("DELETE FROM " + TABLE + " WHERE id <= ("
                + "SELECT MAX(id) - " + MAX_ROWS + " FROM " + TABLE + ")");
    }

    /** A location the system knows was faked by another app. */
    private static boolean isMock(Location location) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return location.isMock();
        }
        return location.isFromMockProvider();
    }

    /** The oldest points, ready to post. Returns null when there is nothing to send. */
    synchronized Batch take(int limit) {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray points = new JSONArray();
        long highestId = -1;

        Cursor cursor = db.query(TABLE, null, null, null, null, null, "id ASC", String.valueOf(limit));
        try {
            while (cursor.moveToNext()) {
                JSONObject point = new JSONObject();
                try {
                    highestId = cursor.getLong(cursor.getColumnIndexOrThrow("id"));
                    point.put("recorded_at", cursor.getString(cursor.getColumnIndexOrThrow("recorded_at")));
                    point.put("lat", cursor.getDouble(cursor.getColumnIndexOrThrow("lat")));
                    point.put("lng", cursor.getDouble(cursor.getColumnIndexOrThrow("lng")));
                    putIfPresent(point, cursor, "accuracy_m");
                    putIfPresent(point, cursor, "speed_kmh");
                    putIfPresent(point, cursor, "heading");
                    putIfPresent(point, cursor, "altitude");
                    int batteryIndex = cursor.getColumnIndexOrThrow("battery");
                    if (!cursor.isNull(batteryIndex)) {
                        point.put("battery", cursor.getInt(batteryIndex));
                    }
                    point.put("mock", cursor.getInt(cursor.getColumnIndexOrThrow("mock")) == 1);
                    points.put(point);
                } catch (JSONException ignored) {
                    // A single malformed row must not block the rest of the queue.
                }
            }
        } finally {
            cursor.close();
        }

        if (points.length() == 0) {
            return null;
        }
        return new Batch(points, highestId);
    }

    private static void putIfPresent(JSONObject target, Cursor cursor, String column) throws JSONException {
        int index = cursor.getColumnIndexOrThrow(column);
        if (!cursor.isNull(index)) {
            target.put(column, cursor.getDouble(index));
        }
    }

    /** Called only after the server has confirmed the batch. */
    synchronized void deleteUpTo(long id) {
        getWritableDatabase().execSQL("DELETE FROM " + TABLE + " WHERE id <= ?", new Object[]{id});
    }

    synchronized int count() {
        Cursor cursor = getReadableDatabase().rawQuery("SELECT COUNT(*) FROM " + TABLE, null);
        try {
            return cursor.moveToFirst() ? cursor.getInt(0) : 0;
        } finally {
            cursor.close();
        }
    }

    static final class Batch {
        final JSONArray points;
        final long highestId;

        Batch(JSONArray points, long highestId) {
            this.points = points;
            this.highestId = highestId;
        }
    }
}
