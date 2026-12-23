# Multi-Asset Checkout via Stellar Path Payments

Farmers Marketplace prices products in **XLM**, while allowing buyers to pay with allow-listed Stellar assets (such as **USDC**) using Stellar's atomic `pathPaymentStrictReceive` operation.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `ALLOWED_PAY_ASSETS` | `native,USDC:<USDC_ISSUER>` | Comma-separated allow-list of accepted `pay_asset` values (`native` or `CODE:ISSUER`). |
| `USDC_ISSUER` | `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` | Default USDC issuer used when `ALLOWED_PAY_ASSETS` is not explicitly set. |
| `PATH_PAYMENT_SLIPPAGE_PCT` | `0.5` | Slippage cap percentage applied to Horizon estimates: `max_send = estimate * (1 + slippage_pct / 100)`. |
| `PATH_QUOTE_TTL_SECONDS` | `30` | Lifetime (in seconds) of a signed price quote returned by `GET /api/orders/path-estimate`. |

## API Flow

### 1. Request a Price Quote

```http
GET /api/orders/path-estimate?pay_asset=USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN&amount_xlm=25
```

- Validates `pay_asset` (`CODE:ISSUER`) against `ALLOWED_PAY_ASSETS` (`400 invalid_pay_asset` / `400 unsupported_pay_asset`).
- Queries Horizon `/paths/strict-receive` and selects the cheapest path (`min(source_amount)`).
- If Horizon returns no paths, responds with **`422 no_payment_path`**.
- Computes `max_send = source_amount * (1 + slippage_pct / 100)` rounded to 7 decimal places (stroop precision).
- Returns a stateless HMAC-SHA256 signed `quote_id` with `quoted_at`, `expires_at`, and `ttl_seconds` (`30`).

### 2. Place an Order with `pay_asset`

```http
POST /api/orders
X-Idempotency-Key: <uuid-v4>
Content-Type: application/json

{
  "product_id": 10,
  "quantity": 2,
  "pay_asset": "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  "quote_id": "<quote_id from /path-estimate>"
}
```

- `pay_asset` is optional and defaults to `native` (standard XLM payment).
- When `quote_id` is supplied, the backend verifies its HMAC signature, confirms it matches the order's `pay_asset` and XLM `totalPrice`, and enforces the **30-second expiration**:
  - Expired quote → **`422 quote_expired`** (client must call `GET /api/orders/path-estimate` to re-quote).
  - Mismatched asset or order total → **`422 quote_mismatch`**.
  - Invalid/tampered token → **`400 invalid_quote`**.
- Before reserving stock or persisting an order row, the backend queries Horizon `/paths/strict-receive`. If no path exists, it responds with **`422 no_payment_path`** without creating an order.
- Submits `Operation.pathPaymentStrictReceive` with `sendMax = max_send`, `destAsset = XLM`, `destAmount = totalPrice`, and the intermediate `path` hops returned by Horizon.

## Escrow Integration Decision

When a buyer checks out with **both** `use_soroban_escrow: true` and a non-native `pay_asset` (e.g. `USDC:<ISSUER>`), there are two architectural options:

1. **Convert-then-Escrow (Chosen Approach):**
   - Step 1: Submit a self-addressed `pathPaymentStrictReceive` (`source = buyer`, `destination = buyer`, `sendAsset = pay_asset`, `destAsset = XLM`, `destAmount = totalPrice`, `sendMax = max_send`) to atomically convert the buyer's asset into the exact XLM order total.
   - Step 2: Deposit the converted XLM into the Soroban escrow contract via `invokeEscrowContract({ action: 'deposit', ... })` using the configured XLM Stellar Asset Contract (`SOROBAN_XLM_TOKEN_CONTRACT_ID`).
   - The order response returns both `conversionTxHash` (DEX path conversion) and `txHash` (Soroban escrow deposit).

2. **Direct Multi-Token Escrow (`allow_token` in `contracts/escrow/src/lib.rs`):**
   - The Soroban escrow contract already provides an admin-only `allow_token(token: Address)` allow-list for depositing arbitrary SEP-41 / SAC tokens directly into escrow.
   - However, depositing USDC directly into escrow means the farmer receives USDC on `release`, disputes/refunds/platform fees/cooperative royalties must account for per-token denominations, and every allow-listed classic asset requires SAC deployment and admin governance.

### Why Convert-then-Escrow Was Chosen

- **Farmer settlement guarantee:** Products are priced in XLM and farmers continue to receive XLM on escrow release without needing trustlines or liquidity management for every buyer asset.
- **Full compatibility with existing escrow workflows:** `release`, `refund`, `resolve_dispute`, `timeoutRefunds`, `contractMonitor`, `creatorEarningsMonitor`, platform fees, and cooperative royalties remain denominated in XLM with zero contract migration.
- **Operational simplicity:** Adding a new classic Stellar asset to `ALLOWED_PAY_ASSETS` works immediately for both direct and escrowed orders without Soroban contract admin calls.
