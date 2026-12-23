import { Networks } from '@stellar/stellar-sdk';

const FREIGHTER_STORAGE_KEY = 'freighter_connected';
const FREIGHTER_ADDRESS_KEY = 'freighter_address';

let freighterApiPromise = null;

/**
 * Lazily load the Freighter SDK so it is code-split and only fetched when the
 * buyer actually chooses to pay with Freighter.
 */
export function loadFreighterApi() {
  if (!freighterApiPromise) {
    freighterApiPromise = import('@stellar/freighter-api');
  }
  return freighterApiPromise;
}

export function isFreighterConnected() {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(FREIGHTER_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function getStoredFreighterAddress() {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(FREIGHTER_ADDRESS_KEY);
  } catch {
    return null;
  }
}

export function saveFreighterConnection(address) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FREIGHTER_STORAGE_KEY, 'true');
    if (address) {
      window.localStorage.setItem(FREIGHTER_ADDRESS_KEY, address);
    }
  } catch {
    // ignore storage failures
  }
}

export function clearFreighterConnection() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(FREIGHTER_STORAGE_KEY);
    window.localStorage.removeItem(FREIGHTER_ADDRESS_KEY);
  } catch {
    // ignore storage failures
  }
}

/**
 * Map the app's network (from NetworkContext) to the Stellar network passphrase
 * Freighter expects when signing.
 */
export function getNetworkPassphrase(network) {
  const normalized = String(network || '').toLowerCase();
  if (normalized === 'mainnet' || normalized === 'public') {
    return Networks.PUBLIC;
  }
  return Networks.TESTNET;
}

/**
 * Detect whether Freighter is currently pointed at a different network than the
 * app. Returns { mismatch, freighterNetwork, expectedNetwork }.
 */
export async function detectNetworkMismatch(appNetwork) {
  const expectedNetwork = String(appNetwork || 'testnet').toLowerCase();
  const expectedPassphrase = getNetworkPassphrase(expectedNetwork);
  try {
    const freighter = await loadFreighterApi();
    const networkDetails = await freighter.getNetworkDetails();
    const freighterPassphrase = networkDetails?.networkPassphrase;
    const freighterNetwork =
      freighterPassphrase === Networks.PUBLIC ? 'mainnet' : 'testnet';
    return {
      mismatch: freighterPassphrase !== expectedPassphrase,
      freighterNetwork,
      expectedNetwork,
    };
  } catch {
    // If we cannot determine the network, do not block; signing will surface errors.
    return { mismatch: false, freighterNetwork: null, expectedNetwork };
  }
}

/**
 * Ask Freighter to sign a prepared transaction XDR with the correct network
 * passphrase. Returns { signedXdr } or { rejected: true } when the user
 * declines the signature request.
 */
export async function signTransactionWithFreighter(xdr, appNetwork, address) {
  const freighter = await loadFreighterApi();
  const networkPassphrase = getNetworkPassphrase(appNetwork);
  try {
    const result = await freighter.signTransaction(xdr, {
      networkPassphrase,
      address,
    });
    const signedXdr = typeof result === 'string' ? result : result?.signedTxXdr;
    if (!signedXdr) {
      return { rejected: true };
    }
    return { signedXdr };
  } catch (err) {
    const message = String(err?.message || err || '').toLowerCase();
    if (message.includes('reject') || message.includes('cancel') || message.includes('denied')) {
      return { rejected: true };
    }
    throw err;
  }
}
