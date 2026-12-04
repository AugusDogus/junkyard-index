import { Effect, Schema } from "effect";
import {
  closeFullModelCensus,
  InvalidModelCensus,
  measureFullModelCensus,
  modelDigest,
  PriorModelCensus,
  readModelGraph,
  verifyModelDocument,
  type ModelCensusReader,
} from "../model-census/full-read.ts";
import { checkCentralClosing } from "./closing.ts";
import { parseCentralDirectory, parseCentralRoot } from "./directory.ts";
import { parseCentralModel } from "./model.ts";
import { CENTRAL_MAKES, CENTRAL_ORIGIN } from "./paths.ts";
import type { CentralControl } from "./records.ts";
import { projectCentralRoster } from "./roster.ts";

const membership = (makes: readonly CentralControl[]) =>
  modelDigest(makes.map(({ path, label }) => [path, label]));

const pageIdentity = (page: ReturnType<typeof parseCentralModel>) => page.hash;

/** Terminal cursors serialize the hash before the records. Their fingerprint
 * covers those exact bytes, including property order. */
function censusModel(raw: string, make: CentralControl, model: CentralControl) {
  const { hash, records } = parseCentralModel(raw, make, model);

  return { hash, records };
}

const root = CENTRAL_ORIGIN + "/";

/** The caller supplies the previously accepted Central census and a bounded
 * document transport. A cold census reads the complete graph, including its closing controls. */
export const readCentralCensus = Effect.fnUntraced(function* (
  today: number,
  predecessor: PriorModelCensus | null,
  read: ModelCensusReader,
) {
  const prior = yield* verifyModelDocument(() => {
    Schema.decodeUnknownSync(Schema.Natural)(today);

    const baseline = Schema.decodeUnknownSync(PriorModelCensus)(
      predecessor ?? { day: today, models: [] },
    );

    if (baseline.day > today) throw new Error("Central predecessor is later than this run.");

    return baseline;
  });

  let requests = 0;

  const get: ModelCensusReader = (url) =>
    Effect.suspend(() => {
      if (requests >= 1600)
        return Effect.fail(
          new InvalidModelCensus({
            message: "Central reached its 1600-request limit before the model graph closed.",
          }),
        );
      requests++;

      return read(url);
    });

  const ownerRaw = yield* get(root);
  const owner = yield* verifyModelDocument(() => parseCentralRoot(ownerRaw));
  const makeRaw = yield* get(CENTRAL_MAKES);
  const makes = yield* verifyModelDocument(() => parseCentralDirectory(makeRaw, "makes"));

  let modelCount = 0,
    records = 0;

  const { entries } = yield* readModelGraph(
    {
      origin: CENTRAL_ORIGIN,
      parseMenu: (raw, make) => {
        const models = parseCentralDirectory(raw, "models", make);
        modelCount += models.length;

        if (modelCount > 1024) throw new Error("Central directory exceeds 1024 model controls.");

        return models;
      },
      parseModel: (raw, make, model) => {
        const page = censusModel(raw, make, model);
        records += page.records.length;

        if (records > 20_000) throw new Error("Central model graph exceeds 20000 donor cards.");

        return page;
      },
    },
    makes,
    get,
  );

  const closingOwner = yield* get(root);
  yield* verifyModelDocument(() => {
    if (parseCentralRoot(closingOwner) !== owner)
      throw new Error("Central owner changed during the census.");
  });
  const closingMakes = yield* get(CENTRAL_MAKES);
  yield* verifyModelDocument(() => {
    if (membership(parseCentralDirectory(closingMakes, "makes")) !== membership(makes))
      throw new Error("Central make directory changed during the census.");
  });
  const closingReads = () => measureFullModelCensus(entries, prior, today, pageIdentity).closing;
  let closing = yield* verifyModelDocument(closingReads);

  for (let visited = 0; visited < closing.length; visited++) {
    const position = closing[visited];
    const entry = position === undefined ? undefined : entries[position];

    if (!entry)
      return yield* new InvalidModelCensus({
        message: "Central closing model is missing from the directory.",
      });
    const raw = yield* get(entry.url);
    const after = yield* verifyModelDocument(() => censusModel(raw, entry.make, entry.model));

    if (after.hash === entry.page.hash) continue;
    yield* verifyModelDocument(() => {
      checkCentralClosing(entry.page, after, entry.model.count);
      records += after.records.length - entry.page.records.length;

      if (records > 20_000)
        throw new Error("Central closing model graph exceeds 20000 donor cards.");
    });
    entry.page = after;
    // The incumbent advances its closing cursor against the revised model pages.
    closing = yield* verifyModelDocument(closingReads);

    if (visited + 1 > closing.length)
      return yield* new InvalidModelCensus({
        message: "Central closing cursor exceeds the revised model controls.",
      });
  }

  const { fingerprint } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, pageIdentity),
  );

  const snapshot = yield* projectCentralRoster(entries);

  return { ...snapshot, fingerprint, requests };
});
