const express = require('express');
const router = express.Router();
const db = require('../db');

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

function boundingBox(lat, lng, radiusKm) {
  const latDelta = radiusKm / 111.32;
  const lngDelta = radiusKm / (111.32 * Math.cos(toRad(lat)) || 1);
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLng: lng - lngDelta,
    maxLng: lng + lngDelta,
  };
}

function parseNear(near) {
  if (!near || typeof near !== 'string') return null;
  const parts = near.split(',').map((p) => parseFloat(p.trim()));
  if (parts.length !== 2 || parts.some((n) => Number.isNaN(n))) return null;
  const [lat, lng] = parts;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

// GET /api/products?near=lat,lng&radius_km=25
router.get('/', async (req, res) => {
  try {
    const near = parseNear(req.query.near);
    const radiusKm = req.query.radius_km ? parseFloat(req.query.radius_km) : 25;

    if (!near) {
      const products = await db.all('SELECT * FROM products');
      return res.json(products);
    }

    if (Number.isNaN(radiusKm) || radiusKm <= 0) {
      return res.status(400).json({ error: 'Invalid radius_km' });
    }

    const box = boundingBox(near.lat, near.lng, radiusKm);

    // Bounding-box prefilter works on both PostGIS and SQLite.
    const rows = await db.all(
      `SELECT p.*, f.lat AS farmer_lat, f.lng AS farmer_lng
       FROM products p
       JOIN farmers f ON f.id = p.farmer_id
       WHERE f.lat BETWEEN ? AND ?
         AND f.lng BETWEEN ? AND ?`,
      [box.minLat, box.maxLat, box.minLng, box.maxLng]
    );

    const withDistance = rows
      .map((row) => ({
        ...row,
        distance_km: haversineKm(near.lat, near.lng, row.farmer_lat, row.farmer_lng),
      }))
      .filter((row) => row.distance_km <= radiusKm)
      .sort((a, b) => a.distance_km - b.distance_km);

    return res.json(withDistance);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch products' });
  }
});

module.exports = router;
module.exports.haversineKm = haversineKm;
module.exports.boundingBox = boundingBox;
