// Shared constants of the HUD widgets (TASK-13). The edit layer (TASK-15) can reuse them.
import { WIDGET_IDS } from "../../lib/layout.mjs";

// Names shown in the editor and on the widget (`data-name`), pt-PT, from the mockup (hud-common.js WIDGETS).
export const WIDGET_NAMES = Object.freeze({
  identity: "Identidade",
  health: "Vida",
  clock: "Relógio",
  money: "Dinheiro",
  toasts: "Notificações",
});

// Entry stagger order (the CSS `--i` of each widget follows WIDGET_IDS).
export const WIDGET_ORDER = WIDGET_IDS;
