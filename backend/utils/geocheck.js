/**
 * Geolocation helpers for farmer discovery and delivery-zone validation.
 *
 * - Distance math uses the haversine formula (works on SQLite and Postgres).
 * - Farmer coordinates are stored with reduced precision (~1 km) for privacy.
 * - Delivery zones can be a radius (km) or a polygon of [lng, lat] points.
 */

const EARTH_RADIUS_KM = 6371;

// ~1 km of latitude/longitude at the equator. Used to round stored coords.
const PRECISION_DEGREES = 0.01;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle distance in kilometers between two lat/lng points.
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Reduce coordinate precision to roughly 1 km for privacy before storing.
 */
function reducePrecision(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return null;
  }
  return Math.round(Number(value) / PRECISION_DEGREES) * PRECISION_DEGREES;
}

/**
 * Normalize a farmer location object into a privacy-reduced { lat, lng }.
 * Returns null when the input is missing or invalid.
 */
function normalizeLocation(location) {
  if (!location) return null;
  const lat = Number(location.lat);
  const lng = Number(location.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat: reducePrecision(lat), lng: reducePrecision(lng) };
}

/**
 * Parse a "lat,lng" query string into { lat, lng } or null.
 */
function parseNear(near) {
  if (!near || typeof near !== 'string') return null;
  const parts = near.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 2 || parts.some((n) => Number.isNaN(n))) return null;
  const [lat, lng] = parts;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/**
 * Compute a lat/lng bounding box around a center point for a given radius.
 * Used as a cheap prefilter on SQLite before exact haversine sorting.
 */
function boundingBox(lat, lng, radiusKm) {
  const latDelta = radiusKm / 111.32;
  const cosLat = Math.cos(toRad(lat));
  const lngDelta = cosLat === 0 ? 180 : radiusKm / (111.32 * Math.abs(cosLat));
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLng: lng - lngDelta,
    maxLng: lng + lngDelta,
  };
}

/**
 * Ray-casting point-in-polygon test. Polygon is an array of [lng, lat] pairs.
 */
function pointInPolygon(lat, lng, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i][0]);
    const yi = Number(polygon[i][1]);
    const xj = Number(polygon[j][0]);
    const yj = Number(polygon[j][1]);
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Determine whether a buyer point falls inside a farmer's delivery zone.
 * Supports a radius (delivery_radius_km) and/or a polygon delivery zone.
 */
function isWithinDeliveryZone(buyer, farmer) {
  if (!buyer || !farmer) return false;
  const buyerLat = Number(buyer.lat);
  const buyerLng = Number(buyer.lng);
  if (Number.isNaN(buyerLat) || Number.isNaN(buyerLng)) return false;

  const zone = farmer.delivery_zone || farmer.deliveryZone;
  if (Array.isArray(zone) && zone.length >= 3) {
    return pointInPolygon(buyerLat, buyerLng, zone);
  }

  const radius = Number(farmer.delivery_radius_km ?? farmer.deliveryRadiusKm);
  const loc = farmer.location || farmer;
  const farmerLat = Number(loc.lat);
  const farmerLng = Number(loc.lng);
  if (Number.isNaN(farmerLat) || Number.isNaN(farmerLng)) return false;
  if (Number.isNaN(radius) || radius <= 0) return false;

  return haversineKm(farmerLat, farmerLng, buyerLat, buyerLng) <= radius;
}

/**
 * Validate an order's delivery eligibility. Pickup always passes; delivery
 * requires the buyer address to fall inside the farmer's delivery zone.
 */
function validateOrderDelivery({ fulfillment, buyerAddress, farmer }) {
  if (fulfillment === 'pickup') {
    return { valid: true };
  }
  if (!buyerAddress || buyerAddress.lat == null || buyerAddress.lng == null) {
    return { valid: false, reason: 'Buyer address coordinates are required for delivery' };
  }
  if (!isWithinDeliveryZone(buyerAddress, farmer)) {
    return { valid: false, reason: 'Buyer address is outside the farmer delivery zone' };
  }
  return { valid: true };
}

/**
 * Strip exact farmer address fields for non-buyers, exposing only the
 * privacy-reduced location and delivery zone metadata.
 */
function sanitizeFarmerForNonBuyer(farmer) {
  if (!farmer) return farmer;
  const {
    address,
    exact_address: exactAddress,
    street,
    postal_code: postalCode,
    ...rest
  } = farmer;
  return rest;
}

module.exports = {
  EARTH_RADIUS_KM,
  PRECISION_DEGREES,
  haversineKm,
  reducePrecision,
  normalizeLocation,
  parseNear,
  boundingBox,
  pointInPolygon,
  isWithinDeliveryZone,
  validateOrderDelivery,
  sanitizeFarmerForNonBuyer,
};
