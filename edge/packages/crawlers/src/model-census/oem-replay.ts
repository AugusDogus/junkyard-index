import { Effect, Schema } from "effect";
import {
  closeFullModelCensus,
  InvalidModelCensus,
  modelDigest,
  type ModelCensusReader,
  type PriorModelCensus,
  verifyModelDocument,
} from "./full-read.ts";
import { OEM_ARRIVALS, OEM_MAKES } from "./oem-html.ts";
import { parseOemDirectory, parseOemDonors, type OemControl, type OemPage } from "./oem-parser.ts";
import { oemFields } from "./oem-record.ts";
import { OemSnapshot } from "./oem-snapshot.ts";
import { transformOemCandidate } from "./oem-transform.ts";
import { OEM_LOCATION, OEM_YARD } from "./oem-yard-metadata.ts";

export const OemClosingEvidence = Schema.Struct({
  arrivalsSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  triggerModels: Schema.Array(Schema.NonEmptyString.check(Schema.isMaxLength(2000))).check(
    Schema.isMaxLength(1024),
  ),
});

type OemClosingEvidence = typeof OemClosingEvidence.Type;

function oemCardIdentity(page: OemPage) {
  const donors = page.records.filter((record) => oemFields(record, "vin").some(Boolean));

  return modelDigest({
    vinless: page.records.length - donors.length,
    donors: donors
      .map((record) =>
        JSON.stringify([
          record.cardId,
          record.destinations,
          record.fields.filter(({ label }) =>
            ["year", "make/model", "vin", "stock"].includes(label),
          ),
        ]),
      )
      .sort(),
  });
}

export const replayOemModels = Effect.fnUntraced(function* (
  prior: PriorModelCensus,
  today: number,
  read: ModelCensusReader,
  evidence: OemClosingEvidence,
) {
  const arrivalsBody = yield* read(OEM_ARRIVALS);

  const arrivals = yield* verifyModelDocument(() =>
    parseOemDonors(arrivalsBody, { kind: "arrivals" }),
  );

  const arrivalsDigest = modelDigest(arrivals.records.flatMap(({ destinations }) => destinations));

  if (arrivalsDigest !== evidence.arrivalsSha256)
    return yield* new InvalidModelCensus({
      message: "OEM original arrivals differ from the ordinary census.",
    });

  const directory = yield* read(OEM_MAKES);
  const makes = yield* verifyModelDocument(() => parseOemDirectory(directory, { kind: "makes" }));
  const menus = [];

  for (const make of makes) {
    const raw = yield* read(make.url);

    const models = yield* verifyModelDocument(() =>
      parseOemDirectory(raw, { kind: "models", make }),
    );

    menus.push({ make, models });
  }

  const entries: { key: string; make: OemControl; model: OemControl; page: OemPage }[] = [];

  for (const { make, models } of menus) {
    for (const model of models) {
      const raw = yield* read(model.url);

      const page = yield* verifyModelDocument(() =>
        parseOemDonors(raw, { kind: "model", make, model }),
      );

      const key = JSON.stringify([make.url, make.label, model.url, model.label]);

      entries.push({ key, make, model, page });
    }
  }

  const triggers = new Set(evidence.triggerModels);
  const keys = new Set(entries.map(({ key }) => key));

  if (
    !entries.length ||
    keys.size !== entries.length ||
    triggers.size !== evidence.triggerModels.length ||
    evidence.triggerModels.some((key) => !keys.has(key))
  )
    return yield* new InvalidModelCensus({
      message: "OEM model controls or arrival-trigger evidence differ from the native graph.",
    });

  const { closing, fingerprint } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, oemCardIdentity, 0.82, triggers),
  );

  const closedDirectory = yield* read(OEM_MAKES);

  const verified = yield* verifyModelDocument(() =>
    parseOemDirectory(closedDirectory, { kind: "makes" }),
  );

  if (modelDigest(makes) !== modelDigest(verified))
    return yield* new InvalidModelCensus({ message: "OEM make directory changed during closure." });

  for (const index of closing) {
    const entry = entries[index];

    if (!entry)
      return yield* new InvalidModelCensus({
        message: "OEM closing model has no matching initial page.",
      });

    const { make, model, page } = entry;
    const raw = yield* read(model.url);

    const closed = yield* verifyModelDocument(() =>
      parseOemDonors(raw, { kind: "model", make, model }),
    );

    if (oemCardIdentity(page) !== oemCardIdentity(closed))
      return yield* new InvalidModelCensus({
        message: "OEM VIN-bearing cards changed during closure.",
      });
  }

  const snapshot = yield* verifyModelDocument(() => {
    const value = OemSnapshot.create(
      [arrivals, ...entries.map(({ page }) => page)],
      makes.map(({ label }) => label),
    );

    const result = OemSnapshot.validate(value, {
      minimumUniqueInventory: 719,
      previousUniqueInventory: null,
    });

    if (!result.ok) throw Error("OEM native donor union failed: " + result.reasons.join(", "));

    return {
      ...value,
      vehicles: value.vehicles.map((vehicle) => transformOemCandidate(vehicle, OEM_LOCATION)),
    };
  });

  return { ...snapshot, fingerprint, yard: OEM_YARD };
});
