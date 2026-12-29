const BROWSERS = [
  ['Edge', /Edg(e|A|iOS)?\//],
  ['Opera', /OPR\//],
  ['Samsung Internet', /SamsungBrowser\//],
  ['Firefox', /(Firefox|FxiOS)\//],
  ['Chrome', /(Chrome|CriOS)\//],
  ['Safari', /Safari\//],
];
const SYSTEMS = [
  ['Android', /Android/],
  ['iOS', /iPhone|iPad|iPod/],
  ['Windows', /Windows/],
  ['macOS', /Mac OS X|Macintosh/],
  ['ChromeOS', /CrOS/],
  ['Linux', /Linux/],
];

const match = (list, ua) => list.find(([, re]) => re.test(ua))?.[0] ?? null;

/** Best-effort { browser, os } from a user agent string; null where unknown. */
export function parseUserAgent(ua) {
  const text = String(ua || '');
  return { browser: match(BROWSERS, text), os: match(SYSTEMS, text) };
}
