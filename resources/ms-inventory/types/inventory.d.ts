/**
 * ms-inventory server-only API: `Exports.get("ms-inventory", "Inventory")` (frozen view; resolve it lazily on every use so an
 * `ensure ms-inventory` reload never leaves a stale reference).
 *
 * Every member NEVER throws and never rejects: it returns `{ ok: true, ... }` or `{ ok: false, code }`. The codes are the service codes
 * below; the wire codes the page receives are not part of this API. An unexpected failure is `INTERNAL_ERROR` (logged by code only).
 * Hooks are synchronous (see `HookHandler`).
 *
 * Not part of this API, but documented here because they are the server -> client wire changes ratified by the user on 2026-12-09 (all sent as
 * JSON strings; the full contract is ui-src/src/contract.js and the README): `ms-inventory:offline { value: boolean }` (database unavailable,
 * read only, or back), `ms-inventory:received { name: ItemName, count: number }` (units another player gave while the page is open, no identity),
 * the page message `open {}` (the offline banner's retry, answered with a fresh `opened`), no message for a closed secondary (the page derives it
 * from a `result` with the wire code `CLOSED` of a move that touched it), and `ms-inventory:search:cancel { requestId }` also after an accept that
 * failed. New client -> server routes of STORY-04.12: `ms-inventory:container:open { reqId, slot, rev }` and `ms-inventory:drop { reqId, slot, count, rev }`;
 * `ms-inventory:points` also carries stash points.
 */

/** Item name: `^[a-z][a-z0-9_]{0,47}$`. */
export type ItemName = string;
/** Inventory key of a stored inventory: `stash:<id>`, `stash:<id>:char:<characterId>`, `container:<uuid>` or `drop:<uuid>`. */
export type InventoryKey = string;
/**
 * A `playerId` (number: the character that player is playing; the player must be in game and the inventory loaded) or the key of a
 * stash, container or drop. A `char:` key is not a valid target.
 */
export type Target = number | InventoryKey;
/** Grid slot (1..slots of the inventory) or one of the six gear slots of a player inventory (exact spelling). */
export type GearSlot = "Back" | "Face" | "Hand" | "Head" | "Neck" | "Outfit";
export type Slot = number | GearSlot;

/** Item metadata: a JSON object, at most 2048 bytes, depth 4, keys `^[A-Za-z0-9_]{1,32}$`; set only by the server and the API. */
export type Metadata = Record<string, unknown>;

/** Service codes. Wire codes (`OFFLINE`, `STALE`, `WEIGHT`, `CLOSED`, `BROKEN`) are never returned here. */
export type InventoryCode =
  | "NOT_READY" | "INVALID_INPUT" | "UNKNOWN_ITEM" | "UNKNOWN_INVENTORY" | "NO_SPACE" | "TOO_HEAVY" | "INSUFFICIENT_COUNT"
  | "SLOT_LOCKED" | "REVISION_CONFLICT" | "VETOED" | "ACCESS_DENIED" | "TOO_FAR" | "ITEM_NOT_USABLE" | "ITEM_BROKEN" | "COOLDOWN"
  | "CONTAINER_NESTING" | "DATABASE_UNAVAILABLE" | "RATE_LIMITED" | "SESSION_MISMATCH" | "INTERNAL_ERROR"
  | "WRONG_SLOT" | "BUSY" | "TARGET_GONE" | "NO_TARGET" | "AMBIGUOUS_TARGET" | "TARGET_CHANGED" | "ALREADY_SEARCHED"
  | "BEING_SEARCHED" | "DEAD";

export interface InventoryFailure { ok: false; code: InventoryCode }
export type InventoryResult<T = {}> = ({ ok: true } & T) | InventoryFailure;

export type ItemKind = "item" | "currency" | "gear" | "tool" | "mount" | "container";
export type ItemRarity = "common" | "uncommon" | "rare" | "legendary";

