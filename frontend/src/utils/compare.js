// Helpers for the product comparison page (#1911).

// Units that can be converted to a common base (grams).
const UNIT_GRAMS = {
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
  g: 1,
  gram: 1,
  grams: 1,
  '500 g': 500,
  '500g': 500,
  '250 g': 250,
  '250g': 250,
  bunch: 1,
};

export function normalizeUnit(unit) {
  return String(unit ?? '').trim().toLowerCase();
}

// Returns the size of one unit in grams, or null when the unit is not convertible.
export function unitToGrams(unit) {
  const key = normalizeUnit(unit);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(UNIT_GRAMS, key) ? UNIT_GRAMS[key] : null;
}

// Price per gram for a product, or null when the unit cannot be compared.
export function pricePerGram(product) {
  if (!product || product.price == null) return null;
  const grams = unitToGrams(product.unit);
  const price = Number(product.price);
  if (grams == null || !Number.isFinite(price)) return null;
  return price / grams;
}

// True when every available product shares a convertible unit family.
export function unitsComparable(products) {
  const available = (products ?? []).filter((p) => !p.unavailable);
  if (available.length === 0) return false;
  return available.every((p) => unitToGrams(p.unit) != null);
}

// Index of the best product for a row, or -1 when there is no clear winner.
// direction: 'min' (lowest wins) or 'max' (highest wins).
export function bestIndex(values, direction = 'min') {
  let best = -1;
  let bestValue = null;
  values.forEach((raw, i) => {
    if (raw == null) return;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    if (bestValue === null || (direction === 'min' ? value < bestValue : value > bestValue)) {
      bestValue = value;
      best = i;
    }
  });
  return best;
}

// True when every product has the same rendered value for a row.
export function isIdenticalRow(values) {
  if (!values || values.length < 2) return false;
  const first = JSON.stringify(values[0] ?? null);
  return values.every((v) => JSON.stringify(v ?? null) === first);
}

// Parse the ?ids=1,5,9 query value into a de-duplicated list of ids (max 4).
export function parseCompareIds(search) {
  const params = new URLSearchParams(search ?? '');
  const raw = params.get('ids');
  if (!raw) return [];
  const seen = new Set();
  const ids = [];
  raw.split(',').forEach((part) => {
    const id = part.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  });
  return ids.slice(0, 4);
}

export function buildCompareSearch(ids) {
  const list = (ids ?? []).map((id) => String(id)).filter(Boolean).slice(0, 4);
  return list.length ? `?ids=${list.join(',')}` : '';
}
