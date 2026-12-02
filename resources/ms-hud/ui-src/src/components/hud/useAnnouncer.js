import { useCallback, useEffect, useRef, useState } from "react";

// Text of a persistent live region (role="status"). `say(msg)` empties the region and writes the message ~50 ms later,
// so a screen reader also reads a repetition of the same sentence (handoff 4.7, mockup `sayToggle`). While `hidden`
// the region never receives text and is emptied at once (U22).
export const ANNOUNCE_DELAY_MS = 50;

export function useAnnouncer(hidden) {
  const [text, setText] = useState("");
  const timer = useRef(0);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    setText("");
  }, []);
  const say = useCallback(message => {
    clearTimeout(timer.current);
    setText("");
    if (hiddenRef.current || typeof message !== "string" || message === "") return;
    timer.current = setTimeout(() => {
      if (!hiddenRef.current) setText(message);
    }, ANNOUNCE_DELAY_MS);
  }, []);

  useEffect(() => {
    if (hidden) clear();
  }, [hidden, clear]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return { text, say, clear };
}
