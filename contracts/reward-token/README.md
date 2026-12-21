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

### Events

Events follow the SEP-41 topic/data layouts exactly:

- `["transfer", from, to]` with data `amount`
- `["approve", from, spender]` with data `(amount, expiration_ledger)`
- `["mint", admin, to]` with data `amount`
- `["burn", from]` with data `amount`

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
recipient.

## Compliance test

`contracts/reward-token/src/test.rs` includes a compliance test that drives the
contract through `soroban_sdk::token::TokenClient`, exercising every SEP-41
function (`allowance`, `approve`, `balance`, `transfer`, `transfer_from`, `burn`,
`burn_from`, `decimals`, `name`, `symbol`) and asserting the emitted event topics
and data match the SEP-41 layouts above.
