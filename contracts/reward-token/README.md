# reward-token

SEP-41 compliant reward token with vesting and a transfer fee.

## SEP-41 interface

The contract exposes the standard SEP-41 token interface exactly as wallets and
explorers (Freighter, stellar.expert) expect it:

| Function | Signature |
| --- | --- |
| `allowance` | `allowance(from: Address, spender: Address) -> i128` |
| `approve` | `approve(from: Address, spender: Address, amount: i128, expiration_ledger: u32)` |
| `balance` | `balance(id: Address) -> i128` |
| `transfer` | `transfer(from: Address, to: Address, amount: i128)` |
| `transfer_from` | `transfer_from(spender: Address, from: Address, to: Address, amount: i128)` |
| `burn` | `burn(from: Address, amount: i128)` |
| `burn_from` | `burn_from(spender: Address, from: Address, amount: i128)` |
| `decimals` | `decimals() -> u32` |
| `name` | `name() -> String` |
| `symbol` | `symbol() -> String` |
| `total_supply` | `total_supply() -> i128` |

### Events

Events follow the SEP-41 topic/data layouts exactly:

- `["transfer", from, to]` with data `net` — the amount actually credited to `to`
- `["transfer", from, fee_recipient]` with data `fee` — emitted only when `fee > 0`
- `["approve", from, spender]` with data `(amount, expiration_ledger)`
- `["mint", admin, to]` with data `amount`
- `["burn", from]` with data `amount`

#### Transfer event schema

`transfer` and `transfer_from` charge `fee = compute_fee(amount, fee_bps)` and
credit `net = amount - fee` to the recipient. The emitted events are therefore:

| Condition | Topics | Data | Meaning |
| --- | --- | --- | --- |
| always | `["transfer", from, to]` | `net` | amount credited to `to` |
| `fee > 0` | `["transfer", from, fee_recipient]` | `fee` | amount credited to `fee_recipient` |

The gross `amount` is never published; it is the sum of the two events. Replaying
the events in emission order reproduces the final balances exactly, so indexers
and wallets can rebuild balances from the event stream alone. The fee transfer
moves tokens between two existing balances and does not change `total_supply`.

### `total_supply`

`total_supply()` returns the aggregate outstanding supply tracked in instance
storage under `DataKey::TotalSupply`. `mint` increments it and `burn` /
`burn_from` decrement it using checked arithmetic; transfers (including the fee
leg) leave it unchanged. The sum of all tracked balances always equals
`total_supply()`.

### `mint` errors

`mint` returns typed contract errors instead of panicking:

| Error | Condition |
| --- | --- |
| `NonPositiveAmount` | `amount <= 0` |
| `Overflow` | incrementing `total_supply` (or the recipient balance) would overflow `i128` |

### `approve` expiration

Per the SEP-41 spec, `approve` with an `expiration_ledger` lower than the current
ledger and an `amount` greater than zero is rejected. Setting `amount` to `0`
revokes an allowance regardless of `expiration_ledger`.

## Vesting and the transfer fee

### Vesting model

Vesting uses **model (a): vesting locks part of the regular balance**. A schedule
set with `set_vesting` records `total`, `claimed`, `start_ledger`, `cliff_ledger`
and `end_ledger` for an account. Tokens are minted into the account's regular
balance as usual; the schedule does not mint anything on its own.

`balance()` returns the full token balance, **including unvested tokens**. This is
intentional: SEP-41 has no notion of vesting, so wallets and explorers will display
the total balance.

The amount that is still locked at the current ledger is:

```
locked = total - vested_amount(now)
```

where `vested_amount(now)` is `0` before `cliff_ledger`, ramps linearly from
`start_ledger` to `end_ledger` between the cliff and the end, and equals `total`
from `end_ledger` onwards.

`transfer`, `transfer_from`, `burn` and `burn_from` enforce the lock: any call that
would leave the account with `balance - amount < locked` is rejected. In other
words, only vested tokens are spendable, and unvested tokens cannot be moved or
burned.

`vested_balance(account)` reports the vested amount consistent with this model: it
returns `vested_amount(now)` (capped at the account's `total`), i.e. the portion of
the balance that is unlocked and spendable at the current ledger. It does not
decrease over time; the locked portion shrinks as the schedule progresses.

### Transfer fee

A transfer fee is applied on `transfer`/`transfer_from`. The fee is deducted from
the transferred amount and does not affect the SEP-41 function signatures or event
layouts; the emitted `transfer` event reports the amount actually credited to the
recipient, and a second `transfer` event reports the fee credited to
`fee_recipient` (see the transfer event schema above).

### `set_vesting`

`set_vesting(admin, recipient, total, start_ledger, cliff_ledger, end_ledger, replace)`
configures a vesting schedule for `recipient`. The schedule is rejected with
`TokenError::InvalidVesting` unless all of the following hold:

- `total > 0`
- `start_ledger <= cliff_ledger`
- `cliff_ledger <= end_ledger`
- `start_ledger < end_ledger`

These rules guarantee that `vested_amount` never underflows `ledger - start_ledger`
or divides by a zero duration (`end_ledger - start_ledger`).

If `recipient` already has a schedule, `set_vesting` rejects the call with
`TokenError::VestingAlreadySet` unless `replace` is `true`. Replacing a schedule
**preserves the existing `claimed` progress**; only `total`, `start_ledger`,
`cliff_ledger` and `end_ledger` are overwritten.

A successful call emits the event `["vest_set", recipient]` with data
`(total, start_ledger, cliff_ledger, end_ledger)`.

## Error Codes

All fallible entrypoints return `Result<_, TokenError>` (or use
`panic_with_error!` where the SEP-41 interface requires a no-`Result` signature).
The discriminants below match `contracts/reward-token/error-codes.txt`.

| Variant | Code | Meaning |
| --- | --- | --- |
| `NotInitialized` | 1 | Contract has not been initialized yet |
| `AlreadyInitialized` | 2 | Contract has already been initialized |
| `InvalidAmount` | 3 | Amount is negative, zero where disallowed, or otherwise invalid |
| `InsufficientBalance` | 4 | Sender balance is lower than the requested amount |
| `InsufficientAllowance` | 5 | Spender allowance is lower than the requested amount |
| `AllowanceExpired` | 6 | Allowance expiration ledger is in the past |
| `Overflow` | 7 | Arithmetic overflow (e.g. fee calculation) |
| `InvalidVesting` | 8 | Vesting schedule parameters violate the validation rules above |
| `VestingAlreadySet` | 9 | A vesting schedule already exists and `replace` was `false` |
| `Unauthorized` | 10 | Caller is not the admin or the required address |

## Compliance test

`contracts/reward-token/src/test.rs` includes a compliance test that drives the
contract through `soroban_sdk::token::TokenClient`, exercising every SEP-41
function (`allowance`, `approve`, `balance`, `transfer`, `transfer_from`, `burn`,
`burn_from`, `decimals`, `name`, `symbol`, `total_supply`) and asserting the
emitted event topics and data match the SEP-41 layouts above. A property-style
test replays a random sequence of mint, transfer and burn operations and checks
that the sum of tracked balances equals `total_supply()` and that replaying the
emitted events reproduces the final balances exactly.
