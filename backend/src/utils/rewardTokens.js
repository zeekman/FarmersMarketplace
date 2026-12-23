/**
 * Reward token (contract/reward-token) read + redemption helpers (#1504).
 *
 * Token amounts are handled in the contract's raw integer units. Orders mint
 * `floor(totalPrice)` raw units (see routes/orders.js), and each raw unit is
 * worth `REWARD_TOKEN_XLM_VALUE` XLM when redeemed at checkout (default 0.01).
 */
const { simulateContractCall, invokeContract } = require('./stellar-contracts');

// Stellar closes a ledger roughly every 5 seconds.
const LEDGER_SECONDS = 5;

/**
 * Mapping of `reward-token` `TokenError` discriminants to user-facing details.
 * Mirrors `SOROBAN_ESCROW_ERRORS` in services/escrowErrors.js.
 */
const REWARD_TOKEN_ERRORS = {
  1: {
    code: 'NOT_INITIALIZED',
    httpStatus: 503,
    userMessage: 'The reward token contract has not been initialized yet. Please try again later.',
  },
  2: {
    code: 'ALREADY_INITIALIZED',
    httpStatus: 409,
    userMessage: 'The reward token contract is already initialized.',
  },
  3: {
    code: 'INVALID_AMOUNT',
    httpStatus: 400,
    userMessage: 'The reward token amount must be a positive value.',
  },
  4: {
    code: 'INSUFFICIENT_BALANCE',
    httpStatus: 400,
    userMessage: 'You do not have enough reward tokens for this action.',
  },
  5: {
    code: 'INSUFFICIENT_ALLOWANCE',
    httpStatus: 400,
    userMessage: 'The reward token allowance is too low for this transfer.',
  },
  6: {
    code: 'ALLOWANCE_EXPIRED',
    httpStatus: 400,
    userMessage: 'The reward token allowance has expired. Please approve again.',
  },
  7: {
    code: 'OVERFLOW',
    httpStatus: 500,
    userMessage: 'A reward token amount calculation overflowed. Please contact support.',
  },
  8: {
    code: 'INVALID_VESTING',
    httpStatus: 400,
    userMessage: 'The reward token vesting configuration is invalid.',
  },
  9: {
    code: 'UNAUTHORIZED',
    httpStatus: 403,
    userMessage: 'You are not authorized to perform this reward token action.',
  },
  10: {
    code: 'ORDER_ALREADY_REDEEMED',
    httpStatus: 409,
    userMessage: 'Reward tokens have already been redeemed for this order.',
  },
};

const CONTRACT_ERROR_PATTERN = /Error\(Contract,\s*#(\d+)\)/;

/**
 * Extracts a `TokenError` discriminant from a Soroban host error string and
 * returns the mapped entry, or `null` when the error is not a contract error
 * or the discriminant is unknown.
 */
function parseRewardTokenError(error) {
  if (error == null) return null;
  const message =
    typeof error === 'string'
      ? error
      : error.message || error.error || error.toString?.() || '';
  const match = CONTRACT_ERROR_PATTERN.exec(message);
  if (!match) return null;
  const discriminant = Number(match[1]);
  return REWARD_TOKEN_ERRORS[discriminant] || null;
}

function contractId() {
  return process.env.REWARD_TOKEN_CONTRACT_ID || null;
}

function xlmValuePerToken() {
  const v = parseFloat(process.env.REWARD_TOKEN_XLM_VALUE);
  return Number.isFinite(v) && v > 0 ? v : 0.01;
}

function toNumber(value) {
  if (value == null) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function read(method, args = []) {
  const sim = await simulateContractCall(contractId(), method, args);
  if (!sim.success) throw new Error(sim.error || `${method} simulation failed`);
  return sim.result;
}

/**
 * Largest number of raw tokens a buyer may redeem against an order total.
 * Capped by the vested balance and by `max_redemption_bps` of the order total.
 */
function maxRedeemableTokens({ vested, maxRedemptionBps, orderTotal, xlmPerToken = xlmValuePerToken() }) {
  if (!(vested > 0) || !(maxRedemptionBps > 0) || !(orderTotal > 0) || !(xlmPerToken > 0)) return 0;
  const capXlm = (orderTotal * maxRedemptionBps) / 10000;
  return Math.max(0, Math.min(Math.floor(vested), Math.floor(capXlm / xlmPerToken)));
}

/**
 * Reads balance, vested balance and token metadata for `publicKey`.
 * Returns `{ configured: false }` when no reward contract is configured.
 */
async function getRewardSummary(publicKey) {
  if (!contractId()) return { configured: false };
  const addr = [{ type: 'address', value: publicKey }];
  const [balance, vested, symbol, decimals, vestingPeriod, maxRedemptionBps] = await Promise.all([
    read('balance', addr),
    read('vested_balance', addr),
    read('symbol'),
    read('decimals'),
    read('vesting_period'),
    read('max_redemption_bps'),
  ]);
  const total = toNumber(balance);
  const vestedN = Math.min(total, toNumber(vested));
  return {
    configured: true,
    contractId: contractId(),
    symbol: String(symbol ?? ''),
    decimals: toNumber(decimals),
    balance: total,
    vested: vestedN,
    unvested: Math.max(0, total - vestedN),
    vestingPeriodLedgers: toNumber(vestingPeriod),
    vestingPeriodSeconds: toNumber(vestingPeriod) * LEDGER_SECONDS,
    maxRedemptionBps: toNumber(maxRedemptionBps),
    xlmPerToken: xlmValuePerToken(),
  };
}

/** Burns `amount` raw tokens from the buyer against `orderId`. */
async function redeemRewardTokens({ buyerSecret, buyerPublicKey, orderId, amount }) {
  if (!contractId()) throw new Error('REWARD_TOKEN_CONTRACT_ID is not configured');
  const { hash } = await invokeContract({
    contractId: contractId(),
    method: 'redeem',
    args: [
      { type: 'address', value: buyerPublicKey },
      { type: 'u64', value: Number(orderId) },
      { type: 'i128', value: BigInt(amount) },
    ],
    signerSecret: buyerSecret,
  });
  return hash;
}

/** Re-mints tokens redeemed against an order whose payment failed. */
async function reissueRedeemedTokens({ buyerPublicKey, orderId, amount }) {
  const adminSecret = process.env.REWARD_TOKEN_ADMIN_SECRET;
  if (!contractId() || !adminSecret) throw new Error('Reward token admin is not configured');
  const { hash } = await invokeContract({
    contractId: contractId(),
    method: 'reissue_redeemed',
    args: [
      { type: 'address', value: buyerPublicKey },
      { type: 'u64', value: Number(orderId) },
      { type: 'i128', value: BigInt(amount) },
    ],
    signerSecret: adminSecret,
  });
  return hash;
}

module.exports = {
  LEDGER_SECONDS,
  REWARD_TOKEN_ERRORS,
  parseRewardTokenError,
  xlmValuePerToken,
  maxRedeemableTokens,
  getRewardSummary,
  redeemRewardTokens,
  reissueRedeemedTokens,
};
