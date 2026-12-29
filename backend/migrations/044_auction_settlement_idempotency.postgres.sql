ALTER TABLE auctions ADD COLUMN IF NOT EXISTS anti_snipe_minutes INTEGER NOT NULL DEFAULT 0
  CHECK (anti_snipe_minutes >= 0);

ALTER TABLE auctions DROP CONSTRAINT IF EXISTS auctions_status_check;
UPDATE auctions
SET status = CASE status
  WHEN 'active' THEN 'open'
  WHEN 'closed' THEN 'settled'
  WHEN 'ended' THEN 'settled'
  ELSE status
END;
ALTER TABLE auctions ADD CONSTRAINT auctions_status_check
  CHECK (status IN ('open','settling','settled','active','closed','cancelled','ended','ended_no_sale'));

ALTER TABLE orders ADD COLUMN IF NOT EXISTS auction_id INTEGER REFERENCES auctions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_auction_id ON orders (auction_id);
