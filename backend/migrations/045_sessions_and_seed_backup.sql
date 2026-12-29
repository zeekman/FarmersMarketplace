-- Session metadata for GET /api/auth/sessions (#1903) and seed-phrase backup status (#1907).
ALTER TABLE refresh_tokens ADD COLUMN user_agent TEXT;
ALTER TABLE refresh_tokens ADD COLUMN ip_prefix TEXT;
ALTER TABLE users ADD COLUMN seed_backup_confirmed_at TIMESTAMP;