/** A validated item definition, as returned by `items()` and `getItem()` (deeply frozen). */
export interface ItemDefinition {
  readonly name: ItemName;
  readonly label: string;
  readonly description?: string;
  /** Grams, 0..1 000 000. */
  readonly weight: number;
  readonly stack: boolean;
  readonly kind: ItemKind;
  /** `^[a-z0-9_-]{1,64}\.(webp|png|svg)$`. */
  readonly image: string;
  readonly usable: boolean;
  readonly consume: number;
  readonly cooldownMs?: number;
  readonly useTimeMs?: number;
  readonly durability?: { readonly degradePerUse?: number; readonly decayMinutes?: number; readonly removeWhenBroken?: boolean };
  readonly keepOnDeath: boolean;
  readonly rarity?: ItemRarity;
  readonly native?: { readonly itemId: string; readonly slot?: GearSlot };
  readonly container?: { readonly slots: number; readonly maxWeight: number; readonly allow?: readonly ItemName[]; readonly deny?: readonly ItemName[] };
  readonly actions?: readonly { readonly id: string; readonly label: string }[];
  /** Gear only. */
  readonly hooded?: boolean;
}

/** An item definition as a resource registers it (plan 3.5): defaults are applied, unknown keys are rejected. */
export interface ItemDefinitionInput {
  name: ItemName;
  label: string;
  description?: string;
  weight: number;
  stack?: boolean;
  kind?: ItemKind;
  image?: string;
  usable?: boolean;
  consume?: number;
  cooldownMs?: number;
  useTimeMs?: number;
  durability?: { degradePerUse?: number; decayMinutes?: number; removeWhenBroken?: boolean };
  keepOnDeath?: boolean;
  rarity?: ItemRarity;
  native?: { itemId: string; slot?: GearSlot };
  container?: { slots: number; maxWeight: number; allow?: ItemName[]; deny?: ItemName[] };
  actions?: { id: string; label: string }[];
  hooded?: boolean;
}

/** A copy of a stored row. */
export interface SlotCopy { slot: Slot; name: ItemName; count: number; metadata: Metadata }

export type HookEvent = "move" | "create" | "remove" | "use" | "give" | "drop" | "open" | "equip";

/**
 * Limits when a hook is called; both given = both must match; each list holds 1..64 distinct entries. `items` is compared with the context's
 * `name`, `inventories` with its `key`, `from.key` and `to.key`. A hook that filters `items` is never called for an event with no item name
 * (`open`).
 */
export interface HookFilter { items?: ItemName[]; inventories?: InventoryKey[] }

/**
 * What a hook receives: a frozen deep copy, so it can neither change the request nor reach a service object. Which fields exist depends on the
 * event; `playerId` is present when a player's request caused it (a client move), absent for API calls. Item metadata is not included.
 *  - `create` / `remove` (API, starter kit, give, drop): `{ name, count, slot?, key }`
 *  - `move` / `equip` (a move between slots or inventories; `equip` when a gear slot is involved): `{ playerId?, name, count, from: { key, slot }, to: { key, slot } }`
 *  - `open`: `{ playerId, key }` (the secondary being opened, or the player's own key)
 *  - `use`: `{ playerId, name, count (the units it consumes), key, slot }`
 *  - `give`: `{ playerId, targetPlayerId, name, count, key, slot, from: { key, slot }, to: { key } }` (the receiver's slot is not chosen yet)
 *  - `drop`: `{ playerId, name, count, from, to }` (a player drop into a new `drop:<uuid>` inventory)
 */
export interface HookContext {
  readonly playerId?: number;
  /** `give` only: the player who would receive the units. */
  readonly targetPlayerId?: number;
  readonly name?: ItemName;
  readonly count?: number;
  readonly slot?: Slot;
  readonly key?: InventoryKey;
  readonly from?: { readonly key: InventoryKey; readonly slot: Slot };
  readonly to?: { readonly key: InventoryKey; readonly slot?: Slot };
}

/**
 * Must answer synchronously. Only an explicit `false` vetoes (the action fails with `VETOED` and nothing changes). A throw is a veto (one
 * throttled error line, never the message). A returned Promise (an `async` function) is a veto too: its answer would come after the change, so
 * hooks are never awaited. Hooks run in registration order; the first veto stops the chain. Calling a mutating member of this API from inside
 * a hook answers `BUSY`.
 */
export type HookHandler = (context: HookContext) => boolean | void;

