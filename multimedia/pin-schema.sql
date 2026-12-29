-- R05 candidate. No data migration is performed by this file.
CREATE TABLE IF NOT EXISTS media_sector_pins (
 sector TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL, marker TEXT NOT NULL UNIQUE,
 rollback_cipher TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN(0,1)), migrated INTEGER NOT NULL DEFAULT 0 CHECK(migrated IN(0,1)), updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS media_pin_sessions (
 token_hash TEXT PRIMARY KEY, sector TEXT NOT NULL REFERENCES media_sector_pins(sector),
 revision INTEGER NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS media_pin_session_expiry ON media_pin_sessions(expires_at);
CREATE TABLE IF NOT EXISTS media_pin_attempts (
 scope TEXT NOT NULL, bucket INTEGER NOT NULL, attempts INTEGER NOT NULL CHECK(attempts>=0),
 PRIMARY KEY(scope,bucket)
);
