/**
 * Known exchange deposit addresses that require a memo.
 *
 * Stellar addresses (G...) and muxed addresses (M...) listed here are
 * treated as exchange deposit addresses by the send/withdraw forms, which
 * warn the user when the memo is left empty.
 *
 * Keep this list small and curated; entries are matched case-sensitively
 * against the normalized (trimmed) address entered by the user.
 */

const KNOWN_EXCHANGE_ADDRESSES = [
  {
    address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    name: 'Example Exchange',
    memoRequired: true,
  },
];

/**
 * Look up a known exchange entry for a Stellar address.
 *
 * @param {string} address - G... or M... address entered by the user.
 * @returns {{ address: string, name: string, memoRequired: boolean } | null}
 */
function findKnownExchange(address) {
  if (typeof address !== 'string') return null;
  const normalized = address.trim();
  if (!normalized) return null;
  return (
    KNOWN_EXCHANGE_ADDRESSES.find((entry) => entry.address === normalized) ||
    null
  );
}

/**
 * Whether the given address is a known exchange deposit address that
 * requires a memo.
 *
 * @param {string} address
 * @returns {boolean}
 */
function isKnownExchangeAddress(address) {
  const entry = findKnownExchange(address);
  return Boolean(entry && entry.memoRequired);
}

module.exports = {
  KNOWN_EXCHANGE_ADDRESSES,
  findKnownExchange,
  isKnownExchangeAddress,
};
