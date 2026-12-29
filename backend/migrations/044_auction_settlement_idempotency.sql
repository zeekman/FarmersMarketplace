PRAGMA foreign_keys = OFF;

CREATE TABLE auctions_replacement (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id        INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  farmer_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_price       REAL NOT NULL CHECK(start_price > 0),
  reserve_price     REAL,
  min_increment     REAL NOT NULL DEFAULT 0,
  anti_snipe_minutes INTEGER NOT NULL DEFAULT 0 CHECK(anti_snipe_minutes >= 0),
  current_bid       REAL,
  highest_bidder_id INTEGER REFERENCES users(id),
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK(status IN ('open','settling','settled','active','closed','cancelled','ended','ended_no_sale')),
  ends_at           DATETIME NOT NULL,
  closed_at         DATETIME,
  winner_notified   INTEGER NOT NULL DEFAULT 0,
  winner_id         INTEGER REFERENCES users(id),
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO auctions_replacement (
  id, product_id, farmer_id, start_price, reserve_price, min_increment,
  current_bid, highest_bidder_id, status, ends_at, closed_at,
  winner_notified, winner_id, created_at
)
SELECT
  id, product_id, farmer_id, start_price, reserve_price, min_increment,
  current_bid, highest_bidder_id,
  CASE status
    WHEN 'active' THEN 'open'
    WHEN 'closed' THEN 'settled'
    WHEN 'ended' THEN 'settled'
    ELSE status
  END,
  ends_at, closed_at, winner_notified, winner_id, created_at
FROM auctions;

DROP TABLE auctions;
ALTER TABLE auctions_replacement RENAME TO auctions;

CREATE INDEX IF NOT EXISTS idx_auctions_status_ends_at ON auctions (status, ends_at);
CREATE INDEX IF NOT EXISTS idx_bids_auction_id ON bids (auction_id);

ALTER TABLE orders ADD COLUMN auction_id INTEGER REFERENCES auctions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_auction_id ON orders (auction_id);

PRAGMA foreign_keys = ON;