/** Context of a use handler (STORY-04.07 calls it). */
export interface UseContext { name: ItemName; slot: number; metadata: Metadata; sessionId: string; characterId: string }
/**
 * Applies the effect of one use. Answer `true` if and only if the effect was applied; may be asynchronous.
 *
 * The cost (the consumed units, or the wear of one use) is PAID BEFORE the handler is called (SEC-01), with the slot locked; `context`
 * describes the item as it was before the payment. A refusal of the cost (veto hook, database down) means the handler is never called.
 * - `true` (at any time, also after the timeout): the cost stays paid.
 * - anything else (`false`, a non-boolean, a throw, a rejection) within 10 s: the use fails and the cost is given back in one step.
 * - no answer within 10 s: the player is told the use failed and the slot is unlocked, but the cost STAYS PAID; a later `true` keeps it,
 *   a later non-`true` answer gives it back only if that inventory is still loaded (otherwise it stays paid).
 * - the player disconnecting or the session ending does not cancel the call; the answer is settled by inventory key, without a message.
 * - on a resource stop of ms-inventory the cost stays paid and any later answer is ignored.
 * A refund the inventory refuses (database down, veto hook, no room) leaves the cost paid.
 *
 * Contract: the handler must be idempotent and apply its effect at most once; it must never apply its effect and then answer anything but
 * `true` (that would be an effect whose cost was refunded), and must not apply it after it answered. It must re-check its own state
 * (`sessionId` / `characterId`) after every await: player ids are reused.
 */
export type UseHandler = (playerId: number, context: UseContext) => boolean | Promise<boolean>;
export type ActionHandler = (playerId: number, context: UseContext) => boolean | Promise<boolean> | void;

/** ms-character House values, spelled exactly. */
export type House = "Unaffiliated" | "Gryffindor" | "Hufflepuff" | "Ravenclaw" | "Slytherin";

/** Stash definition (data/stashes.js and `registerStash`). Without `coords` a stash is reachable only through `openInventory`. */
export interface StashDefinition {
  /** Slug; for `registerStash` it must start with the resource slug and an underscore (`ms-housing` gives `ms_housing_`). */
  id: string;
  label: string;
  /** 1..100 */
  slots: number;
  /** Grams. */
  maxWeight: number;
  /** One inventory per character (`stash:<id>:char:<characterId>`) instead of a shared one (`stash:<id>`). */
  personal: boolean;
  coords?: { x: number; y: number; z: number; areaId: string; virtualWorld?: number };
  /** Centimetres, default 200. Only with `coords`. */
  radius?: number;
  /** Access by role, house or the `inventory.admin` permission: any one grants it. Unset lists leave the stash open to everyone. */
  roles?: string[];
  houses?: House[];
}

export interface Inventory {
  readonly version: string;
  /**
   * True once the service is wired and operational (definitions valid, starter kit checked, tables created) AND `Sql.isReady()` right now.
   * Registrations work before that.
   */
  isReady(): boolean;

  // ---- catalog and registrations: work whether or not the inventory is ready ----

  /** Every definition (the data file first, then registered ones). Frozen. */
  items(): InventoryResult<{ items: readonly ItemDefinition[] }>;
  /** `UNKNOWN_ITEM` when absent. */
  getItem(name: ItemName): InventoryResult<{ item: ItemDefinition }>;
  /**
   * Registers items for `resource` (a resource name `^[a-z0-9][a-z0-9_-]{0,47}$`). Every name must start with the resource slug and an
   * underscore (the name with "-" written as "_": resource "ms-shop" -> "ms_shop_scarf"), must be new, and every definition must be valid
   * (the image rule of plan 3.5 includes `.svg`); one bad definition registers none (`INVALID_INPUT`). 1..256 per call, 512 per resource.
   * `NOT_READY` when a gear, tool or mount needs the game catalog and it is unavailable. The items leave the catalog when `resource` stops;
   * their stored rows then stay in place as orphans.
   */
  registerItems(resource: string, definitions: ItemDefinitionInput[]): InventoryResult;
  /** One use handler per item (`INVALID_INPUT` when taken). Dropped when `resource` stops. The item need not exist yet. */
  registerUse(resource: string, name: ItemName, handler: UseHandler): InventoryResult;
  /** One handler per item and action id. Dropped when `resource` stops. */
  registerAction(resource: string, name: ItemName, actionId: string, handler: ActionHandler): InventoryResult;
  /**
   * Registers a stash (at most 256 per resource, id prefixed by the resource slug, no duplicates; `INVALID_INPUT` otherwise). It is removed when
   * `resource` stops; its stored inventory stays in the database. Like `registerItems` it works before the inventory is ready.
   */
  registerStash(resource: string, definition: StashDefinition): InventoryResult;
  /**
   * Opens the stash `key` (`stash:<id>`) for a player in game, without a distance check but with the access rules (`ACCESS_DENIED`; `DEAD`,
   * `SESSION_MISMATCH`, `UNKNOWN_INVENTORY`, `INVALID_INPUT` for any other key, `NOT_READY`). Replaces a secondary that is already open.
   */
  openInventory(playerId: number, key: InventoryKey): Promise<InventoryResult>;
  /** Registers a synchronous veto hook (at most 64 per resource); dropped when `resource` stops. Returns the hook id. */
  registerHook(resource: string, event: HookEvent, handler: HookHandler, filter?: HookFilter): InventoryResult<{ id: number }>;

