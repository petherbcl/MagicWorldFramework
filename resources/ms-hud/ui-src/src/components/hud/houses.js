// Houses of ms-character (`HOUSES`): label (pt-PT, handoff 4.1) and crest. The crest files are the WebP assets copied
// from ms-character; Vite emits them as real files (assetsInlineLimit 0), so the CSP `img-src 'self'` allows them.
import gryffindor from "../../assets/houses/gryffindor.webp";
import hufflepuff from "../../assets/houses/hufflepuff.webp";
import ravenclaw from "../../assets/houses/ravenclaw.webp";
import slytherin from "../../assets/houses/slytherin.webp";
import unaffiliated from "../../assets/houses/unaffiliated.webp";

export const HOUSES = Object.freeze({
  Unaffiliated: { label: "Sem casa atribuída", crest: unaffiliated },
  Gryffindor: { label: "Gryffindor", crest: gryffindor },
  Hufflepuff: { label: "Hufflepuff", crest: hufflepuff },
  Ravenclaw: { label: "Ravenclaw", crest: ravenclaw },
  Slytherin: { label: "Slytherin", crest: slytherin },
});

/** `{ key, label, crest }` for a house value; an unknown value gives the neutral crest and label. */
export function houseInfo(value) {
  const key = typeof value === "string" && Object.prototype.hasOwnProperty.call(HOUSES, value) ? value : "Unaffiliated";
  return { key, ...HOUSES[key] };
}
