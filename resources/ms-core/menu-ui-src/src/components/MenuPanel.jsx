import { useEffect, useRef } from "react";
import AvatarHole from "./AvatarHole.jsx";
import MenuHeader from "./MenuHeader.jsx";

// DOM order = visual order: the info column (left) comes before the hole (right).
// The panel has NO background: its fill comes from the hole's spread shadow (see menu-panel.css). `.menu-body` holds
// the hole and must not create a stacking context. `info` is the InfoColumn (it renders `.menu-info` itself); `footer` holds the footer children.
export default function MenuPanel({ closing, closeRequested, busy, onClose, info, footer }) {
  const titleRef = useRef(null);

  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true });
  }, []);

  // ESC by keydown on the layout-independent key name. Ignored while a hand-off is in progress; Close (X) is not.
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented) return;
      event.preventDefault();
      if (busy) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  return (
    <div className={closing ? "menu-stage is-closing" : "menu-stage"}>
      <main className="menu-panel" role="dialog" aria-modal="true" aria-labelledby="menu-title">
        <MenuHeader titleRef={titleRef} onClose={onClose} />
        <div className="menu-body">
          {info}
          <AvatarHole hidden={closing || closeRequested} />
        </div>
        <footer className="menu-footer">{footer}</footer>
      </main>
    </div>
  );
}
