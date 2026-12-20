import { createContext, useContext, useState } from "react";
import { IMAGE_PATTERN, PLACEHOLDER_IMAGE } from "../contract.js";
import { DEFAULT_ICON_GENDER, iconFile } from "../iconFile.js";

// Icons live next to the page: `./items/<image>` (resolved against index.html, so it works under fw:// and in dev:ui).
const SRC = file => `./items/${file}`;

// The gender / house of the character whose icon variants are picked (ruling 4.13-10). The stage provides it (a mocked value in dev:ui
// until backlog OP-10 is answered); without a provider the house is unknown and every icon keeps its base name.
// The default is one frozen object so consumers never re-render for it.
export const IconVariantContext = createContext(Object.freeze({ gender: DEFAULT_ICON_GENDER, house: null }));

// One image per item (handoff 4.14, plan 4.12 ruling 7: .webp, .png or .svg). The file name comes from iconFile(image, variant). A
// missing or broken file swaps to the placeholder exactly once; the guard is state keyed by the file, so a placeholder that also fails
// can never loop (its <img> has no onError at all). A name that is not a plain file name (the server validates it, the page does not
// trust it) is never put in a URL.
export function ItemIcon({ image, className = "inv-icon" }) {
  const variant = useContext(IconVariantContext);
  const wanted = iconFile(image, variant);
  const [failedFile, setFailedFile] = useState(null);
  const usable = typeof wanted === "string" && IMAGE_PATTERN.test(wanted) && failedFile !== wanted;
  const file = usable ? wanted : PLACEHOLDER_IMAGE;
  return (
    <img
      className={className}
      src={SRC(file)}
      alt=""
      draggable="false"
      data-fallback={usable ? undefined : "true"}
      onError={usable ? () => setFailedFile(wanted) : undefined}
    />
  );
}
