/** ms-core `Commands` export (since 0.11.0, server only): chat commands with typed parameters, ox_lib `lib.addCommand` style. */
export type CommandParamType = "string" | "number" | "integer" | "playerId" | "userId" | "longString";
export interface CommandParam {
  /** `[A-Za-z][A-Za-z0-9_]{0,31}`, the key in the handler's `args`. */
  name: string;
  /**
   * string: one word (default). number / integer: decimal. playerId: a connected player's network id, or "me".
   * userId: a registration ID ("123", a decimal string). longString: the rest of the line (last param only).
   */
  type?: CommandParamType;
  /** Optional params come after the required ones; a missing one is null. */
  optional?: boolean;
  help?: string;
}
export interface CommandOptions {
  /** The calling resource's name: its commands are removed when it stops. Required. */
  resource: string;
  help?: string;
  params?: CommandParam[];
  /** inGame (default): with a character in game. ready: an approved, ready session. any: any connected player. */
  access?: "inGame" | "ready" | "any";
  /** A permission from ms-core's rolePermissions (Core.Users.hasPermission). Without it the command stays completely silent. */
  permission?: string;
}
export interface CommandInfo { names: string[]; resource: string; help: string; access: string; permission: string | null; params: Required<CommandParam>[]; usage: string; }
export interface Commands {
  /**
   * Registers one command and its aliases (1-8 names of `[a-z0-9_-]{1,32}`, case-insensitive). Throws TypeError on bad input,
   * ALREADY_REGISTERED for a taken name and RESERVED for ms-core's own (id, registo). Returns a function that removes it.
   * Wrong arguments answer "Uso: /name <param> [optional]"; a handler error is logged and answered with a generic line.
   */
  add(names: string | string[], options: CommandOptions, handler: (playerId: number, args: Record<string, unknown>, raw: string) => unknown): () => void;
  remove(name: string): boolean;
  has(name: string): boolean;
  list(): CommandInfo[];
}
