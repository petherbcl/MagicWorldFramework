// The keys that leave the inventory (STORY-07.09; handoff 6, ruling 4.13-8). With the view focused `Key.bind` does not fire, so closing is
// the page's job, on `event.key` only (the physical code arrives empty in this CEF). Pure module.
// Whatever handles a key of its own (carry, drag, menu, dialog, consent card) stops it before it reaches the window listener.

const NUMPAD = /^(?:numpad|num)([0-9])$/;
const NOT_TEXT = new Set(["range", "button", "submit", "reset", "checkbox", "radio"]);

export function isTextField(element) {
  if (!element) return false;
  if (element.isContentEditable || element.tagName === "TEXTAREA") return true;
  return element.tagName === "INPUT" && !NOT_TEXT.has(element.type);
}

// `openKey` is the Key.bind name of the catalog ("i", "f6", "numpad1"). A numpad key reports its digit as `event.key`.
export function isOpenKey(key, openKey) {
  if (typeof key !== "string" || !openKey) return false;
  const numpad = NUMPAD.exec(openKey);
  return numpad ? key === numpad[1] : key.toLowerCase() === openKey.toLowerCase();
}

// What a keydown closes: "dialog" or "menu" (Escape, top level only), "inventory" (Escape with nothing above it, or the open key outside a
// text field), or null.
export function closeKeyAction(event, { openKey, dialog = false, menu = false }) {
  if (event.defaultPrevented || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === "Escape") return dialog ? "dialog" : menu ? "menu" : "inventory";
  return isOpenKey(event.key, openKey) && !isTextField(event.target) ? "inventory" : null;
}
