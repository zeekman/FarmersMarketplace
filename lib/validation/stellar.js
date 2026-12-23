/**
 * Lightweight Stellar validation helpers shared by the send/withdraw forms.
 *
 * Implements StrKey checksum verification (CRC16-XModem) for G... (ed25519
 * public key) and M... (muxed account) addresses without pulling the full
 * stellar-sdk into the client bundle.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_MAP = {};
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_MAP[BASE32_ALPHABET[i]] = i;
}

// StrKey version bytes.
const VERSION_ACCOUNT_ID = 6 << 3; // 'G'
const VERSION_MUXED_ACCOUNT = 12 << 3; // 'M'

const ED25519_PUBLIC_KEY_LENGTH = 32;
const MUXED_ACCOUNT_LENGTH = 32 + 8; // ed25519 key + uint64 id

/** CRC16-XModem, as used by StrKey checksums. */
function crc16Xmodem(bytes) {
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

function base32Decode(input) {
  const cleaned = input.toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const idx = BASE32_MAP[ch];
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return out;
}

function decodeStrKey(address) {
  if (typeof address !== 'string' || address.length === 0) return null;
  const decoded = base32Decode(address);
  if (!decoded || decoded.length < 3) return null;
  const payload = decoded.slice(0, decoded.length - 2);
  const checksum = decoded.slice(decoded.length - 2);
  const expected = crc16Xmodem(payload);
  const actual = (checksum[0] << 8) | checksum[1];
  if (expected !== actual) return null;
  return payload;
}

/** Returns true for a valid G... ed25519 public key. */
export function isValidStellarAddress(address) {
  const payload = decodeStrKey(address);
  if (!payload) return false;
  if (payload[0] !== VERSION_ACCOUNT_ID) return false;
  return payload.length - 1 === ED25519_PUBLIC_KEY_LENGTH;
}

/** Returns true for a valid M... muxed account address. */
export function isValidMuxedAddress(address) {
  const payload = decodeStrKey(address);
  if (!payload) return false;
  if (payload[0] !== VERSION_MUXED_ACCOUNT) return false;
  return payload.length - 1 === MUXED_ACCOUNT_LENGTH;
}

/** Returns true for either a G... or M... Stellar address. */
export function isValidStellarAddressOrMuxed(address) {
  return isValidStellarAddress(address) || isValidMuxedAddress(address);
}

/** Returns true for a federation address of the form name*domain. */
export function isValidFederationAddress(address) {
  if (typeof address !== 'string') return false;
  const parts = address.split('*');
  if (parts.length !== 2) return false;
  const [name, domain] = parts;
  if (!name || !domain) return false;
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return false;
  if (!/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(domain)) return false;
  return true;
}

/** Returns true if the string looks like a federation address (contains '*'). */
export function looksLikeFederationAddress(address) {
  return typeof address === 'string' && address.includes('*');
}

/**
 * Validates a Stellar amount string.
 * Returns { valid: boolean, error?: string }.
 */
export function validateAmount(amount, { availableBalance, minimumReserve = 0 } = {}) {
  if (amount === '' || amount === null || amount === undefined) {
    return { valid: false, error: 'Amount is required' };
  }
  const str = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    return { valid: false, error: 'Amount must be a positive number' };
  }
  const value = Number(str);
  if (!Number.isFinite(value) || value <= 0) {
    return { valid: false, error: 'Amount must be greater than 0' };
  }
  const decimals = str.includes('.') ? str.split('.')[1].length : 0;
  if (decimals > 7) {
    return { valid: false, error: 'Amount can have at most 7 decimal places' };
  }
  if (availableBalance !== undefined && availableBalance !== null) {
    const spendable = Number(availableBalance) - Number(minimumReserve || 0);
    if (value > spendable) {
      return {
        valid: false,
        error: `Amount exceeds available balance (max ${Math.max(spendable, 0).toFixed(7).replace(/\.?0+$/, '')})`,
      };
    }
  }
  return { valid: true };
}

/** Computes the maximum spendable amount given a balance and minimum reserve. */
export function computeMaxSpendable(availableBalance, minimumReserve = 0) {
  const spendable = Number(availableBalance || 0) - Number(minimumReserve || 0);
  if (!Number.isFinite(spendable) || spendable <= 0) return '0';
  // Truncate to 7 decimal places to avoid rounding up past the balance.
  return spendable.toFixed(7).replace(/\.?0+$/, '');
}

/** Validates a memo value against its type. */
export function validateMemo(memoType, memoValue) {
  const value = memoValue === null || memoValue === undefined ? '' : String(memoValue);
  if (memoType === 'none' || !memoType) {
    return { valid: true };
  }
  if (memoType === 'text') {
    if (value.length === 0) return { valid: true };
    if (value.length > 28) {
      return { valid: false, error: 'Text memo must be 28 characters or fewer' };
    }
    return { valid: true };
  }
  if (memoType === 'id') {
    if (value.length === 0) return { valid: true };
    if (!/^\d+$/.test(value)) {
      return { valid: false, error: 'ID memo must be an unsigned integer' };
    }
    try {
      const big = BigInt(value);
      if (big < 0n || big > 18446744073709551615n) {
        return { valid: false, error: 'ID memo must fit in a 64-bit unsigned integer' };
      }
    } catch (e) {
      return { valid: false, error: 'ID memo must be an unsigned integer' };
    }
    return { valid: true };
  }
  if (memoType === 'hash') {
    if (value.length === 0) return { valid: true };
    if (!/^[0-9a-fA-F]{64}$/.test(value)) {
      return { valid: false, error: 'Hash memo must be 64 hex characters' };
    }
    return { valid: true };
  }
  return { valid: false, error: 'Unknown memo type' };
}

/**
 * Small config list of known exchange deposit addresses that require a memo.
 * Keys are normalized (uppercase) Stellar addresses.
 */
export const KNOWN_EXCHANGE_ADDRESSES = {
  // Example entries; extend as needed.
  'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7': 'Binance',
};

/** Returns the exchange name if the address is a known exchange deposit address. */
export function getKnownExchange(address) {
  if (typeof address !== 'string') return null;
  return KNOWN_EXCHANGE_ADDRESSES[address.toUpperCase()] || null;
}

/** Returns true if a known exchange address is missing a required memo. */
export function requiresMemoWarning(address, memoType, memoValue) {
  const exchange = getKnownExchange(address);
  if (!exchange) return false;
  const hasMemo = memoType && memoType !== 'none' && memoValue && String(memoValue).length > 0;
  return !hasMemo;
}
