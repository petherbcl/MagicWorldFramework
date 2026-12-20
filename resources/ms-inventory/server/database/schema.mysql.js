"use strict";
// MySQL 8.0.19+ / MariaDB 10.6+ DDL, one statement per entry. No database is named or created here: ms-sql
// (its schema setting) creates it and every connection is bound to it. Idempotent like the PostgreSQL one.
// Requires ms-character's table (ms_characters) in the same database first (checked by the repository).
// Rules (docs/architecture-plan-ms-sql.md 3.3): indexes live inside CREATE TABLE (no CREATE INDEX IF NOT EXISTS);
// no literal DEFAULT on JSON (callers always pass the document). inventory_key uses a binary collation so the unique
// index compares exactly like PostgreSQL does.
const TS = "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)";
module.exports = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ms_inventories (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 inventory_key VARCHAR(96) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
 kind VARCHAR(16) NOT NULL,
 character_id BIGINT NULL,
 slots INT NOT NULL,
 max_weight INT NOT NULL,
 items JSON NOT NULL,
 equipment JSON NULL,
 area_id VARCHAR(64) NULL,
 virtual_world INT NULL,
 pos_x DOUBLE NULL,
 pos_y DOUBLE NULL,
 pos_z DOUBLE NULL,
 expires_at DATETIME(3) NULL,
 version INT NOT NULL DEFAULT 0,
 created_at ${TS},
 updated_at ${TS},
 UNIQUE KEY ms_inventories_key_unique (inventory_key),
 KEY ms_inventories_character (character_id),
 KEY ms_inventories_kind_expires (kind,expires_at),
 CONSTRAINT ms_inventories_character_fk FOREIGN KEY (character_id) REFERENCES ms_characters(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // The log has no foreign keys on purpose: it must outlive the inventories and characters it describes.
  `CREATE TABLE IF NOT EXISTS ms_inventory_log (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 action VARCHAR(32) NOT NULL,
 actor_user_id BIGINT NULL,
 actor_character_id BIGINT NULL,
 inventory_key VARCHAR(96) NOT NULL,
 target_key VARCHAR(96) NULL,
 item_name VARCHAR(64) NULL,
 item_count INT NULL,
 details JSON NOT NULL,
 KEY ms_inventory_log_at (at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
]);
