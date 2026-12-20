import { useEffect, useState } from "react";

// Footer shortcut list (handoff 4.15): the mouse set or the keyboard set, depending on the last device the player used.
//
// Key labels. The only configurable key is the open key: its label comes from the `ms-inventory:catalog` payload (`openKeyLabel`, the
// client script's Key.getLabel(openKey), ruling 2 / OP-2) and is shown exactly as received ("I", "Numpad 1", "Left Shift"): never reduced to
// one character, never replaced by a constant of the page (without a label the entry is simply left out). The other keys are fixed keys
// of the page (it reads event.key) and carry their pt-PT names below; `labels` can override any of them (a game label can also be several
// words), and every label is a nowrap chip that grows with its text, so a long label is never cut off.
export const SHORTCUT_LABELS = Object.freeze({
  close: "Esc",
  split: "Shift",
  other: "Ctrl",
  arrows: "Setas",
  tab: "Tab",
  enter: "Enter",
  space: "Espaço",
});

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);

// "mouse" until the first key press, "keyboard" until the next pointer press (handoff 6). A modifier alone does not count: Shift or Ctrl
// held during a mouse drag must not flip the list.
export function useInputModality() {
  const [modality, setModality] = useState("mouse");
  useEffect(() => {
    const toMouse = () => setModality("mouse");
    const toKeyboard = event => { if (!MODIFIER_KEYS.has(event.key)) setModality("keyboard"); };
    document.addEventListener("pointerdown", toMouse, true);
    document.addEventListener("keydown", toKeyboard, true);
    return () => {
      document.removeEventListener("pointerdown", toMouse, true);
      document.removeEventListener("keydown", toKeyboard, true);
    };
  }, []);
  return modality;
}

const KeyCap = ({ children }) => <kbd className="inv-kbd">{children}</kbd>;
const Plus = () => <span className="inv-hints__plus" aria-hidden="true">+</span>;

export function FooterHints({ openKeyLabel, labels }) {
  const modality = useInputModality();
  const keys = { ...SHORTCUT_LABELS, ...labels };
  return (
    <ul className="inv-hints" aria-label="Atalhos" data-set={modality}>
      {modality === "keyboard" ? (
        <>
          <li><KeyCap>{keys.arrows}</KeyCap> navegar</li>
          <li><KeyCap>{keys.tab}</KeyCap> mudar de grelha</li>
          <li><KeyCap>{keys.enter}</KeyCap> ações</li>
          <li><KeyCap>{keys.space}</KeyCap> pegar / pousar</li>
          <li><KeyCap>{keys.other}</KeyCap><Plus /><KeyCap>{keys.enter}</KeyCap> outro lado</li>
          <li><KeyCap>{keys.close}</KeyCap> voltar / fechar</li>
        </>
      ) : (
        <>
          <li>{openKeyLabel ? <KeyCap>{openKeyLabel}</KeyCap> : null}<KeyCap>{keys.close}</KeyCap> Fechar</li>
          <li><KeyCap>{keys.split}</KeyCap><Plus /> arrastar: dividir</li>
          <li><KeyCap>{keys.other}</KeyCap><Plus /> clique: passar para o outro lado</li>
          <li>Duplo clique: usar</li>
          <li>Botão direito: ações</li>
        </>
      )}
    </ul>
  );
}
