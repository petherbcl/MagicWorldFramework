// House crests of the character block (handoff 7.2): decorative WebP copies of the ms-character / ms-hud assets (the page
// ships its own copy, handoff 10). Vite emits them as real files, so the CSP `img-src 'self'` allows them.
import gryffindor from "./houses/gryffindor.webp";
import hufflepuff from "./houses/hufflepuff.webp";
import ravenclaw from "./houses/ravenclaw.webp";
import slytherin from "./houses/slytherin.webp";
import unaffiliated from "./houses/unaffiliated.webp";

export const HOUSES = Object.freeze({
  Unaffiliated: { label: "Sem casa atribuída", crest: unaffiliated },
  Gryffindor: { label: "Gryffindor", crest: gryffindor },
  Hufflepuff: { label: "Hufflepuff", crest: hufflepuff },
  Ravenclaw: { label: "Ravenclaw", crest: ravenclaw },
  Slytherin: { label: "Slytherin", crest: slytherin },
});

/** `{ key, label, crest }` of a house value; null, unknown or inherited names give the neutral house and crest. */
export function houseInfo(value) {
  const key = typeof value === "string" && Object.prototype.hasOwnProperty.call(HOUSES, value) ? value : "Unaffiliated";
  return { key, ...HOUSES[key] };
}
