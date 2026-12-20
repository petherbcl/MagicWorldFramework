"use strict";
// PostgreSQL DDL, one statement per entry (ms-sql runs a single statement per call).
// No schema is named or created here: ms-sql (its schema setting) creates it and sets the search_path of every
// connection, so every name is unqualified. Idempotent: creates missing objects and leaves existing tables and
// data untouched. Requires ms-character's table (ms_characters) in the same schema first (checked by the repository).
// Plan: docs/architecture-plan-ms-inventory.md 3.1 and 3.2.
module.exports = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ms_inventories (
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 inventory_key VARCHAR(96) NOT NULL,
 kind VARCHAR(16) NOT NULL,
 character_id BIGINT NULL REFERENCES ms_characters(id) ON DELETE CASCADE,
 slots INTEGER NOT NULL,
 max_weight INTEGER NOT NULL,
 items JSONB NOT NULL,
 equipment JSONB NULL,
 area_id VARCHAR(64) NULL,
 virtual_world INTEGER NULL,
 pos_x DOUBLE PRECISION NULL,
 pos_y DOUBLE PRECISION NULL,
 pos_z DOUBLE PRECISION NULL,
 expires_at TIMESTAMPTZ NULL,
 version INTEGER NOT NULL DEFAULT 0,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS ms_inventories_key_unique ON ms_inventories(inventory_key)",
  "CREATE INDEX IF NOT EXISTS ms_inventories_character ON ms_inventories(character_id)",
  // Drop load at startup and expiry purge.
  "CREATE INDEX IF NOT EXISTS ms_inventories_kind_expires ON ms_inventories(kind, expires_at)",
  // The log has no foreign keys on purpose: it must outlive the inventories and characters it describes.
  `CREATE TABLE IF NOT EXISTS ms_inventory_log (
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 at TIMESTAMPTZ NOT NULL DEFAULT now(),
 action VARCHAR(32) NOT NULL,
 actor_user_id BIGINT NULL,
 actor_character_id BIGINT NULL,
 inventory_key VARCHAR(96) NOT NULL,
 target_key VARCHAR(96) NULL,
 item_name VARCHAR(64) NULL,
 item_count INTEGER NULL,
 details JSONB NOT NULL
)`,
  "CREATE INDEX IF NOT EXISTS ms_inventory_log_at ON ms_inventory_log(at)",
]);
