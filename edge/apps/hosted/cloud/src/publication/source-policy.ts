import { PRATT_MINIMUM_INVENTORY, PRATT_YARD } from "@junkyard-index/crawlers/pratt-yard";
import { CALTON_MINIMUM_INVENTORY, CALTON_YARD } from "@junkyard-index/crawlers/calton-yard";
import { CHESTERFIELD_YARDS } from "@junkyard-index/crawlers/chesterfield-yards";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import {
  NORTHWEST_MINIMUM_INVENTORY,
  NORTHWEST_YARD,
} from "@junkyard-index/crawlers/northwest-yard";
import { pullNSaveYards } from "@junkyard-index/crawlers/pullnsave-yards";
import {
  VINPLUS_MINIMUM_INVENTORY,
  VINPLUS_TENANTS,
} from "@junkyard-index/crawlers/vinplus-roster";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { URGIIS_YARD_FLOORS } from "@junkyard-index/crawlers/urgiis-tenant";
import { Schema } from "effect";
import type { CensusSource, CensusPlan } from "./contracts.ts";

class SourceCensusConflict extends Schema.TaggedError<SourceCensusConflict>()(
  "SourceCensusConflict",
  { message: Schema.String },
) {}

export const conflict = (message: string) => new SourceCensusConflict({ message });

/** Sources whose yards are independent: one that could not be read is preserved,
 * and neither its floor nor its last count is held against the others. */
const yardFloors: Partial<Record<typeof CensusSource.Type, ReadonlyMap<string, number>>> = {
  hollanderstores: new Map(HOLLANDER_YARDS.map((yard) => [yard.code, yard.minimum])),
  urgiis: URGIIS_YARD_FLOORS,
};

export const hasIndependentYards = (source: typeof CensusSource.Type) =>
  yardFloors[source] !== undefined;

/** Maximum percentage of an accepted yard's live inventory that may be kept
 * without observation during a publish. Above this cap, hold that yard instead. */
export const KEPT_VEHICLE_LIMIT_PERCENT = 30;

/** Why an accepted URG yard may not publish: each must meet its own floor and
 * keep half its last count, so a healthy yard cannot hide another's collapse. */
export function urgiisYardQuality(
  yards: readonly {
    readonly code: string;
    readonly accepted: number;
    readonly prior: number;
    readonly kept?: number;
  }[],
) {
  for (const { code, accepted, prior, kept = 0 } of yards) {
    const floor = yardFloors.urgiis?.get(code);

    if (floor === undefined) return `URG yard ${code} has no reviewed inventory floor.`;

    const effective = accepted + kept;

    if (effective < floor || effective < Math.floor(prior / 2))
      return `URG yard ${code} is below its own floor or half its previous count.`;
  }

  return null;
}

const sourceFloors = {
  row52: 10_000,
  pyp: 5_000,
  autorecycler: 100,
  pullapart: 5_000,
  upullitne: 500,
  upullitdavie: 250,
  gopullit: 500,
  pullnsave: 5_000,
  tearapart: 500,
  wrenchapart: 9_000,
  upullrparts: 2_000,
  ipullupull: 3_000,
  upullitwa: 1_500,
  partsgalore: singleCatalogSources.partsgalore.minimum,
  rtp: 1_000,
  nvpap: 1_092,
  pontiac: 435,
  aero: 43,
  vanderhaags: 703,
  chesterfield: 703,
  utpap: 575,
  tritown: 156,
  whitebradstreet: 127,
  midway: 609,
  rightway: 181,
  ddauto: 22,
  rivervalley: 517,
  fenix: 1_531,
  importapart: 25,
  army: singleCatalogSources.army.minimum,
  idipull: 178,
  bigd: 96,
  pullsavewa: 688,
  littleton: 359,
  michigantruck: 57,
  joliet: 464,
  alln1: 364,
  grandpajohns: 212,
  pickers: 642,
  pipes: 178,
  uwrench: 373,
  millerstown: 362,
  pickapartva: 2_474,
  mccauley: 8,
  rustyhook: 8,
  aviation: 775,
  chaz: 354,
  citymotors: 57,
  awap: 61,
  clearsalvage: 59,
  aplus: 407,
  central: 1_985,
  northwest: NORTHWEST_MINIMUM_INVENTORY,
  coutu: 418,
  kodak: 12,
  six03: 324,
  rohner: 95,
  pratt: PRATT_MINIMUM_INVENTORY,
  cars4parts: 24,
  meeks: 471,
  brandywine: 602,
  rmmdtp: 34,
  calton: CALTON_MINIMUM_INVENTORY,
  bigtruckpage: 16,
  speedys: 1,
  sandw: 208,
  denton: 765,
  beavers: 92,
  indianriver: 349,
  scotts: 325,
  oem: 719,
  dutchers: 193,
  alsauto: 231,
  chasencars: 220,
  weberbrothers: 1_920,
  hawaiiparts: 14,
  modernmuscle: 115,
  carsandparts: 25,
  spartan: 323,
  oemgarage: 79,
  hagerman: 1,
  kandr: 16,
  jimsimport: 1_216,
  lonestarimports: 843,
  alshned: 13,
  hollanderstores: 30_288,
  cstruck: 19,
  heavytruckparts: 277,
  allied: 835,
  byot: 1_775,
  vinplus: VINPLUS_MINIMUM_INVENTORY,
  urgiis: 12_202,
  harrys: 1_368,
  budget: 535,
  ipullupullca: 384,
  standardupic: 169,
  weller: 453,
  picknpullsa: 1_245,
  route34: 110,
  cfpickandpay: 428,
  jandj: 300,
  ewepullet: 359,
  luckyselfserve: 615,
  lomoca: 164,
  jacksused: 298,
  acepickapart: 724,
  thoroldauto: 304,
  paulthin: 332,
  upickitaz: 793,
  genesismetalrecycling: 96,
  wangelinsparts: 45,
  yard_os: 1,
} satisfies Record<typeof CensusSource.Type, number>;

