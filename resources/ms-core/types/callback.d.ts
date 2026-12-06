/**
 * ms-core `Callback` export (since 0.11.0): request/response between a client and the server, ox_lib `lib.callback` style.
 * `Exports.get("ms-core", "Callback")` on both sides. Names are "<resource>:<name>" (the prefix is the owning resource: its
 * handlers are dropped when it stops). Arguments and results must be JSON, 16384 characters at most.
 */
export type CallbackName = `${string}:${string}`;
/** Who may call a server handler: in game with a character (default), a ready session, or any connected player. */
export type CallbackAccess = "inGame" | "ready" | "any";
/**
 * Error.code of a rejected await. Server answers: RATE_LIMITED, INVALID, NOT_FOUND, NOT_ALLOWED, HANDLER_ERROR, INVALID_RESPONSE.
 * Local: TIMEOUT (10 s), TOO_MANY_PENDING, STOPPED, PLAYER_NOT_FOUND / PLAYER_LEFT (server -> client), FAILED.
 */
export type CallbackError = "RATE_LIMITED" | "INVALID" | "NOT_FOUND" | "NOT_ALLOWED" | "HANDLER_ERROR" | "INVALID_RESPONSE"
  | "TIMEOUT" | "TOO_MANY_PENDING" | "STOPPED" | "PLAYER_NOT_FOUND" | "PLAYER_LEFT" | "FAILED";

export interface ServerCallback {
  /**
   * Answers clients' Callback.await(name, ...args). The handler gets the caller's playerId first; client arguments are requests,
   * never trusted. Returns a function that removes this registration. Throws ALREADY_REGISTERED for a taken name.
   */
  register(name: CallbackName, handler: (playerId: number, ...args: any[]) => unknown, options?: { access?: CallbackAccess }): () => void;
  unregister(name: CallbackName): boolean;
  isRegistered(name: CallbackName): boolean;
  /** Asks one player's client to run its handler; resolves with the client's (untrusted) result. Per player at most 32 waiting. */
  await<T = unknown>(name: CallbackName, playerId: number, ...args: unknown[]): Promise<T>;
}

export interface ClientCallback {
  /** Answers the server's Callback.await(name, playerId, ...args). Returns a function that removes this registration. */
  register(name: CallbackName, handler: (...args: any[]) => unknown): () => void;
  unregister(name: CallbackName): boolean;
  isRegistered(name: CallbackName): boolean;
  /** Asks the server's handler; at most 64 waiting at once. */
  await<T = unknown>(name: CallbackName, ...args: unknown[]): Promise<T>;
}
