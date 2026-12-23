const express = require('express');
const router = express.Router();
const { haversineKm, pointInPolygon, isInsideDeliveryZone } = require('../utils/geocheck');

// In-memory fallback store used when no DB layer is injected. Keeps the route
// testable and lets the zone validation logic be exercised directly.
const orders = [];

function getFarmer(db, farmerId) {
  if (db && typeof db.getFarmer === 'function') return db.getFarmer(farmerId);
  if (db && db.farmers) return db.farmers.find((f) => String(f.id) === String(farmerId));
  return null;
}

function getBuyerAddress(db, buyerId, body) {
  if (body && body.delivery_address) return body.delivery_address;
  if (db && typeof db.getBuyerAddress === 'function') return db.getBuyerAddress(buyerId);
  if (db && db.buyers) {
    const b = db.buyers.find((x) => String(x.id) === String(buyerId));
    return b && b.address;
  }
  return null;
}

function parseLatLng(value) {
  if (!value) return null;
  if (typeof value === 'object') {
    const lat = Number(value.lat ?? value.latitude);
    const lng = Number(value.lng ?? value.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    return null;
  }
  if (typeof value === 'string') {
    const parts = value.split(',').map((p) => Number(p.trim()));
    if (parts.length === 2 && parts.every(Number.isFinite)) {
      return { lat: parts[0], lng: parts[1] };
    }
  }
  return null;
}

function validateDeliveryZone(farmer, buyerAddress, fulfillment) {
  if (fulfillment === 'pickup') return { ok: true, reason: 'pickup' };

  const buyerPoint = parseLatLng(buyerAddress);
  if (!buyerPoint) {
    return { ok: false, reason: 'Buyer address coordinates are required for delivery orders.' };
  }

  if (!farmer) {
    return { ok: false, reason: 'Farmer not found.' };
  }

  // Polygon delivery zone takes precedence when present.
  if (Array.isArray(farmer.delivery_zone) && farmer.delivery_zone.length >= 3) {
    const inside = pointInPolygon(buyerPoint, farmer.delivery_zone);
    return inside
      ? { ok: true, reason: 'inside_polygon' }
      : { ok: false, reason: 'Buyer address is outside the farmer delivery zone.' };
  }

  const farmerPoint = parseLatLng(farmer.location);
  const radiusKm = Number(farmer.delivery_radius_km);
  if (!farmerPoint || !Number.isFinite(radiusKm) || radiusKm <= 0) {
    return { ok: false, reason: 'Farmer has not configured a delivery zone.' };
  }

  const distanceKm = haversineKm(farmerPoint, buyerPoint);
  if (distanceKm <= radiusKm) {
    return { ok: true, reason: 'inside_radius', distanceKm };
  }
  return {
    ok: false,
    reason: `Buyer address is ${distanceKm.toFixed(1)} km away, outside the ${radiusKm} km delivery radius.`,
    distanceKm,
  };
}

// POST /api/orders - create an order, validating the delivery zone.
router.post('/', async (req, res) => {
  try {
    const db = req.app && req.app.locals ? req.app.locals.db : null;
    const body = req.body || {};
    const { farmer_id: farmerId, buyer_id: buyerId, items } = body;
    const fulfillment = body.fulfillment || body.delivery_method || 'delivery';

    if (!farmerId) {
      return res.status(400).json({ error: 'farmer_id is required.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required.' });
    }

    const farmer = await getFarmer(db, farmerId);
    const buyerAddress = await getBuyerAddress(db, buyerId, body);
    const zone = validateDeliveryZone(farmer, buyerAddress, fulfillment);

    if (!zone.ok) {
      return res.status(422).json({ error: zone.reason });
    }

    const order = {
      id: orders.length + 1,
      farmer_id: farmerId,
      buyer_id: buyerId,
      items,
      fulfillment,
      status: 'pending',
      created_at: new Date().toISOString(),
    };

    if (db && typeof db.createOrder === 'function') {
      const saved = await db.createOrder(order);
      return res.status(201).json(saved || order);
    }

    orders.push(order);
    return res.status(201).json(order);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create order.' });
  }
});

// GET /api/orders - list orders (kept minimal; no exact farmer address exposed).
router.get('/', async (req, res) => {
  try {
    const db = req.app && req.app.locals ? req.app.locals.db : null;
    if (db && typeof db.listOrders === 'function') {
      const list = await db.listOrders(req.query);
      return res.json(list);
    }
    return res.json(orders);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load orders.' });
  }
});

module.exports = router;
module.exports.validateDeliveryZone = validateDeliveryZone;
module.exports.parseLatLng = parseLatLng;
