'use strict';

const R = 6371000; // earth radius, metres
const rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance between two points, in metres. */
function distance(lat1, lng1, lat2, lng2) {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Compass bearing from point 1 to point 2, in degrees. */
function bearing(lat1, lng1, lat2, lng2) {
  const dLng = rad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) -
    Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** Move a point by `metres` along `deg` bearing. Used by the simulator. */
function offset(lat, lng, metres, deg) {
  const d = metres / R;
  const b = rad(deg);
  const lat1 = rad(lat);
  const lng1 = rad(lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lng2 = lng1 + Math.atan2(
    Math.sin(b) * Math.sin(d) * Math.cos(lat1),
    Math.cos(d) - Math.sin(lat1) * Math.sin(lat2)
  );
  return { lat: (lat2 * 180) / Math.PI, lng: (((lng2 * 180) / Math.PI + 540) % 360) - 180 };
}

const within = (lat, lng, cLat, cLng, radiusM) => distance(lat, lng, cLat, cLng) <= radiusM;

/** Speed in km/h implied by covering `metres` in `seconds`. */
function impliedSpeed(metres, seconds) {
  if (!seconds || seconds <= 0) return 0;
  return (metres / seconds) * 3.6;
}

module.exports = { distance, bearing, offset, within, impliedSpeed };
