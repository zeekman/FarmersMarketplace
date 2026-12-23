# Escrow Contract Upgrade Runbook

This runbook describes how to upgrade the escrow contract from v1 to v2 and migrate existing escrow storage in batches. It covers both testnet and mainnet procedures.

## Overview

The escrow contract exposes:

- `upgrade(new_wasm_hash)` — installs a new WASM hash for the contract instance.
- `migrate_preview(ids)` — dry-run migration for a batch of escrow IDs; returns the planned changes without writing state.
- `migrate(ids)` — migrates a batch of escrow IDs. `MAX_BATCH_MIGRATION = 20`; larger batches must be split.
- `version()` — returns the contract version (`CONTRACT_VERSION = 2` after upgrade).

`migrate` is idempotent: re-running it over already-migrated IDs does not change state and does not emit duplicate events.

## Prerequisites

- `stellar` CLI installed and configured for the target network.
- Access to the deployer/upgrade key for the escrow contract (or a multisig proposal flow, if applicable).
- The new WASM artifact built and its hash recorded.
- The contract ID for the target network (see the relevant `contracts/deploy.<network>.toml`).
- A list of escrow IDs to migrate (exported from the indexer or storage snapshot).

## Configuration files

Network-specific deployment configuration lives in:

- `contracts/deploy.testnet.toml`
- `contracts/deploy.mainnet.toml`

Each file records the escrow contract ID, the admin address, and the expected WASM hash for the deployed version. Confirm the values in the file match the network you are operating on before running any command.

## Verifying the installed WASM hash

Use the hash-check script to confirm that the on-chain WASM hash matches the expected hash in the deploy config:

```bash
cd contracts
./scripts/check-wasm-hashes.sh testnet
```

or for mainnet:

```bash
cd contracts
./scripts/check-wasm-hashes.sh mainnet
```

The script compares the hash of the installed contract WASM against the hash recorded in `deploy.<network>.toml` and exits non-zero on mismatch. Run it:

1. **Before** the upgrade, to confirm the current v1 hash is what you expect.
2. **After** `upgrade`, to confirm the new v2 hash is installed.

## Testnet procedure

1. **Build and record the new WASM hash.**

   ```bash
   cargo build --release --target wasm32-unknown-unknown -p escrow
   stellar contract upload \
     --wasm target/wasm32-unknown-unknown/release/escrow.wasm \
     --network testnet \
     --source <deployer-key>
   ```

   Record the returned WASM hash and update `contracts/deploy.testnet.toml` with it.

2. **Confirm the current state.**

   ```bash
   cd contracts
   ./scripts/check-wasm-hashes.sh testnet
   stellar contract invoke \
     --id <ESCROW_CONTRACT_ID> \
     --network testnet \
     --source <deployer-key> \
     -- version
   ```

   Expect `1` before the upgrade.

3. **Run the upgrade.**

   ```bash
   stellar contract invoke \
     --id <ESCROW_CONTRACT_ID> \
     --network testnet \
     --source <deployer-key> \
     -- upgrade \
     --new_wasm_hash <NEW_WASM_HASH>
   ```

4. **Verify the new hash and version.**

   ```bash
   cd contracts
   ./scripts/check-wasm-hashes.sh testnet
   stellar contract invoke \
     --id <ESCROW_CONTRACT_ID> \
     --network testnet \
     --source <deployer-key> \
     -- version
   ```

   Expect `2`.

5. **Preview the migration.**

   Split the escrow IDs into batches of at most 20 (`MAX_BATCH_MIGRATION`). For each batch, run `migrate_preview`:

   ```bash
   stellar contract invoke \
     --id <ESCROW_CONTRACT_ID> \
     --network testnet \
     --source <deployer-key> \
     -- migrate_preview \
     --ids '[1,2,3]'
   ```

   Review the output for unexpected changes before proceeding.

6. **Run the migration in batches.**

   For each batch of up to 20 IDs:

   ```bash
   stellar contract invoke \
     --id <ESCROW_CONTRACT_ID> \
     --network testnet \
     --source <deployer-key> \
     -- migrate \
     --ids '[1,2,3]'
   ```

   Repeat until all IDs are migrated. Batches can be re-run safely; `migrate` is idempotent and will not emit duplicate events for already-migrated IDs.

7. **Spot-check escrows.**

   Read back a sample of escrows in each status (created, funded, released, refunded, disputed, etc.) and confirm all fields are preserved.

## Mainnet procedure

The mainnet procedure mirrors testnet, with the following differences:

1. **Complete and verify the full testnet run first.** Do not proceed to mainnet until the testnet upgrade and migration have been validated end to end.

2. **Use the mainnet config and network flag.**

   ```bash
   cd contracts
   ./scripts/check-wasm-hashes.sh mainnet
   ```

   Confirm the contract ID and expected hash in `contracts/deploy.mainnet.toml`.

3. **Upload the WASM to mainnet** using the mainnet deployer key (or multisig flow), and update `contracts/deploy.mainnet.toml` with the new hash.

4. **Confirm the pre-upgrade state** with `check-wasm-hashes.sh mainnet` and `version` (expect `1`).

5. **Run `upgrade`** with the new WASM hash.

6. **Verify** with `check-wasm-hashes.sh mainnet` and `version` (expect `2`).

7. **Preview and migrate in batches of at most 20 IDs**, exactly as in the testnet procedure, using `--network mainnet`. Run `migrate_preview` on each batch first, then `migrate`.

8. **Spot-check escrows** across all statuses and confirm fields are preserved.

## Rollback

If the upgrade or migration must be reverted:

1. Upload the previous (v1) WASM and record its hash.
2. Call `upgrade` with the v1 hash.
3. Run `check-wasm-hashes.sh <network>` to confirm the v1 hash is installed.
4. Call `version` to confirm the contract reports `1`.

Note that `migrate` is idempotent and forward-only; reverting the WASM does not undo migrated storage. Coordinate with the team before rolling back after a partial migration.

## Troubleshooting

- **`check-wasm-hashes.sh` fails after upgrade:** the installed hash does not match `deploy.<network>.toml`. Re-run `upgrade` with the correct hash and re-check.
- **`migrate` rejects the batch:** the batch exceeds `MAX_BATCH_MIGRATION = 20`. Split the IDs into smaller batches.
- **`version()` still returns `1` after upgrade:** confirm the `upgrade` transaction succeeded and that you are querying the correct contract ID for the network.
- **Duplicate events observed:** `migrate` is idempotent; re-running over the same IDs should not emit new events. If duplicates appear, stop and investigate before continuing.