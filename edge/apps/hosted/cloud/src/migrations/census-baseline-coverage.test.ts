import { readFileSync } from "node:fs";
import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { expect, test } from "bun:test";

// Sources that had no baseline migration when this guard was added. The repo
// cannot show whether production holds a baseline for them. Never add a new or
// restored source here; give it a <source>-census-baseline.ts migration instead.
const EXEMPT_SOURCES: ReadonlySet<string> = new Set(
  `row52 pyp autorecycler pullapart upullitdavie gopullit pullnsave tearapart wrenchapart
  upullrparts ipullupull upullitwa partsgalore rtp nvpap pontiac aero vanderhaags chesterfield
  utpap tritown whitebradstreet midway rightway ddauto rivervalley fenix importapart army
  idipull bigd pullsavewa littleton joliet alln1 grandpajohns pickers pipes uwrench millerstown
  pickapartva mccauley rustyhook aviation chaz citymotors awap clearsalvage aplus central
  northwest coutu kodak six03 rohner pratt cars4parts meeks rmmdtp calton bigtruckpage speedys
  sandw denton beavers indianriver scotts oem dutchers alsauto chasencars weberbrothers
  hawaiiparts modernmuscle carsandparts spartan oemgarage hagerman kandr jimsimport
  lonestarimports alshned hollanderstores cstruck heavytruckparts allied byot vinplus urgiis
  harrys budget standardupic`.split(/\s+/u),
);

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

/** Sources seeded by a baseline migration that migrate.ts actually registers. */
function migratedBaselineSources(): string[] {
  const migrate = read("../migrate.ts");

  const imports = migrate.matchAll(
    /import \{ (\w+) \} from "\.\/migrations\/([\w-]+-census-baseline\.ts)";/gu,
  );

  return [...imports].flatMap(([, name, file]) => {
    if (!new RegExp(`^\\s*"\\d+_\\w+": ${name},`, "mu").test(migrate)) return [];

    const source = /INSERT INTO inventory\.source_census_baseline[^']*?VALUES \(\s*'(\w+)'/u.exec(
      read(`./${file}`),
    )?.[1];

    return source === undefined ? [] : [source];
  });
}

test("every enabled source has a census baseline migration or a historical exemption", () => {
  const migrated = new Set(migratedBaselineSources());

  const missing = activeIngestionSources.filter(
    (source) => !migrated.has(source) && !EXEMPT_SOURCES.has(source),
  );

  // A source listed here would end every daily run as missing_baseline.
  expect(missing).toEqual([]);
});
