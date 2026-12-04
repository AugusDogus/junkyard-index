import { readCentralCensus } from "../central/census.ts";
import { CENTRAL_YARD } from "../central/yard.ts";
import { Effect } from "effect";
import {
  type ModelCensusReader,
  type PriorModelCensus,
  modelDigest,
  closeFullModelCensus,
  readModelGraph,
  verifyModelDocument,
} from "./full-read.ts";
import {
  parseAviationContact,
  parseAviationDirectory,
  parseAviationModel,
  parseAviationRoot,
} from "./aviation-parser.ts";
import { aviationSnapshot, validateAviationSnapshot } from "./aviation-snapshot.ts";
import {
  AVIATION_CONTACT,
  AVIATION_MAKES,
  AVIATION_ORIGIN,
  AVIATION_PARTS,
  AVIATION_ROOT,
  AVIATION_YARD,
} from "./aviation-yard-metadata.ts";
import {
  jimsimportDirectoryMembership,
  parseJimsimportDirectory,
  parseJimsimportModel,
  parseJimsimportOwner,
  type JimsimportPage,
} from "./jimsimport-parser.ts";
import { jimsimportSnapshot, validateJimsimportSnapshot } from "./jimsimport-transform.ts";
import {
  JIMSIMPORT_CATALOG,
  JIMSIMPORT_ORIGIN,
  JIMSIMPORT_OWNER,
  JIMSIMPORT_YARD,
} from "./jimsimport-yard-metadata.ts";
import { parseScottsDirectory, parseScottsModel, parseScottsRoot } from "./scotts-parser.ts";
import { scottsSnapshot, validateScottsSnapshot } from "./scotts-snapshot.ts";
import { SCOTTS_MAKES, SCOTTS_ORIGIN, SCOTTS_ROOT, SCOTTS_YARD } from "./scotts-yard-metadata.ts";
import { InvalidModelCensus } from "./full-read.ts";

const same = <A>(opened: A, closed: A, label: string) =>
  modelDigest(opened) === modelDigest(closed)
    ? Effect.void
    : Effect.fail(
        new InvalidModelCensus({ message: "Native " + label + " changed during closure." }),
      );

const identity = (page: { hash: string }) => page.hash;

const contextOnly = <A extends { path: string; label: string }>(controls: readonly A[]) =>
  controls.map(({ path, label }) => ({ path, label }));

const aviation = Effect.fnUntraced(function* (
  prior: PriorModelCensus,
  today: number,
  read: ModelCensusReader,
) {
  const contact = yield* read(AVIATION_CONTACT);
  const owner = yield* verifyModelDocument(() => parseAviationContact(contact));
  const root = yield* read(AVIATION_ROOT);
  const arrival = yield* verifyModelDocument(() => parseAviationRoot(root));
  const parts = yield* read(AVIATION_PARTS);
  const makes = yield* verifyModelDocument(() => parseAviationDirectory(parts, "makes"));
  const configured = yield* read(AVIATION_MAKES);

  const configuredMakes = yield* verifyModelDocument(() =>
    parseAviationDirectory(configured, "makes"),
  );

  yield* same(makes, configuredMakes, "Aviation configured make graph");

  const { entries, menus } = yield* readModelGraph(
    {
      origin: AVIATION_ORIGIN,
      parseMenu: (raw, make) => parseAviationDirectory(raw, "models", make),
      parseModel: parseAviationModel,
    },
    makes,
    read,
  );

  const { closing, fingerprint } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, identity),
  );

  const closingContact = yield* read(AVIATION_CONTACT);
  const verifiedOwner = yield* verifyModelDocument(() => parseAviationContact(closingContact));
  yield* same(owner, verifiedOwner, "Aviation official owner");
  const closingMakes = yield* read(AVIATION_MAKES);

  const verifiedMakes = yield* verifyModelDocument(() =>
    parseAviationDirectory(closingMakes, "makes"),
  );

  yield* same(makes, verifiedMakes, "Aviation make directory");

  for (const position of closing) {
    const entry = entries[position];

    if (!entry)
      return yield* new InvalidModelCensus({ message: "Missing Aviation closing model." });
    const raw = yield* read(entry.url);
    const page = yield* verifyModelDocument(() => parseAviationModel(raw, entry.make, entry.model));
    yield* same(entry.page.hash, page.hash, "Aviation model cards");
  }

  const snapshot = yield* verifyModelDocument(() => {
    const value = aviationSnapshot(
      menus.map(({ make, models }) => ({ ...make, models })),
      entries.map(({ page }) => page),
      [arrival],
    );

    validateAviationSnapshot(value);

    return value;
  });

  return { ...snapshot, fingerprint, yard: AVIATION_YARD };
});

