# 🌿 Farmers Marketplace

[![CI](https://github.com/techisigu/FarmersMarketplace/workflows/CI/badge.svg)](https://github.com/techisigu/FarmersMarketplace/actions)

A minimal MVP marketplace where farmers list products and buyers pay using the **Stellar Network (XLM)**.

## Stack

- Frontend: React + Vite
- Backend: Node.js + Express
- Database: SQLite (local dev, default) / PostgreSQL (production)
- Payments: Stellar Testnet (XLM)

## Project Structure

```
FarmersMarketplace/
├── backend/
│   ├── src/
│   │   ├── index.js          # Express app entry
│   │   ├── stellar.js        # Stellar SDK helpers
│   │   ├── middleware/auth.js
│   │   ├── db/schema.js      # SQLite schema + connection
│   │   └── routes/
│   │       ├── auth.js       # register, login
│   │       ├── products.js   # CRUD listings
│   │       ├── orders.js     # place order + pay
│   │       └── wallet.js     # balance, transactions, fund
│   └── package.json
├── docs/
│   └── API.md                 # Generated REST API table
└── frontend/
    ├── src/
    │   ├── App.jsx
    │   ├── api/client.js     # API wrapper
    │   ├── context/AuthContext.jsx
    │   ├── components/Navbar.jsx
    │   └── pages/
    │       ├── Auth.jsx      # Login + Register
    │       ├── Dashboard.jsx # Farmer: add/view products
    │       ├── Marketplace.jsx # Buyer: browse
    │       ├── ProductDetail.jsx # Buy flow
    │       └── Wallet.jsx    # Balance + transactions
    └── package.json
```

## Quick Start

### 1. Backend

```bash
cd backend
cp .env.example .env
npm install
npm run dev
```

Runs on http://localhost:4000

### 2. Frontend

```bash
cd frontend
npm install
npm run dev
```

Runs on http://localhost:3000

The Vite dev server proxies backend paths (`/api`, `/uploads`, `/federation`, `/.well-known`, `/sitemap.xml`, `/robots.txt`) to `VITE_API_URL` (default `http://localhost:4000`). Set `VITE_API_URL` in the environment before `npm run dev` if the backend runs elsewhere. The list mirrors `nginx/farmers-marketplace.conf`.

The service worker is only registered in production builds. If a worker from an earlier `npm run build && npm run preview` or a deployed site is still controlling `localhost:3000` and your changes don't show up, clear it: open DevTools → Application → Service Workers → **Unregister**, then Application → Storage → **Clear site data** and hard-reload. Opening `npm run dev` also unregisters any existing worker for that origin on load.

## Payment Flow

1. Register as a **buyer** and a **farmer** (two separate accounts)
2. Go to **Wallet** → click "Fund with Testnet XLM" (uses Stellar Friendbot, free testnet tokens)
3. As a farmer, go to **Dashboard** and list a product priced in XLM
4. As a buyer, browse the **Marketplace**, open a product, set quantity, click **Buy Now**
5. The backend signs and submits a real Stellar transaction on testnet
6. View the transaction hash in **Wallet → Transaction History** or on [stellar.expert](https://stellar.expert/explorer/testnet)

## API Endpoints

Interactive API documentation is available at **[http://localhost:4000/api/docs](http://localhost:4000/api/docs)** when the backend is running.

The generated endpoint table is available in [docs/API.md](docs/API.md). Regenerate it with `cd backend && npm run docs:api`.

During `SIGTERM`/`SIGINT`, the backend stops accepting new requests, sends a `shutdown` event to every active SSE connection, closes those streams, and drains inflight requests for up to `SHUTDOWN_GRACE_MS` (10 seconds by default). SSE clients should reconnect using their existing reconnect behavior after the stream closes. A hard timeout exits with status 1; set `SHUTDOWN_GRACE_MS` to change the grace period.

| Method | Path                                     | Auth   | Description                                                        |
| ------ | ---------------------------------------- | ------ | ------------------------------------------------------------------ |
| POST   | /api/auth/register                       | —      | Register user                                                      |
| POST   | /api/auth/login                          | —      | Login                                                              |
| GET    | /api/products                            | —      | Browse all products                                                |
| GET    | /api/products/search?q=&lang=            | —      | Full-text product search (see below)                               |
| GET    | /api/products/:id                        | —      | Product detail                                                     |
| POST   | /api/products                            | farmer | Create listing                                                     |
| GET    | /api/products/mine/list                  | farmer | My listings                                                        |
| DELETE | /api/products/:id                        | farmer | Remove listing                                                     |
| POST   | /api/orders                              | buyer  | Place + pay order                                                  |
| GET    | /api/orders                              | buyer  | Order history                                                      |
| GET    | /api/orders/sales                        | farmer | Incoming sales                                                     |
| GET    | /api/wallet                              | auth   | Balance                                                            |
| GET    | /api/wallet/transactions                 | auth   | TX history                                                         |
| POST   | /api/wallet/fund                         | auth   | Fund via Friendbot (testnet)                                       |
| GET    | /api/contracts/:contractId/state?prefix= | auth   | View Soroban contract storage entries (JSON: key, val, durability) |

### Product search

`GET /api/products/search?q=` (and `GET /api/products?q=`) runs a full-text search over product name, description, category and farm name, ordered by relevance.

- `q` accepts words, `"phrases"`, `OR` and `-exclusions`. It matches whole words and their stems, not substrings.
- `lang` (`en`, `sw`, `ar`; default `en`) sets the language of the query. Arabic script is detected automatically.
- Each result has a `highlight` field: an HTML-escaped snippet with matches wrapped in `<mark>`.

PostgreSQL uses a `tsvector` column with a GIN index and stems English and Arabic. SQLite uses an FTS5 table and stems English only. Neither has a Swahili stemmer, so Swahili words match as written.

To benchmark PostgreSQL with 50,000 products (in a temporary schema that is dropped afterwards):

```bash
cd backend
DATABASE_URL=postgresql://... npm run bench:search
```

## Database Migrations

Schema changes are managed through versioned SQL migration files in `backend/migrations/`.

### Running migrations

```bash
cd backend
npm run migrate           # apply all pending migrations
npm run migrate:rollback  # revert the last applied migration
```

Migrations run automatically on app startup — no manual step needed for development.

### How it works

- Migration files: `backend/migrations/NNN_description.sql`; the complete filename is the migration identity.
- Rollback files:  `backend/migrations/NNN_description.undo.sql` (required for new migrations)
- Applied migrations are tracked in a `migrations` table in the database
- Running `migrate` twice is safe — already-applied migrations are skipped
- Historical migrations include duplicate prefixes (`032`, `034`, `035`, `036`, and `041`) and their complete filenames are immutable migration identities. Do not rename or renumber them. New migrations must use the next unused prefix greater than the current maximum (`042` and above), with a matching `.undo.sql` file, enforced by `backend/scripts/check-migrations.js`.

### Creating a new migration

```bash
# Up migration
echo "ALTER TABLE products ADD COLUMN featured INTEGER DEFAULT 0;" \
  > backend/migrations/042_add_featured.sql

# Rollback (required for new migrations)
echo "ALTER TABLE products DROP COLUMN IF EXISTS featured;" \
  > backend/migrations/042_add_featured.undo.sql

npm run migrate
```

## Database Backup and Restore

The application includes automated database backup functionality to protect against data loss.

### Manual Backup

Create a timestamped backup of the database:

```bash
cd backend
npm run backup
```

This creates a backup file in `backend/backups/` with format `market-YYYY-MM-DD.db`.

### Manual Restore

Restore the database from a backup file:

```bash
cd backend
npm run restore -- backups/market-2024-01-01.db
```

**Important**: Before restoring, the current database is automatically backed up to `market.db.backup`.

### Automated Daily Backups

- Backups run automatically every day at midnight UTC
- Only the last 7 backups are retained (older ones are automatically deleted)
- Backup status and errors are logged using the structured logging system

### Backup Location

- Backup files are stored in: `backend/backups/`
- File naming convention: `market-YYYY-MM-DD.db`
- Maximum retention: 7 days

### Recovery Procedures

1. **Quick Restore**: Use `npm run restore` with the desired backup file
2. **Emergency Recovery**: Copy `market.db.backup` (created before restore) back to `market.db`
3. **Complete Reset**: Delete `market.db` and restart the application (fresh schema)

## PostgreSQL Setup

The backend supports both SQLite (local dev) and PostgreSQL (production), controlled by the `DATABASE_URL` environment variable.

### Local development (SQLite — default)

No extra setup needed. SQLite is used automatically when `DATABASE_URL` is not set.

### Production (PostgreSQL)

1. Add `DATABASE_URL` to your `.env`:
   ```
   DATABASE_URL=postgresql://user:password@localhost:5432/farmersmarketplace
   ```
2. The schema is created automatically on first start.

### Docker Compose (PostgreSQL + backend + frontend)

```bash
cp backend/.env.example backend/.env
# Edit backend/.env — set JWT_SECRET etc.
docker compose up
```

This starts:
- `postgres` — PostgreSQL 16 on port 5432
- `backend`  — Express API on port 4000 (connected to postgres)
- `frontend` — React app on port 3000

### Migrate existing SQLite data to PostgreSQL

```bash
DATABASE_URL=postgresql://user:pass@host:5432/dbname \
  node backend/scripts/migrate-sqlite-to-pg.js
```

## Rate Limiting

Per-user and per-IP rate limits (`backend/src/middleware/rateLimitPerUser.js`) use Redis when `REDIS_URL` is set, and fall back to an in-memory Map otherwise.

The in-memory fallback is fine for local dev and single-process deployments, but it is **not suitable for long-running, high-cardinality production traffic** — set `REDIS_URL` for those deployments so limiter state is bounded and shared across processes.

Messages, reviews, disputes, back-in-stock alerts and bulk product imports each have a per-user limit (admins are exempt). A request over the limit gets a `429` with code `rate_limit_exceeded` and a `Retry-After` header. Defaults and the environment variables that change them are listed in [docs/deployment.md](docs/deployment.md#rate-limiting-optional).

## Soroban Contract Layout

The repository currently maintains two Soroban contract layouts. They are
related, but they are not the same deployment surface.

| Path | Role | Notes |
|---|---|---|
| `contract/` | Legacy escrow crate | Used by backend contract integration tests, `contract/test-futurenet.sh`, `contract/cli.sh`, and the legacy WASM profile. |
| `contract/reward-token/` | Legacy reward token crate | Paired with the legacy integration surface and built separately from `contract/`. |
| `contracts/escrow/` | Workspace escrow crate | Current Rust workspace escrow implementation for newer contract hardening work. |
| `contracts/creator-earnings/` | Workspace creator earnings crate | Tracks creator balances and fee splits in the `contracts/` workspace. |

Shared contract conventions, the single SDK pin and the legacy deprecation
plan are recorded in [ADR 0002](docs/adr/0002-contract-architecture.md)
(superseding [ADR 0001](docs/adr/0001-soroban-contract-boundaries.md)).

### Workspace contract tests

Run the current workspace contract tests from `contracts/`:

```bash
cd contracts
cargo test -p soroban-escrow --lib
cargo test -p creator-earnings --features testutils
cargo build -p soroban-escrow --target wasm32-unknown-unknown --release
cargo build -p creator-earnings --target wasm32-unknown-unknown --release
```

### Legacy contract integration testing

Test the legacy `contract/` escrow against a local Stellar node using the
backend test harness.

### Start the local node

```bash
docker-compose -f docker-compose.test.yml up -d
```

This starts a `stellar/quickstart` node on port 8000 with Soroban RPC enabled.

### Run contract tests

```bash
cd backend
npm run test:contracts
```

### Test helpers

`backend/src/__tests__/helpers/soroban.js` exposes:

- `fundAccount(publicKey)` — fund via local Friendbot
- `deployContract(wasmBuffer, keypair)` — upload WASM and create contract instance
- `invokeContract(contractId, method, args, keypair)` — call a contract function

### Environment variables (optional)

| Variable | Default | Description |
|---|---|---|
| `TEST_HORIZON_URL` | `http://localhost:8000` | Local Horizon endpoint |
| `TEST_SOROBAN_RPC_URL` | `http://localhost:8000/soroban/rpc` | Local Soroban RPC |
| `TEST_NETWORK_PASSPHRASE` | `Standalone Network ; February 2017` | Local network passphrase |
| `SKIP_CONTRACT_TESTS` | `false` | Set to `true` to skip contract tests in CI without Docker |

### SKIP_CONTRACT_TESTS

Contract tests require a running local Stellar node (Docker). In CI environments where Docker is not available, set `SKIP_CONTRACT_TESTS=true` to skip the suite without failing the build:

```bash
SKIP_CONTRACT_TESTS=true npm run test:contracts
```

When skipped in CI, a warning is printed to the log so the omission is visible.

A dedicated **nightly CI job** (`contract-tests-nightly` in `.github/workflows/ci.yml`) runs the full contract test suite on a schedule with Docker available, ensuring these tests are not silently broken.

### Workspace contract tests

The newer Soroban workspace lives in `contracts/` and is covered by the
`soroban-contracts` CI job:

```bash
cd contracts
cargo test -p soroban-escrow --lib
cargo test -p creator-earnings --features testutils
bash wasm-profile.sh          # prints {crate: bytes} for optimised WASM
```

The `soroban-wasm-size` CI job runs `contracts/wasm-profile.sh --check
contracts/wasm-sizes.json`. It fails if a crate grows more than 5% or exceeds
the size budget, and comments the size table with deltas on the PR. To accept
growth, update `contracts/wasm-sizes.json` in the same PR and say why.

### Escrow migration runbook

Before running an escrow schema migration, dry-run the target order IDs with the
read-only `migrate_preview(order_ids)` contract function. The operator runbook
is in [`docs/escrow-migration-runbook.md`](docs/escrow-migration-runbook.md).
Preview and migration calls are limited to 20 IDs; split larger migrations into
separately previewed, retryable batches.

### Shared contract constants (`contracts/fm-math/`)

`contracts/fm-math/` is the single source of truth for constants shared by the
workspace contracts:

- `MAX_FEE_BPS = 500` (5%) — the platform fee ceiling. Both `soroban-escrow`
  (`initialize`) and `creator-earnings` (`credit` / `batch_credit`) import it and
  reject any `fee_bps` above it with `InvalidFeeBps`. `creator-earnings` applies
  the cap as defence in depth even though the authorized caller (escrow) is
  trusted.
- `TTL_MIN` / `TTL_MAX` — the ledger TTL bump thresholds used by every
  read-modify-write of persistent storage in both crates.

### Creator earnings TTL policy and keeper

`contracts/creator-earnings/` stores `DataKey::Balance` and
`DataKey::LifetimeEarned` in `persistent()` storage. Every read-modify-write of
those keys extends their TTL using the shared `TTL_MIN` / `TTL_MAX` constants,
and every state-changing entrypoint (`credit`, `batch_credit`, `claim`,
`set_paused`, and the admin functions) extends the instance storage TTL.

Persistent entries are only bumped when the contract is touched. A creator who
does not claim for a long time can therefore have their balance archived once
its TTL runs out; after archival, reads fall back to `0` and a new `credit`
would overwrite the archived balance instead of adding to it. Operators must
run an off-chain **keeper** that periodically bumps the TTL of active creator
entries before they expire — the same pattern as the backend `escrowTtlKeeper`
job for escrow entries. The keeper should:

- enumerate creator addresses with non-zero balances (from the backend index or
  contract events),
- submit a lightweight transaction per creator (or batched where supported)
  well before `TTL_MIN` ledgers elapse, so the entry is bumped to `TTL_MAX`,
- alert if a bump fails, since an archived entry requires a restore operation
  before funds are visible again.

### Escrow batch resource budget
=======

`contracts/escrow/src/lib.rs` keeps `MAX_BATCH_RELEASE` at `20`. The unit test
`max_batch_deposit_and_release_resource_budget` exercises exactly 20 entries and
fails if the Soroban SDK budget grows beyond the CI ceilings below. The release
case includes cooperative royalty transfers and reward-token minting;
`release_to_stream` has a separate budget assertion with both paths active.

| Function | Entries | Historical baseline CPU | CPU ceiling | Historical baseline memory | Memory ceiling |
|---|---:|---:|---:|---:|---:|
| `batch_deposit` | 20 | 3,206,922 | 8,000,000 | 780,020 | 2,000,000 |
| `batch_release` | 20 | 5,529,240 | 12,000,000 | 1,189,528 | 3,000,000 |

The recorded measurements are historical baselines from Soroban SDK `22.0.0`
on 2026-07-24; the test now exercises additional release-side work, so its live
assertions (not those baseline values) are authoritative. Exact resource-fee
stroops are network-config dependent, so simulate against the target network
before raising `MAX_BATCH_RELEASE` or adding more release-side transfers:

```bash
stellar contract invoke \
  --id "$ESCROW_CONTRACT_ID" \
  --source-account "$SOURCE_ACCOUNT" \
  --network "$NETWORK" \
  --send=no \
  --cost \
  -- \
  batch_release \
  --order_ids "$ORDER_IDS"
```

For the complex `batch_deposit` tuple vector, use the generated CLI help for the
deployed contract and run the same `--send=no --cost` simulation with 20 entries.

## Futurenet E2E Integration Test (#861)

The script `contract/test-futurenet.sh` runs a full end-to-end test of the
legacy `contract/` escrow on **Stellar Futurenet** using real XLM transfers.

### What it tests

| Test | Flow | Assertion |
|------|------|-----------|
| 1 — Happy path | deposit → release | Farmer balance increases by `deposit − platform_fee` |
| 2 — Dispute refund | deposit → open_dispute → resolve(buyer) | Buyer balance recovers the deposited amount |
| 3 — Dispute to farmer | deposit → open_dispute → resolve(farmer) | Farmer balance increases |
| 4 — Cooperative multisig | set_coop → deposit(royalty) → release | Cooperative treasury receives royalty amount |
| 5 — Batch release | deposit(×2) → batch_release | Both escrows Released in single transaction |

### Prerequisites

- [`stellar` CLI](https://developers.stellar.org/docs/tools/stellar-cli) installed and in `$PATH`
- `curl` and `jq`
- Compiled WASM (see build step below)

### Run the test

```bash
# 1. Build the contract WASM
cd contract
cargo build --target wasm32-unknown-unknown --release

# 2. Run the Futurenet E2E test (takes ~2–3 minutes)
./contract/test-futurenet.sh
```

The script:
1. Generates ephemeral Stellar keypairs (admin, buyer, farmer, arbitrator, fee-destination, cooperative-member, cooperative-treasury)
2. Funds each via [Futurenet Friendbot](https://friendbot-futurenet.stellar.org)
3. Deploys the contract to Futurenet and calls `initialize`
4. Runs the five test flows above
5. Asserts balance changes match expected amounts (±100–1000 stroops tolerance for network fees)
6. Exits **non-zero** on any failed assertion
7. Cleans up ephemeral keys on exit

### Optional environment overrides

| Variable | Default | Description |
|---|---|---|
| `NETWORK` | `futurenet` | Stellar network alias |
| `WASM_PATH` | auto-detected | Path to compiled `.wasm` |
| `FEE_BPS` | `250` | Platform fee in basis points (2.5%) |
| `DEPOSIT_XLM` | `1` | Deposit amount in XLM |
| `TIMEOUT_SECS` | `7200` | Escrow timeout offset (seconds from now) |
| `SKIP_BUILD` | `0` | Set to `1` to skip `cargo build` |

### Example with overrides

```bash
DEPOSIT_XLM=2 FEE_BPS=500 SKIP_BUILD=1 ./contract/test-futurenet.sh
```

---

## Workspace Escrow Settlement (`contracts/escrow/`)

Every path that pays a farmer goes through one private routine,
`settle_to_farmer`, so they all produce identical balances:

| Entry point | Who may call | Notes |
|-------------|--------------|-------|
| `release(order_id, caller)` | escrow buyer or platform admin | |
| `release_to_stream(order_id, rate, end_time)` | escrow buyer | farmer's net amount is booked as a payment stream instead of transferred |
| `batch_release(order_ids)` | platform address | per-item failures are reported, not fatal; returns `(order_id, code)` where `0` = success, else the `EscrowError` code (ABI change in contract v2) |
| `auto_release(order_id)` | anyone, after `auto_release_unix` | |
| `multisig_release(order_id, signatures)` | cooperative M-of-N signers | |

`settle_to_farmer` checks the escrow is `Active`, enforces the pre-order lock
(`release_after_unix`), checks the token recorded at deposit, deducts the platform fee and the
cooperative royalty, transfers, marks the escrow `Released`, emits the release event and
attempts the best-effort reward mint.

**The platform fee is never a caller input.** It is read from the value stored by
`initialize(admin, fee_bps, fee_destination)`. On a deployment where `initialize` was never
called every settlement path fails with `NotInitialized` (see the legacy-deployment note in
[`docs/escrow-migration-runbook.md`](docs/escrow-migration-runbook.md)).

### Dispute resolution

`resolve_dispute(order_id, buyer_bps)` (admin only) splits a disputed escrow. `buyer_bps` is
the buyer's share in basis points, `0..=10_000` (`0` = all to the farmer, `10_000` = full
refund, `6_000` = 60/40).

- `buyer_amount = amount * buyer_bps / 10_000`, **rounded down**.
- The rounding remainder therefore always stays with the farmer side
  (`farmer_gross = amount - buyer_amount`), so the two shares sum to `amount` exactly.
- The buyer share is refunded untouched. The farmer share has the platform fee and cooperative
  royalty deducted, exactly as in `release`.
- Final status is `Refunded` for `buyer_bps = 10_000`, otherwise `Released`.
- Emits `("escrow", "resolved")` with `(order_id, buyer_amount, farmer_amount, fee_amount)`,
  where `farmer_amount` is the farmer's net payout.
- All failures are typed `EscrowError`s (`InvalidAmount`, `NotFound`, `NotInDispute`,
  `InvalidToken`, `NotInitialized`); the function does not panic.

The backend maps `PATCH /api/disputes/:id/resolve` (`buyer` / `farmer` / `split` with
`split_percent_buyer`) onto `buyer_bps` (`percent * 100`, rounded to a whole basis point).

---

## Legacy Soroban Escrow Contract (`contract/`)

The `contract/` directory contains the legacy Soroban escrow contract that
provides on-chain escrow for marketplace orders. Do not treat it as
interchangeable with the workspace escrow at `contracts/escrow/`; see
[ADR 0002](docs/adr/0002-contract-architecture.md) for the boundary and removal plan.

### Functions

| Function | Description |
|----------|-------------|
| `deposit(order_id, buyer, farmer, amount, timeout_unix)` | Lock funds in escrow |
| `release(order_id)` | Buyer releases funds to farmer |
| `refund(order_id)` | Anyone refunds buyer after timeout |
| `get_escrow(order_id)` | Read-only view of an escrow record |

### Error Codes

These codes are stable on-chain ABI values. Never reuse a code, even after removing a variant.

| Code | Variant | Meaning |
|-----:|---------|--------|
| 1 | `NotFound` | No escrow record for the given order_id |
| 2 | `AlreadySettled` | Escrow already released or refunded |
| 3 | `InDispute` | Escrow is currently in a disputed state |
| 4 | `Unauthorized` | Caller is not permitted to perform this action |
| 5 | `InvalidAmount` | Amount is zero, negative, or exceeds allowed bounds |
| 6 | `AlreadyExists` | Duplicate deposit for the same order_id |
| 7 | `TimeoutNotReached` | Refund called before the escrow timeout |
| 8 | `InvalidWasmHash` | Upgrade called with an all-zero WASM hash |
| 9 | `NoPendingAdmin` | `accept_admin` called with no pending admin set |
| 10 | `InvalidToken` | Token at release does not match token used at deposit |
| 11 | `MigrationFailed` | A v1 EscrowRecord entry could not be migrated to v2 |
| 12 | `NotEnoughSignatures` | Fewer valid signatures than the cooperative threshold |
| 13 | `CoopNotConfigured` | Cooperative members / threshold not yet configured |
| 14 | `AlreadyInitialized` | `initialize` called more than once |
| 15 | `NotAdmin` | Caller does not hold the admin role |
| 16 | `BelowMinDeposit` | Deposit amount is below the configured minimum (dust guard) |
| 17 | `BatchTooLarge` | `batch_release` / `batch_deposit` called with more than 20 entries |
| 18 | `SnapshotNotFound` | No snapshot exists for the requested (order_id, ledger_sequence) |
| 19 | `NotYetReleasable` | Release called before the pre-order unlock date |
| 20 | `SubmissionWindowClosed` | Evidence submission window (48 h) has closed |
| 21 | `AutoReleaseNotReached` | Auto-release timestamp has not yet been reached |
| 22 | `TooManyCoopSigners` | Cooperative signer count exceeds `MAX_COOP_SIGNERS` |
| 23 | `InvalidTimeout` | Deposit timeout is shorter than `MIN_TIMEOUT_SECS` from now |
| 24 | `InvalidOrderId` | `order_id` is at or above `MAX_ORDER_ID` |
| 25 | `InvalidRoyalty` | Cooperative royalty exceeds 10 000 bps (100%) |
| 26 | `EvidenceLimitReached` | Party already submitted the maximum number of evidence hashes |
| 27 | `NotDisputed` | Operation requires the escrow to be disputed |
| 28 | `NotInitialized` | Admin or settlement configuration is missing; call `initialize` first |
| 29 | `InvalidParties` | Buyer equals farmer, or the cooperative address equals either party |
| 30 | `InvalidCoopConfig` | Cooperative threshold or member configuration is invalid |
| 31 | `NotInDispute` | `resolve_dispute` called on an escrow that is not disputed |
| 32 | `InvalidFeeBps` | Platform fee exceeds `MAX_FEE_BPS` (500 bps = 5%, ADR 0002) |
| 33 | `AdminProposalExpired` | Pending admin transfer has expired |

Next available code: **34**. See the `NEXT_CODE` comment in `contracts/escrow/src/lib.rs` for the authoritative value.

### Build & Test

```bash
cd contract
cargo test --features testutils
cargo build --target wasm32-unknown-unknown --release
```

### Design Notes

- **#468** — Every function that reads/writes an escrow entry calls `extend_ttl(TTL_MIN=100_000, TTL_MAX=200_000)` so entries never expire and lock funds.
- **#470** — `deposit` returns `EscrowError::InvalidAmount` if `timeout_unix` is not at least 1 hour (`3600 s`) in the future.
- **#471** — `deposit`, `release`, and `refund` each emit a Soroban event so the backend can subscribe to the RPC event stream instead of polling.

## i18n Translation Sync

The project supports English (`en.json`) and Swahili (`sw.json`) via `react-i18next`. A CI script enforces key parity between the two locale files.

### Running the sync check

```bash
cd frontend
node scripts/check-i18n-sync.js
```

This script fails if `sw.json` is missing any keys present in `en.json`. It is also run as part of the test suite (`i18nSync.test.js`).

### Adding new translations

1. Add the English string to `src/i18n/en.json`.
2. Add the corresponding Swahili translation to `src/i18n/sw.json`.
3. Run `node scripts/check-i18n-sync.js` to verify parity.
4. Run `npx vitest run src/test/i18nSync.test.js` to confirm the test passes.

Missing Swahili translations will fall back to the English key string, showing raw translation keys to Swahili users. Always keep both locale files in sync.

## Notes

- Stellar wallets are auto-created on registration
- All payments use **XLM on Stellar Testnet** — no real money involved
- SQLite database file (`market.db`) is created automatically on first run (when `DATABASE_URL` is not set)
- To reset SQLite: delete `backend/market.db`

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for full guidance on:

- Local dev environment setup (Rust toolchain, Stellar CLI)
- Build and test commands
- Lint requirements (`cargo fmt`, `cargo clippy`, `cargo audit`)
- Branch naming and Conventional Commit format
- PR requirements and review process
- Issue workflow and label guide

For security vulnerabilities, follow the process in [SECURITY.md](./SECURITY.md) instead of opening a public issue.

## Handsoff notes

<!-- handsoff-issue-1370 -->
- #1370: The frontend production build is broken: 7 source files fail to parse

<!-- handsoff-issue-1372 -->
- #1372: `Dashboard.jsx` doesn't parse: the style object isn't closed properly (L202)
<!-- handsoff-issue-1383 -->
- #1383: Dashboard CSV/JSON export sends no auth token, uses the deprecated prefix, and saves error bodies as files
<!-- handsoff-issue-1302 -->
- #1302: `set_auto_release_days` has no bounds, so an admin can set `0` and allow instant permissionless release

<!-- handsoff-issue-1303 -->
- #1303: `set_admin` is a single-step admin replacement that bypasses the two-step transfer

<!-- handsoff-issue-1304 -->
- #1304: Separate the "platform operator" role from the "fee destination" address (`init` vs `initialize`)
<!-- handsoff-issue-1312 -->
- #1312: Legacy `contract/` escrow never moves tokens: deposit/release/refund are bookkeeping only

<!-- handsoff-issue-1313 -->
- #1313: Legacy `grant_role` lets anyone claim `Platform` before `initialize`, and `revoke_role` can lock out all admins
<!-- handsoff-issue-1306 -->
- #1306: Escrow snapshots are non-durable and can be spammed

<!-- handsoff-issue-1382 -->
- #1382: Align `api/client.js` with real backend routes: about a dozen methods call endpoints that don't exist

<!-- handsoff-issue-1524 -->
- #1524: CT-05: Multisig payload should bind the action and network, not just `(contract, order_id)`

<!-- handsoff-issue-1540 -->
- #1540: CT-21: Evidence submission — validate party, window and storage layout
<!-- handsoff-issue-1525 -->
- #1525: CT-06: `creator-earnings::claim` lets the caller choose any token, but balances aren't tracked per token

<!-- handsoff-issue-1528 -->
- #1528: CT-09: Buyer/farmer escrow index stops growing at `MAX_INDEX_ENTRIES` (1,000) — define the behaviour
<!-- handsoff-issue-1522 -->
- #1522: CT-03: Truncated and duplicated function signatures: `resolve_dispute`, `set_coop`, `multisig_release`
<!-- handsoff-issue-1538 -->
- #1538: CT-19: Rounding policy tests for fees, royalties and rewards

<!-- handsoff-issue-1539 -->
- #1539: CT-20: Auto-release and timeout refund: define precedence and test the boundaries

<!-- handsoff-issue-1710 -->
- #1710: Escrow has no pause circuit breaker, but `get_config` always reports `paused: false`

<!-- handsoff-issue-1719 -->
- #1719: `mint_for_order` is not idempotent per order, so retries double-mint rewards
<!-- handsoff-issue-1707 -->
- #1707: `resolve_dispute` is declared twice and the first declaration has no body

<!-- handsoff-issue-1708 -->
- #1708: `set_coop` is declared twice: per-cooperative (#1297) and global
<!-- handsoff-issue-1713 -->
- #1713: Add a time-lock to `upgrade()` in escrow and creator-earnings

<!-- handsoff-issue-1714 -->
- #1714: `CONTRACT_VERSION` is still 1 after many storage changes; define a versioned migration path

<!-- handsoff-issue-1896 -->
- #1896: Accessibility audit and fixes for checkout, wallet and dashboard flows

<!-- handsoff-issue-1897 -->
- #1897: Wallet page: unified activity feed of on-chain and in-app events
<!-- handsoff-issue-1882 -->
- #1882: Complete the Arabic and Swahili translations (ar is 62%, sw is 60% of en)
