const DAY_MS = 86400000;
const toMs = (day) => Date.parse(`${day}T00:00:00Z`);
export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Inclusive { from, to } range for a preset: a number of days or 'ytd'. */
export function presetRange(preset, now = Date.now()) {
  const to = isoDay(now);
  if (preset === 'ytd') return { from: `${to.slice(0, 4)}-01-01`, to };
  return { from: isoDay(now - (preset - 1) * DAY_MS), to };
}

/** The equally long range that ends the day before `from`. */
export function previousRange({ from, to }) {
  const length = toMs(to) - toMs(from) + DAY_MS;
  return { from: isoDay(toMs(from) - length), to: isoDay(toMs(from) - DAY_MS) };
}

/** Relative change as a fraction, or null when there is nothing to compare against. */
export function deltaFraction(current, previous) {
  if (current == null || previous == null || Number(previous) === 0) return null;
  return (Number(current) - Number(previous)) / Number(previous);
}
