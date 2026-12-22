-- Migration: 003_farm_location
-- Description: Add farm location fields to users table

ALTER TABLE users ADD COLUMN IF NOT EXISTS latitude REAL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS longitude REAL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS farm_address TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_radius_km REAL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_zone JSONB;

-- Spatial index for distance-based farmer discovery (PostGIS when available)
CREATE INDEX IF NOT EXISTS idx_users_latitude_longitude ON users (latitude, longitude);
