// Which slot has its context menu open (STORY-07.05). `controller` is the move controller of useInventoryDnd: a slot that waits for the
// server has no menu, and nothing opens during a drag or a keyboard carry.
//
//   const menu = useContextMenu(dnd.controller);
//   useInventoryDnd({ onMenu: menu.openFromKey })             Enter, Menu key, Shift+F10 (true when it opened)
//   <ItemGrid {...gridProps} onContextMenu={menu.onContextMenu} />    right click, at the click point
//   <ContextMenu menu={menu.menu} onClose={menu.close} ... />
import { useMemo, useRef, useState } from "react";
import { cellOf } from "./dnd.js";

export function useContextMenu(controller) {
  const [menu, setMenu] = useState(null); // { id, inv, slot, key, element, point }
  const sequence = useRef(0);

  const actions = useMemo(() => {
    const open = ({ inv, slot, key, element }, point) => {
      const { hold, pending } = controller.getState();
      if (hold || pending.some(move => move.keys.includes(key))) return false;
      sequence.current += 1;
      setMenu({ id: sequence.current, inv, slot, key, element, point });
      return true;
    };
    return {
      openFromKey: intent => open(intent, null),
      onContextMenu: event => {
        event.preventDefault(); // never the native menu over a grid
        const cell = cellOf(event.target);
        if (!cell || cell.el.dataset.empty !== undefined) return;
        open({ ...cell, element: cell.el }, { x: event.clientX, y: event.clientY });
      },
      close: () => setMenu(null),
    };
  }, [controller]);

  return { menu, ...actions };
}