const ageLimitDays: Partial<Record<typeof CensusSource.Type, number>> = {
  alln1: 60,
  aplus: 60,
  aviation: 60,
  chaz: 60,
  oemgarage: 60,
  pratt: 60,
};

export function sourceQuality(plan: CensusPlan, latest: number | null, keptTotal = 0) {
  const {
    expected: { processed, unique, rejected },
  } = plan;

  const duplicates = Math.max(plan.expected.reportedDuplicates ?? 0, processed - unique - rejected);
  const total = unique + duplicates + rejected;

  const accepted = new Set(
    plan.yards.filter((y) => y.disposition === "accepted").map((y) => y.code),
  );

  if (plan.engineValidated === true) {
    if (!accepted.size)
      return "The source closure lacks a complete qualified publishing-yard roster.";

    const effectiveUnique = unique + keptTotal;

    if (effectiveUnique === 0 && (plan.confirmedDropYards?.length ?? 0) === 0)
      return "Source census is below its absolute or previous accepted count floor.";

    if (
      processed < unique ||
      (total <= 0 && (plan.confirmedDropYards?.length ?? 0) === 0) ||
      (total > 0 && duplicates / total > 0.25)
    )
      return "Source census duplicate, rejection or processing totals violate the acceptance policy.";

    const maxAgeDays = ageLimitDays[plan.source] ?? 30;

    if (latest !== null && plan.startedAt - latest > maxAgeDays * 86_400_000)
      return `The newest qualifying arrival in this source census is older than ${maxAgeDays} days.`;

    return null;
  }

  const floors = yardFloors[plan.source];

  const floor = floors
    ? [...accepted].reduce((sum, code) => sum + (floors.get(code) ?? 0), 0)
    : sourceFloors[plan.source];

  if (
    !accepted.size ||
    (plan.source === "hollanderstores" &&
      (plan.yards.length !== HOLLANDER_YARDS.length ||
        HOLLANDER_YARDS.some((y) => !plan.yards.some((v) => v.code === y.code))))
  )
    return "The source closure lacks a complete qualified publishing-yard roster.";

  if (
    plan.source === "chesterfield" &&
    (plan.yards.length !== 3 ||
      !Object.keys(CHESTERFIELD_YARDS).every((code) => accepted.has(code)))
  )
    return "Chesterfield requires an accepted census from Richmond, Fort Lee and Southside.";

  if (
    plan.source === "pullnsave" &&
    (plan.yards.length !== pullNSaveYards.length ||
      pullNSaveYards.some(({ yard }) => !accepted.has(yard.code)))
  )
    return "Pull-N-Save requires a complete census for its eight reviewed yards.";

  if (plan.source === "wrenchapart" && accepted.size !== plan.yards.length)
    return "Wrench-A-Part requires a complete catalog from every listed yard.";

  if (
    plan.source === "vinplus" &&
    (plan.yards.length !== VINPLUS_TENANTS.length ||
      !VINPLUS_TENANTS.every((tenant) => accepted.has(tenant.yard.code)))
  )
    return "VinPlus requires one accepted census covering all seven qualified yards.";

  if (plan.source === "calton" && (plan.yards.length !== 1 || !accepted.has(CALTON_YARD.code)))
    return "Calton requires one accepted census for its Elkridge yard.";

  if (plan.source === "pratt" && (plan.yards.length !== 1 || !accepted.has(PRATT_YARD.code)))
    return "Pratt requires one accepted census for its Hoxie yard.";

  if (
    plan.source === "northwest" &&
    (plan.yards.length !== 1 || !accepted.has(NORTHWEST_YARD.code))
  )
    return "Northwest requires one accepted census for its Anchorage yard.";

  if (
    (plan.source === "partsgalore" || plan.source === "army") &&
    (plan.yards.length !== 1 || !accepted.has(singleCatalogSources[plan.source].yard.code))
  )
    return "A single-catalog source requires exactly its qualified yard.";

  const effectiveUnique = unique + keptTotal;

  if (effectiveUnique < floor || effectiveUnique < Math.floor(plan.priorAccepted / 2))
    return "Source census is below its absolute or previous accepted count floor.";

  if (processed < unique || total <= 0 || duplicates / total > 0.25 || rejected / total > 0.1)
    return "Source census duplicate, rejection or processing totals violate the acceptance policy.";

  const maxAgeDays = ageLimitDays[plan.source] ?? 30;

  if (latest !== null && plan.startedAt - latest > maxAgeDays * 86_400_000)
    return `The newest qualifying arrival in this source census is older than ${maxAgeDays} days.`;

  return null;
}
