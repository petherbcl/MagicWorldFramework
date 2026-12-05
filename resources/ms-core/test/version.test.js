"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const EXPECTED = "0.11.0";

// The four places that must always move together (CLAUDE.md "Version bumps").
test("package.json, api.version, docs/MS_CORE.md and types/core.d.ts all say the same version", () => {
  const pkg = JSON.parse(read("package.json")).version;
  const api = /version:\s*"([^"]+)"/.exec(read("server/core.js"))?.[1];
  const doc = /Vers[ãa]o\s+(\d+\.\d+\.\d+)/.exec(fs.readFileSync(path.join(root, "..", "..", "docs", "MS_CORE.md"), "utf8"))?.[1];
  const types = /ms-core\s+(\d+\.\d+\.\d+)/.exec(read("types/core.d.ts").split("\n")[0])?.[1];
  assert.deepEqual({ pkg, api, doc, types }, { pkg: EXPECTED, api: EXPECTED, doc: EXPECTED, types: EXPECTED });
});
