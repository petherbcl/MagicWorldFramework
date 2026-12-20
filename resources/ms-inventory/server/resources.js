"use strict";

// Resource names as the registries of ms-inventory see them (STORY-04.03). A resource that registers items, hooks, use handlers or actions
// is named by a string argument: the export has no caller identity, so the name is a claim made by trusted server code, validated for shape only.

const RESOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const isResourceName = value => typeof value === "string" && RESOURCE_PATTERN.test(value);

// Plan P11 prefix: the resource name with "-" written as "_" (item names have no hyphen), for example "ms-shop" -> "ms_shop", so its items are
// "ms_shop_<something>". A name whose slug does not start with a letter can never form a valid item name, so it registers no item.
const resourceSlug = resource => resource.replace(/-/g, "_");

module.exports = Object.freeze({ RESOURCE_PATTERN, isResourceName, resourceSlug });
