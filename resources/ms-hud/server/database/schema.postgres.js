"use strict";
// PostgreSQL DDL, one statement per entry (ms-sql runs a single statement per call).
// No schema is named or created here: ms-sql (its configured schema) creates it and sets the search_path of every
// connection, so every name is unqualified. Idempotent: creates missing objects and leaves existing tables and
// data untouched. Requires ms-core's tables (ms_users) in the same schema first.
// The primary key user_id is the only access path (load and save are by account): no secondary index.
module.exports = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ms_hud_preferences (
 user_id BIGINT PRIMARY KEY REFERENCES ms_users(id),
 layout JSONB NOT NULL,layout_version INTEGER NOT NULL DEFAULT 1,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
]);
