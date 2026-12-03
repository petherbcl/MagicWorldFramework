import { houseInfo } from "../icons/houses.js";
import { InfoBlock } from "./InfoBlock.jsx";
import { KeyValue, Skeleton, Unavailable } from "./KeyValue.jsx";

const NBSP = String.fromCodePoint(0x00a0);
const NEUTRAL = houseInfo(null);

/**
 * "Personagem" block (handoff 7.2). `state` is the normalised menu state (`character: { name, house, year } | null`).
 * Ready: crest (decorative, alt=""), name with an ellipsis (the whole name stays in the text), house label and "Ano" only
 * when `year` exists. Loading: skeletons, no phrase. Error (or no character): "—" for every value and the neutral crest.
 * An unknown house gives the neutral crest and "Sem casa atribuída".
 */
export function CharacterBlock({ state, index = 1 }) {
  const loading = state.load === "loading";
  const character = state.character;
  const missing = state.load === "error" || (!loading && character === null);

  if (loading) {
    return (
      <InfoBlock id="menu-b-char" title="Personagem" index={index} busy className="menu-block--char" house={NEUTRAL.key}>
        <div className="menu-char">
          <Skeleton size="crest" />
          <div>
            <div className="menu-char__name--skel"><Skeleton size="l value" /></div>
            <KeyValue rows={[
              { key: "house", label: "Casa", value: <Skeleton size="m" /> },
              { key: "year", label: "Ano", value: <Skeleton size="s" /> },
            ]} />
          </div>
        </div>
      </InfoBlock>
    );
  }

  const house = missing ? NEUTRAL : houseInfo(character.house);
  const rows = [{ key: "house", label: "Casa", value: missing ? <Unavailable /> : house.label }];
  if (missing) rows.push({ key: "year", label: "Ano", value: <Unavailable /> });
  else if (character.year !== null) rows.push({ key: "year", label: "Ano", value: `${character.year}.º${NBSP}ano` });

  return (
    <InfoBlock id="menu-b-char" title="Personagem" index={index} className="menu-block--char" house={house.key}>
      <div className="menu-char">
        <img
          className={missing ? "menu-char__crest menu-char__crest--dim" : "menu-char__crest"}
          src={house.crest}
          alt=""
          width="56"
          height="56"
          draggable="false"
        />
        <div>
          <p className="menu-char__name">{missing || character.name === null ? <Unavailable /> : character.name}</p>
          <KeyValue rows={rows} />
        </div>
      </div>
    </InfoBlock>
  );
}
