/** ms-core `Points` export (since 0.11.0, client only): proximity points around the local player, ox_lib `lib.points` style. */
export interface PointCoords { x: number; y: number; z: number; }
export interface Point<Data = unknown> {
  readonly id: number;
  readonly coords: PointCoords;
  /** Radius in cm (up to 20000). */
  readonly distance: number;
  readonly resource: string;
  /** Only active while World.currentLevelName() is this level; null = any level. */
  readonly level: string | null;
  readonly data: Data | null;
  /** Inside the radius as of the last check. */
  readonly inside: boolean;
  /** Distance to the local player at the last check, null before the first one. */
  readonly currentDistance: number | null;
  /** The nearest point the player is inside. */
  readonly isClosest: boolean;
  /** Removes the point (no onExit). False when it was already gone. */
  remove(): boolean;
}
export interface PointOptions<Data = unknown> {
  /** The calling resource's name: its points are removed (without callbacks) when it stops. Required. */
  resource: string;
  coords: PointCoords;
  distance: number;
  level?: string | null;
  data?: Data;
  onEnter?(point: Point<Data>): void;
  onExit?(point: Point<Data>): void;
  /** Called on every check (250 ms) while inside: there is no per-frame client event in ArcaneMP. */
  nearby?(point: Point<Data>): void;
}
export interface Points {
  /** Throws TypeError on bad options and TOO_MANY_POINTS past 2048. Checks start with the first point and stop with the last. */
  add<Data = unknown>(options: PointOptions<Data>): Point<Data>;
  remove(pointOrId: Point | number): boolean;
  getClosest(): Point | null;
  count(): number;
}
