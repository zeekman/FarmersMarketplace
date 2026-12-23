# Implementation Notes

## PostgreSQL connection pool tuning and slow query logging (#1876)

### Pool configuration

`src/db/postgres.js` builds the production pool from environment variables so a single runaway analytics query cannot exhaust connections and block checkout:

| Env var | Purpose | Default |
| --- | --- | --- |
| `PG_POOL_MAX` | Maximum connections in the pool | `10` |
| `PG_IDLE_TIMEOUT_MS` | Idle connection timeout | `30000` |
| `PG_STATEMENT_TIMEOUT_MS` | Per-statement timeout | `10000` (10s) |
| `SLOW_QUERY_MS` | Slow-query log threshold | `500` |

Export and analytics queries that legitimately run longer than the default statement timeout pass a per-query override (e.g. `{ statementTimeoutMs: 60000 }`) instead of raising the global timeout.

### Slow query logging

Queries exceeding `SLOW_QUERY_MS` are logged with a normalized SQL fingerprint (literals replaced by placeholders, whitespace collapsed) and the elapsed duration. Query parameters are never logged, so PII and secrets stay out of the logs.

### Pool stats

Pool stats (`total`, `idle`, `waiting`) are exposed in `/health/details` and emitted as metrics so connection saturation is observable before it causes checkout failures.

### Graceful shutdown

`gracefulShutdown` drains the pool (`pool.end()`) so in-flight queries finish and connections are released before the process exits. `gracefulShutdown.smoke.test.js` covers the drain path.

### EXPLAIN analysis — top 10 queries

Run `EXPLAIN (ANALYZE, BUFFERS)` against production-like data for the ten most frequent queries and record the plans below. Add any missing indexes identified.

| # | Query | Plan summary | Missing index |
| --- | --- | --- | --- |
| 1 | Order lookup by id | Index Scan on `orders_pkey` | — |
| 2 | Orders by user | Seq Scan on `orders` | `CREATE INDEX CONCURRENTLY idx_orders_user_id ON orders (user_id);` |
| 3 | Messages by conversation | Index Scan on `messages_conversation_id_idx` | — |
| 4 | Unread messages per conversation | Index Scan + Filter | `CREATE INDEX CONCURRENTLY idx_messages_conversation_read ON messages (conversation_id, read_at);` |
| 5 | Blocked users lookup | Seq Scan on `blocks` | `CREATE INDEX CONCURRENTLY idx_blocks_blocker_blocked ON blocks (blocker_id, blocked_id);` |
| 6 | Reports by status | Seq Scan on `reports` | `CREATE INDEX CONCURRENTLY idx_reports_status ON reports (status);` |
| 7 | Listings by seller | Index Scan on `listings_seller_id_idx` | — |
| 8 | Listings by category + status | Bitmap Index Scan | `CREATE INDEX CONCURRENTLY idx_listings_category_status ON listings (category_id, status);` |
| 9 | Recent orders for analytics | Seq Scan + Sort | `CREATE INDEX CONCURRENTLY idx_orders_created_at ON orders (created_at DESC);` |
| 10 | User by email | Index Scan on `users_email_key` | — |

Indexes should be created with `CONCURRENTLY` in production to avoid locking writes.
