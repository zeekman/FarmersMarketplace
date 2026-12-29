/** Splits on spaces, newlines and commas, and lowercases, so pasted phrases just work. */
export function splitMnemonic(input) {
  return String(input || '').normalize('NFKD').toLowerCase().split(/[\s,]+/).filter(Boolean);
}

export const normalizeMnemonic = (input) => splitMnemonic(input).join(' ');

/** Lazy-loaded so the 2,048-word list stays out of the main bundle. */
export const loadWordlist = () => import('./bip39English.json').then((m) => new Set(m.default));

/** Words that are not in the BIP-39 list. A last word still being typed passes while it is a valid prefix. */
export function findInvalidWords(input, wordlist) {
  const words = splitMnemonic(input);
  const typing = /[^\s,]$/.test(input);
  return words.filter((word, i) => {
    if (wordlist.has(word)) return false;
    const partial = typing && i === words.length - 1;
    return !(partial && [...wordlist].some((w) => w.startsWith(word)));
  });
}

/** `count` distinct random 1-based word positions, ascending. */
export function pickPositions(total, count = 3) {
  const picked = new Set();
  while (picked.size < Math.min(count, total)) {
    picked.add((crypto.getRandomValues(new Uint32Array(1))[0] % total) + 1);
  }
  return [...picked].sort((a, b) => a - b);
}
