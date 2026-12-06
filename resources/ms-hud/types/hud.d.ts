/** ms-hud 0.3.0 server-only API: `Exports.get("ms-hud", "Hud")` (frozen view, resolve it lazily on every use). */
export type PublicId = string;
export type NotifyType = "info" | "success" | "warning" | "error";
/** Widgets a resource may hide. `health` and `toasts` are never hideable (`WIDGET_LOCKED`). */
export type HideableWidget = "identity" | "clock" | "money";

export interface NotifyInput {
  type: NotifyType;
  /** 1..48 chars after NFC and trim; no control, bidi or zero-width characters. */
  title?: string;
  /** 1..240 chars after NFC and trim; no control, bidi or zero-width characters. */
  text: string;
  /** Integer 1000..30000 ms. Default by type: info 5000, success 4000, warning 7000, error 10000. */
  durationMs?: number;
}
export interface HudCallOptions {
  /** Decimal string of the player's ms-core session: the call fails with `SESSION_MISMATCH` when it differs (guards a reused playerId). */
  sessionId?: PublicId;
}

export type HudOk = { ok: true };
export type HudFailure<Code extends string> = { ok: false; code: Code };
/** Never thrown: every call returns `{ ok: true }` or `{ ok: false, code }`. `INTERNAL_ERROR` is an unexpected failure (logged by code). */
export type HudResult<Code extends string> = HudOk | HudFailure<Code | "INTERNAL_ERROR">;

export type NotifyCode = "INVALID_PLAYER" | "INVALID_INPUT" | "INVALID_TYPE" | "INVALID_TITLE" | "INVALID_TEXT" | "INVALID_DURATION" |
  "NOT_READY" | "NO_HUD" | "SESSION_MISMATCH" | "RATE_LIMITED" | "QUEUE_FULL";
export type SetMoneyCode = "INVALID_PLAYER" | "INVALID_AMOUNT" | "NOT_READY" | "NO_HUD" | "SESSION_MISMATCH";
/** `INVALID_INPUT` is also returned when `hidden` is not a boolean. */
export type SetWidgetHiddenCode = "INVALID_PLAYER" | "INVALID_WIDGET" | "WIDGET_LOCKED" | "INVALID_OWNER" | "INVALID_INPUT" | "NOT_READY" | "NO_HUD" | "SESSION_MISMATCH";

export type GetMoneyCode = "INVALID_PLAYER" | "NOT_READY" | "NO_HUD" | "SESSION_MISMATCH";
export type SetHiddenCode = "INVALID_PLAYER" | "INVALID_OWNER" | "INVALID_INPUT" | "NOT_READY" | "NO_HUD" | "SESSION_MISMATCH";

export interface Hud {
  readonly version: string;
  /** True once started, with a valid configuration and a ready database. */
  isReady(): boolean;
  /** Shows a toast. Unknown keys in `input` are rejected. Rate limited per target player (the error type has its own bucket). */
  notify(playerId: number, input: NotifyInput, options?: HudCallOptions): HudResult<NotifyCode>;
  /** `amount`: integer 0..999999999, or `null` to hide the widget. Coalesced to one send per 250 ms (latest value wins). */
  setMoney(playerId: number, amount: number | null, options?: HudCallOptions): HudResult<SetMoneyCode>;
  /** Last amount given to `setMoney` for the player's live session (`null` when none or hidden). Never throws; no economy table behind it. */
  getMoney(playerId: number, options?: HudCallOptions): HudOk & { amount: number | null } | HudFailure<GetMoneyCode | "INTERNAL_ERROR">;
  /**
   * Hides a widget while any `owner` (1-64 chars of `A-Za-z0-9:_.-`, at most 16 per widget) holds it; `hidden: false` releases that owner.
   * Owners are cleared with the session.
   */
  setWidgetHidden(playerId: number, widget: HideableWidget, owner: string, hidden: boolean, options?: HudCallOptions): HudResult<SetWidgetHiddenCode>;
  /**
   * Hides (`true`) or shows (`false`) the WHOLE HUD for a player on behalf of `owner` (same owner rules as setWidgetHidden). The HUD is back
   * when the last owner releases it. Independent of the player's own hide key; not persisted, cleared with the session. The client also
   * hides it by itself while a game menu holds the controls.
   */
  setHidden(playerId: number, owner: string, hidden: boolean, options?: HudCallOptions): HudResult<SetHiddenCode>;
}

/** ms:hudReady payload (emitted after the client acknowledged the HUD): same shape as ms:characterReady. */
export interface HudReady { playerId: number; sessionId: PublicId; userId: PublicId; characterId: PublicId; }