  // ---- mutations (refused with NOT_READY, BUSY, VETOED, DATABASE_UNAVAILABLE, ... as the codes say) ----

  /**
   * Creates `count` units (weight and slots respected; `create` hook). `slot` forces one grid slot. `slots` lists the slots that changed.
   * A player target must be in game with its inventory loaded; a stored key is loaded on demand (`UNKNOWN_INVENTORY` when it does not exist).
   */
  addItem(target: Target, name: ItemName, count: number, metadata?: Metadata, slot?: number): Promise<InventoryResult<{ slots: number[] }>>;
  /** Removes `count` units (`remove` hook); `metadata` restricts to rows containing it, `slot` to one row. `INSUFFICIENT_COUNT` when fewer exist. */
  removeItem(target: Target, name: ItemName, count: number, metadata?: Metadata, slot?: number): Promise<InventoryResult>;
  /** Replaces the metadata of a single unit (metadata rules of plan 3.4). */
  setMetadata(target: Target, slot: Slot, metadata: Metadata): Promise<InventoryResult>;
  /** Sets the stored use-wear durability, an integer 0..100. */
  setDurability(target: Target, slot: Slot, value: number): Promise<InventoryResult>;

  // ---- reads ----

  /** `{ ok: true, canCarry: true }` when `count` units fit; otherwise the refusal (`NO_SPACE`, `TOO_HEAVY`, ...) as `{ ok: false, code }`. */
  canCarry(target: Target, name: ItemName, count: number, metadata?: Metadata): Promise<InventoryResult<{ canCarry: true }>>;
  /** Units of `name` (rows whose metadata contains `metadata`, when given). */
  count(target: Target, name: ItemName, metadata?: Metadata): Promise<InventoryResult<{ count: number }>>;
  /** Copies of the matching rows, ascending by slot. */
  search(target: Target, name: ItemName, metadata?: Metadata): Promise<InventoryResult<{ slots: SlotCopy[] }>>;
  /** A copy of the row at `slot`, or `null` when empty. */
  getSlot(target: Target, slot: Slot): Promise<InventoryResult<{ item: SlotCopy | null }>>;
  /** Synchronous: units of the `galleon` item in the player's inventory. */
  getGalleons(playerId: number): InventoryResult<{ amount: number }>;

  // ---- reserved to ms-character (STORY-04.05) ----

  /**
   * Called by ms-character 0.10.0 while it applies a character (lobby status `applying`), before `ms:characterReady`. The ms-core session must be live
   * and `Characters.confirmApplying(playerId, sessionId, characterId)` must be true (`getSelected` and `isPlaying` are still null and false at that
   * point), otherwise `SESSION_MISMATCH` and nothing is loaded. The input has exactly these three keys (`INVALID_INPUT` otherwise). Loads (or creates,
   * with the starter kit) `char:<characterId>` and resolves `rows`, the native mirror rows.
   * `NOT_READY` while the service is not ready; `DATABASE_UNAVAILABLE` when the inventory could not be read. Idempotent for the same session and
   * character. The player becomes active (catalog sent, `ms:inventoryReady`) on `ms:characterReady`, not here.
   */
  prepare(input: { playerId: number; sessionId: string; characterId: string }): Promise<InventoryResult<{ rows: readonly unknown[] }>>;
}
