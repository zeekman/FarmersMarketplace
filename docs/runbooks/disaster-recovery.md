# Disaster Recovery Runbook

This runbook covers backup verification, encryption, retention, alerting, and point-in-time recovery (PITR) for the application database.

## RPO / RTO Targets

| Metric | Target | Notes |
| --- | --- | --- |
| RPO (Recovery Point Objective) | 24 hours (SQLite), 5 minutes (PostgreSQL with WAL archiving) | Nightly logical backups for SQLite; continuous WAL archiving for Postgres. |
| RTO (Recovery Time Objective) | 2 hours | Time to restore latest verified backup and resume service. |

## Backup Policy

- Backups are produced by `npm run backup` and scheduled by the nightly job (00:00 UTC).
- Backups are encrypted at rest before upload (AES-256-GCM via `BACKUP_ENCRYPTION_KEY`).
- Encrypted artifacts are uploaded to object storage (`BACKUP_S3_BUCKET`) with the following retention policy:
  - Daily: 7 days
  - Weekly: 4 weeks
  - Monthly: 12 months
- A weekly restore-verification job restores the latest backup into a throwaway database, runs migrations to confirm the schema version, and compares row counts on key tables against the source within tolerance.
- Any failure of the backup job or restore-verification job raises an admin alert.

## Restore Verification

1. Fetch the latest encrypted backup from object storage.
2. Decrypt using `BACKUP_ENCRYPTION_KEY`.
3. Restore into a throwaway database.
4. Run migrations (`npm run migrate`) and verify the expected schema version.
5. Compare row counts on key tables (`users`, `projects`, `tasks`, etc.) against the source within the configured tolerance.
6. Emit an admin alert on any mismatch or failure.

## SQLite Recovery

SQLite uses nightly logical backups (`.sqlite` snapshots).

### Restore Steps

1. Stop the application to prevent writes.
2. Download the latest encrypted backup from object storage.
3. Decrypt the artifact to a temporary file.
4. Replace the live database file with the restored snapshot (keep a copy of the current file for forensics).
5. Run `npm run migrate` to ensure the schema is current.
6. Start the application and verify health checks and key table row counts.

SQLite does not support WAL-based PITR; the RPO is bounded by the nightly backup interval.

## PostgreSQL PITR

PostgreSQL supports point-in-time recovery via continuous WAL archiving.

### Setup

1. Enable WAL archiving in `postgresql.conf`:
   ```
   wal_level = replica
   archive_mode = on
   archive_command = 'test ! -f /var/lib/postgresql/wal-archive/%f && cp %p /var/lib/postgresql/wal-archive/%f'
   ```
2. Take a base backup with `pg_basebackup`:
   ```
   pg_basebackup -D /var/lib/postgresql/base-backup -Ft -z -P -X stream
   ```
3. Upload base backups and WAL archives to object storage with the same retention policy as logical backups.
4. Schedule periodic base backups (e.g., daily) so WAL replay has a recent starting point.

### Restore Steps (PITR)

1. Stop the application and the PostgreSQL service.
2. Restore the most recent base backup into the data directory.
3. Create a `recovery.signal` file in the data directory and configure `restore_command` in `postgresql.conf`:
   ```
   restore_command = 'cp /var/lib/postgresql/wal-archive/%f %p'
   recovery_target_time = 'YYYY-MM-DD HH:MM:SS+00'
   ```
4. Start PostgreSQL; it will replay WAL up to the target time and promote.
5. Run `npm run migrate` to confirm the schema version.
6. Start the application and verify health checks and key table row counts.

## Alerting

Backup and restore-verification failures must create an admin alert. Ensure the alerting channel is configured and monitored so failures are actioned within the RTO window.
