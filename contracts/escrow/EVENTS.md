# Escrow Contract Events

This document is the canonical reference for every event emitted by the escrow
contract. Each state transition emits **exactly one** event. All topics use
`symbol_short!` (i.e. `Symbol`) values, and `order_id` always appears in the
same position for a given event family so that indexers and off-chain
subscribers can filter deterministically.

> ADR 0002: tuple shapes are documented next to the emitting function in
> `contracts/escrow/src/lib.rs` and mirrored here.

## Conventions

- Topics are `Symbol` values created with `symbol_short!`.
- `order_id` is always the **third topic** for order-scoped events
  (`(escrow, <action>, order_id)`), and the **first data field** for events
  that carry it in the payload.
- Amounts are `i128` in the token's smallest unit.
- A subscriber filtering on `(escrow, release)` receives every release exactly
  once; there is no second string-topic variant.

## Event catalogue

| Entrypoint | Topics | Data |
| --- | --- | --- |
| `deposit` | `(escrow, deposit, order_id)` | `(farmer, amount)` |
| `release` | `(escrow, release, order_id)` | `(farmer_amount, fee_amount)` |
| `release_to_stream` | `(escrow, release, order_id)` | `(farmer_amount, fee_amount)` |
| `refund` | `(escrow, refund, order_id)` | `(farmer_amount, fee_amount)` |
| `cancel_by_farmer` | `(escrow, f_cancel)` | `order_id` |
| `dispute` | `(escrow, dispute, order_id)` | `(initiator,)` |
| `resolve` | `(escrow, resolve, order_id)` | `(farmer_amount, fee_amount)` |
| `auto_release` | `(escrow, auto_release, order_id)` | `(farmer_amount, fee_amount)` |
| `dispute` | `(escrow, dispute)` | `order_id` |
| `resolve` | `(escrow, resolved)` | `(order_id, buyer_amount, farmer_amount, fee_amount)` |
| `auto_release` | `(escrow, auto_rel)` | `order_id` |
| `stream_create` | `(escrow, stream_create, order_id)` | `(farmer, rate, duration)` |
| `stream_withdraw` | `(escrow, stream_withdraw, order_id)` | `(farmer_amount,)` |
| `stream_cancel` | `(escrow, stream_cancel, order_id)` | `(farmer_amount, fee_amount)` |
| `admin_proposed` | `(escrow, admin_proposed)` | `(proposed,)` |
| `admin_accepted` | `(escrow, admin_accepted)` | `(admin,)` |
| `reward_token_set` | `(escrow, reward_token_set)` | `(token,)` |
| `idx_evict` | `(escrow, idx_evict)` | `(address, order_id)` |
| `upgrade` | `(admin, upgrade)` | `()` |
| `paused` | `(escrow, paused)` | `bool` |
| `batch_release_error` | `(escrow, batch_release_error)` | `(order_id, code)` |

`idx_evict` fires when a full buyer/farmer index drops its oldest settled entry
to make room. The evicted escrow is still stored on-chain; only its index slot is
lost. The backend DB is the system of record for full order history. (#1728)

`paused` is emitted by `set_paused(bool)` (admin only) and carries the new paused
flag. `get_config` also exposes the paused flag. (#1822)

`batch_release_error` is emitted once per failed entry in a `batch_release` call,
with the failing `order_id` and the `EscrowError` discriminant `code` (see
"Batch release status codes" below). (#1824)

## Emergency pause

`set_paused(bool)` (admin only) toggles the contract's circuit breaker and emits
`(escrow, paused) -> bool`. While paused, the following entrypoints fail with
`EscrowError::Paused`:

- `deposit`
- `batch_deposit`
- `release`
- `batch_release`
- `release_to_stream`
- `multisig_release`
- `auto_release`

Refund-type exits remain available while paused so buyers can still recover
funds: `claim_timeout_refund`, `refund`, and `cancel_by_farmer`. (#1822)

## Batch release status codes

`batch_release(order_ids) -> Vec<(u64, u32)>` returns one `(order_id, code)` pair
per input order, capped by `MAX_BATCH_RELEASE = 20`. Duplicate order IDs in a
single batch are rejected/deduplicated before processing.

The `u32` status code mapping is:

- `0` — success; the order was released and the normal `release` event was
  emitted.
- Any other value — the `EscrowError` discriminant for the failure (e.g. the
  numeric value of the corresponding `EscrowError` variant).

Each failed entry emits `(escrow, batch_release_error) -> (order_id, code)`,
matching the `batch_credit` convention in `creator-earnings`. Off-chain
consumers (e.g. the backend `confirmPayments` and `AutomaticOrderProcessor`)
should map `code` through `services/escrowErrors.js` and log it per order.
(#1824) |

## Migration notes

- The legacy string-topic variants (`("escrow", "release", order_id)` and the
  symbol/string mix for refunds) have been removed. Consumers that previously
  matched on string topics must switch to the `symbol_short!` topics above.
- `backend/src/jobs/contractMonitor.js` parses the canonical shapes listed in
  this table.
