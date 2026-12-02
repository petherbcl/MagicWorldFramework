"use strict";
// MySQL 8.0.19+ / MariaDB 10.6+ DDL, one statement per entry. No database is named or created here: ms-sql
// (its configured schema) creates it and every connection is bound to it. Idempotent like the PostgreSQL one.
// Requires ms-core's tables (ms_users) in the same database first.
// Rules (docs/architecture-plan-ms-sql.md 3.3): constraints live inside CREATE TABLE; no literal DEFAULT on JSON
// (callers always pass the layout).
const TS = "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)";
module.exports = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ms_hud_preferences (
 user_id BIGINT NOT NULL PRIMARY KEY,
 layout JSON NOT NULL,layout_version INT NOT NULL DEFAULT 1,
 created_at ${TS},updated_at ${TS},
 CONSTRAINT ms_hud_preferences_user_fk FOREIGN KEY (user_id) REFERENCES ms_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
]);
