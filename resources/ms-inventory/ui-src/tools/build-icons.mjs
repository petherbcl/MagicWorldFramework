// Item icon build (STORY-07.11, plan 4.13 rulings 10 and 11): converts the gear icons the item definitions use from the user's PNG source
// to lowercase WebP in ui-src/public/items/, which build:ui copies to client/ui/items/. Optional: build:ui never calls it.
//   npm.cmd run build:icons --prefix resources/ms-inventory
//   npm.cmd run build:icons --prefix resources/ms-inventory -- --source <folder>   (a folder without a drive starts at resources/ms-inventory)
// Without --source the folder is UI_Refs/Gear at the repository root. The source is only read, and no output file is ever deleted.
// A design is an `image` of data/items.js that iconFile expands (`ga_back_017.webp`). Every design is written as the 8 names iconFile asks
// for (`ga_back_017_<f|m>_<house>.webp`), each taken from the best source (matched without case): UI_T_GA_<Slot>_<NNN>_<F|M>_<House>.png,
// else the gender-only UI_T_GA_<Slot>_<NNN>_<F|M|Female|Male>.png, else the unsuffixed UI_T_GA_<Slot>_<NNN>.png (STORY-07.13).
// Needs the `sharp` dev dependency of ui-src (npm.cmd ci --prefix resources/ms-inventory/ui-src), loaded only when there is something to
// convert.
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ICON_GENDERS, ICON_HOUSES, iconFile } from "../src/iconFile.js";

const here = dirname(fileURLToPath(import.meta.url));
const resource = join(here, "..", "..");
const DEFAULT_SOURCE = join(resource, "..", "..", "UI_Refs", "Gear");
const OUT_DIR = join(here, "..", "public", "items");
// Any variant: iconFile changes the name only when the image is the base icon of a gear design.
const PROBE = Object.freeze({ gender: ICON_GENDERS[0], house: ICON_HOUSES[0] });
// How the source names a gender when a design has no house variants (`_F`/`_M` or `_Female`/`_Male`).
const GENDER_WORDS = Object.freeze({ f: ["f", "female"], m: ["m", "male"] });

export class IconBuildError extends Error {
  constructor(code, message, files = []) {
    super([`${code}: ${message}`, ...files].join("\n  "));
    this.name = "IconBuildError";
    this.code = code;
    this.files = files;
  }
}

// The designs (`ga_back_017`) the definitions use. `image` defaults to `<name>.webp`, as the server applies it.
function referencedDesigns(definitions) {
  const images = definitions.map(({ name, image = `${name}.webp` }) => image).filter(image => iconFile(image, PROBE) !== image);
  const notWebp = images.filter(image => !image.endsWith(".webp"));
  if (notWebp.length) throw new IconBuildError("ICON_BASE_NOT_WEBP", "this step writes WebP, so the image of a gear design must end in .webp", notWebp);
  return [...new Set(images.map(image => image.slice(0, -".webp".length)))].sort();
}

// Pure: which source file becomes which output file. Throws before anything is converted or written.
export function planIcons(definitions, sourceNames) {
  const sources = new Map(); // lowercase name -> the real names
  for (const name of sourceNames) {
    const key = name.toLowerCase();
    sources.set(key, [...(sources.get(key) ?? []), name]);
  }
  const collisions = [...sources.values()].filter(names => names.length > 1).flat();
  if (collisions.length) throw new IconBuildError("ICON_NAME_COLLISION", "these sources have the same lowercase name", collisions);

  // Every design gets all 8 output names (`<design>_<f|m>_<house>.webp`, the ones iconFile asks for) from the best source it has:
  // the gender and house file, else the gender-only file (`_F`/`_M` or `_Female`/`_Male`), else the single unsuffixed file.
  // A design with a gender-only file for one gender and nothing for the other is incomplete: the other gender is never guessed.
  const plan = [];
  const missing = [];
  const ambiguous = [];
  for (const design of referencedDesigns(definitions)) {
    for (const gender of ICON_GENDERS) {
      const genderOnly = GENDER_WORDS[gender].flatMap(word => sources.get(`ui_t_${design}_${word}.png`) ?? []);
      for (const house of ICON_HOUSES) {
        const stem = `${design}_${gender}_${house}`;
        const found = sources.get(`ui_t_${stem}.png`) ?? (genderOnly.length ? genderOnly : sources.get(`ui_t_${design}.png`));
        if (!found) missing.push(`ui_t_${stem}.png`);
        else if (found.length > 1) ambiguous.push(...found);
        else plan.push({ source: found[0], output: `${stem}.webp` });
      }
    }
  }
  if (ambiguous.length) throw new IconBuildError("ICON_SOURCE_AMBIGUOUS", "a design has more than one gender-only source for the same gender", [...new Set(ambiguous)]);
  if (missing.length) throw new IconBuildError("ICON_VARIANT_MISSING", "a referenced design has no usable source for these variants (names compared without case)", missing);
  return plan;
}

export async function buildIcons({ definitions, sourceDir, outDir }) {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new IconBuildError("ICON_SOURCE_MISSING", `the source folder does not exist: ${sourceDir} (pass --source <folder>)`);
  }
  const plan = planIcons(definitions, readdirSync(sourceDir).filter(name => /\.png$/i.test(name)));
  if (!plan.length) return [];

  const { default: sharp } = await import("sharp");
  // Everything is converted in memory first, so a source that cannot be read leaves no partial set behind.
  // A source shared by several outputs (a design without house variants) is converted once.
  const converted = new Map();
  const icons = [];
  for (const { source, output } of plan) {
    if (!converted.has(source)) {
      try {
        converted.set(source, await sharp(join(sourceDir, source)).webp().toBuffer());
      } catch (error) {
        throw new IconBuildError("ICON_CONVERT_FAILED", error.message, [source]);
      }
    }
    icons.push({ name: output, data: converted.get(source) });
  }
  mkdirSync(outDir, { recursive: true });
  for (const { name, data } of icons) writeFileSync(join(outDir, name), data);
  return icons.map(({ name, data }) => ({ name, bytes: data.length }));
}

async function main() {
  const { values } = parseArgs({ options: { source: { type: "string" } } });
  const definitions = createRequire(import.meta.url)(join(resource, "data", "items.js"));
  const sourceDir = values.source === undefined ? DEFAULT_SOURCE : resolve(values.source);
  const written = await buildIcons({ definitions, sourceDir, outDir: OUT_DIR });
  if (!written.length) return console.log("ok: data/items.js names no gear design, nothing to convert");
  const bytes = written.reduce((total, icon) => total + icon.bytes, 0);
  console.log(`ok: ${written.length} icons (${bytes} bytes) written to ui-src/public/items; run build:ui to copy them into client/ui`);
}

// Run only as a script: tools/check.mjs imports planIcons.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