const scotts = Effect.fnUntraced(function* (
  prior: PriorModelCensus,
  today: number,
  read: ModelCensusReader,
) {
  const root = yield* read(SCOTTS_ROOT);
  const owner = yield* verifyModelDocument(() => parseScottsRoot(root));
  const directory = yield* read(SCOTTS_MAKES);
  const makes = yield* verifyModelDocument(() => parseScottsDirectory(directory, "makes"));

  const { entries, menus } = yield* readModelGraph(
    {
      origin: SCOTTS_ORIGIN,
      parseMenu: (raw, make) => parseScottsDirectory(raw, "models", make),
      parseModel: parseScottsModel,
    },
    makes,
    read,
  );

  const { closing, fingerprint } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, identity),
  );

  const closingRoot = yield* read(SCOTTS_ROOT);
  const verifiedOwner = yield* verifyModelDocument(() => parseScottsRoot(closingRoot));
  yield* same(owner, verifiedOwner, "Scotts official owner");
  const closingMakes = yield* read(SCOTTS_MAKES);

  const verifiedMakes = yield* verifyModelDocument(() =>
    parseScottsDirectory(closingMakes, "makes"),
  );

  yield* same(contextOnly(makes), contextOnly(verifiedMakes), "Scotts make membership");

  for (const position of closing) {
    const entry = entries[position];

    if (!entry) return yield* new InvalidModelCensus({ message: "Missing Scotts closing model." });
    const raw = yield* read(entry.url);
    const page = yield* verifyModelDocument(() => parseScottsModel(raw, entry.make, entry.model));
    yield* same(entry.page.hash, page.hash, "Scotts model cards");
  }

  const snapshot = yield* verifyModelDocument(() => {
    const value = scottsSnapshot(
      menus.map(({ make, models }) => ({ ...make, models })),
      entries.map(({ page }) => page),
    );

    validateScottsSnapshot(value);

    return value;
  });

  return { ...snapshot, fingerprint, yard: SCOTTS_YARD };
});

function requiredDonors(page: JimsimportPage) {
  return modelDigest({
    ...page,
    records: page.records.map(({ image, ...record }) => {
      void image;

      return record;
    }),
  });
}

const jimsimport = Effect.fnUntraced(function* (
  prior: PriorModelCensus,
  today: number,
  read: ModelCensusReader,
) {
  const contact = yield* read(JIMSIMPORT_OWNER);
  const owner = yield* verifyModelDocument(() => parseJimsimportOwner(contact));
  const directory = yield* read(JIMSIMPORT_CATALOG);
  const makes = yield* verifyModelDocument(() => parseJimsimportDirectory(directory));

  const { entries, menus } = yield* readModelGraph(
    {
      origin: JIMSIMPORT_ORIGIN,
      parseMenu: parseJimsimportDirectory,
      parseModel: parseJimsimportModel,
    },
    makes,
    read,
  );

  const { closing, fingerprint } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, requiredDonors),
  );

  const closingDirectory = yield* read(JIMSIMPORT_CATALOG);

  const verifiedMakes = yield* verifyModelDocument(() =>
    parseJimsimportDirectory(closingDirectory),
  );

  yield* same(
    jimsimportDirectoryMembership(makes),
    jimsimportDirectoryMembership(verifiedMakes),
    "Jim's Import make membership",
  );

  for (const position of closing) {
    const entry = entries[position];

    if (!entry)
      return yield* new InvalidModelCensus({ message: "Missing Jim's Import closing model." });
    const raw = yield* read(entry.url);

    const page = yield* verifyModelDocument(() =>
      parseJimsimportModel(raw, entry.make, entry.model),
    );

    yield* same(
      requiredDonors(entry.page),
      requiredDonors(page),
      "Jim's Import required donor cards",
    );
  }

  const closingContact = yield* read(JIMSIMPORT_OWNER);
  const verifiedOwner = yield* verifyModelDocument(() => parseJimsimportOwner(closingContact));
  yield* same(owner, verifiedOwner, "Jim's Import official owner");

  const snapshot = yield* verifyModelDocument(() => {
    const value = jimsimportSnapshot(
      menus,
      entries.map(({ page }) => page),
    );

    validateJimsimportSnapshot(value);

    return value;
  });

  return { ...snapshot, fingerprint, yard: JIMSIMPORT_YARD };
});

const central = (prior: PriorModelCensus, today: number, read: ModelCensusReader) =>
  readCentralCensus(today, prior, read).pipe(
    Effect.map((snapshot) => ({ ...snapshot, yard: CENTRAL_YARD })),
  );

export const replayDirectModels = { aviation, scotts, jimsimport, central } as const;
