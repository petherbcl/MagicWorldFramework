// Icon file name of a gear piece for the selected character (ruling 4.13-10, backlog OP-10). Pure module: no window, no import.meta.
//
// The item definition names the BASE icon (`ga_back_017.webp`); STORY-07.11 converts the source PNGs to one lowercase file per
// gender and house (`ga_back_017_f_gryffindor.webp`). The default naming of OP-10 is: base name without extension + `_<f|m>_<house>`
// + the same extension, all lowercase, so the result always matches the `image` pattern (IMAGE_PATTERN). An image that does not
// follow the base naming (`galleon.svg`, `moonstone.webp`) has no variants and is returned unchanged. Anything that cannot be built
// safely (unknown house, a result that breaks the pattern) also returns the image unchanged: the file is never guessed.
import { IMAGE_PATTERN } from "./contract.js";

export const ICON_HOUSES = Object.freeze(["gryffindor", "hufflepuff", "ravenclaw", "slytherin"]);
export const ICON_GENDERS = Object.freeze(["f", "m"]);
// ruling 4.13-11: v1 uses the male variant for every character (no payload carries the gender yet).
export const DEFAULT_ICON_GENDER = "m";
const BASE_NAME = /^(ga_[a-z0-9]+_\d{1,4})\.(webp|png)$/;

export function iconFile(image, variant) {
  if (typeof image !== "string") return image;
  const match = BASE_NAME.exec(image);
  if (!match) return image;
  const gender = String(variant?.gender ?? "").toLowerCase();
  let house = String(variant?.house ?? "").toLowerCase();
  if (house === "unaffiliated") house = "gryffindor"; // ruling 4.13-11
  if (!ICON_HOUSES.includes(house)) return image;
  const file = `${match[1]}_${ICON_GENDERS.includes(gender) ? gender : DEFAULT_ICON_GENDER}_${house}.${match[2]}`;
  return IMAGE_PATTERN.test(file) ? file : image;
}
