import { Effect, Schema } from "effect";
import {
  closeFullModelCensus,
  InvalidModelCensus,
  modelDigest,
  type PriorModelCensus,
  verifyModelDocument,
} from "./full-read.ts";
import { DentonCatalog, type DentonControl, type DentonPage } from "./denton-catalog.ts";
import {
  dentonAttribute,
  dentonDocument,
  dentonElements,
  dentonOwnedUrl,
  dentonText,
} from "./denton-html.ts";
import { DentonSnapshot } from "./denton-snapshot.ts";
import { transformDentonVehicle } from "./denton-transform.ts";
import { DENTON_ARRIVALS, DENTON_MAKES, DENTON_YARD } from "./denton-yard-metadata.ts";

const DENTON_ABOUT = "https://dentonauto.com/about-us/";
const DENTON_CONTACT = "https://dentonauto.com/contact/";

export const DentonClosingEvidence = Schema.Struct({
  priorDestinations: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))).check(
    Schema.isMaxLength(20000),
  ),
});

type DentonClosingEvidence = typeof DentonClosingEvidence.Type;

type ReadDocument = (url: string) => Effect.Effect<
  {
    body: string;
    bytes: number;
    redirectTarget: string | undefined;
  },
  InvalidModelCensus
>;

const problem = (message: string) => new InvalidModelCensus({ message });

const slash = (url: string) => (url.endsWith("/") ? url : url + "/");

const readControl = Effect.fnUntraced(function* (url: string, read: ReadDocument) {
  const initial = yield* read(url);
  const { redirectTarget } = initial;

  if (redirectTarget === undefined)
    return {
      body: initial.body,
      receipt: { url, bytes: initial.bytes, bodyHash: modelDigest(initial.body), redirect: null },
    };

  const follow = yield* read(redirectTarget);

  if (follow.redirectTarget !== undefined)
    return yield* problem("Denton native slash response cannot start a redirect chain.");

  return {
    body: follow.body,
    receipt: {
      url: redirectTarget,
      bytes: follow.bytes,
      bodyHash: modelDigest(follow.body),
      redirect: {
        url,
        target: redirectTarget,
        bytes: initial.bytes,
        bodyHash: modelDigest(initial.body),
      },
    },
  };
});

function owner(raw: string, kind: "about" | "contact") {
  const html = dentonDocument(raw);
  const text = dentonText(html);

  if (kind === "about") {
    if (
      !text.includes(
        "all of our inventory to our Carbondale store at 14580 S Topeka Ave in Carbondale KS 66414",
      ) ||
      !text.includes(
        "Denton Auto Salvage is a second-generation family-owned business established in 1965",
      )
    )
      throw Error("Denton native own-yard inventory and operator assertion changed.");
  } else {
    const maps = dentonElements(html, "iframe").map(({ tag }) => dentonAttribute(tag, "src") ?? "");

    if (
      !/14580 South Topeka Ave/.test(text) ||
      !/Carbondale,? KS 66414/.test(text) ||
      !text.includes(DENTON_YARD.phone) ||
      !maps.some(
        (url) =>
          url.startsWith("https://www.google.com/maps/embed?") &&
          url.includes("!2d-95.686134!3d38.80331100000001!") &&
          url.includes("Denton%20Auto%20Salvage%20Inc"),
      )
    )
      throw Error("Denton native address, phone or named map coordinates changed.");
  }
}

function unwrap<A>(result: { ok: true; value: A } | { ok: false; error: { message: string } }) {
  if (!result.ok) throw Error(result.error.message);

  return result.value;
}

const readOwner = Effect.fnUntraced(function* (read: ReadDocument) {
  const about = yield* readControl(DENTON_ABOUT, read);
  yield* verifyModelDocument(() => owner(about.body, "about"));
  const contact = yield* readControl(DENTON_CONTACT, read);
  yield* verifyModelDocument(() => owner(contact.body, "contact"));
  const directory = yield* readControl(DENTON_MAKES, read);

  return yield* verifyModelDocument(() => unwrap(DentonCatalog.directory(directory.body)));
});

const stripped = ({ records, nativeEmpty }: DentonPage) => ({
  records: records.map(({ fields, destinations, images }) => ({ fields, destinations, images })),
  nativeEmpty,
});

const membership = (controls: readonly DentonControl[]) =>
  modelDigest(controls.map(({ url, label }) => ({ url, label })));

function arrivalTriggers(
  arrivals: DentonPage,
  entries: readonly { key: string; model: DentonControl }[],
  priorDestinations: readonly string[],
) {
  const prior = new Set(priorDestinations);

  return new Set(
    arrivals.records.flatMap(({ destinations }) =>
      destinations.flatMap((literal) => {
        const destination = literal === null ? null : dentonOwnedUrl(literal);

        if (
          !destination ||
          !/^\/used-parts\/[^/]+\/[^/]+\/[^/]+\/\d{4}$/.test(destination.pathname)
        )
          return [];

        const parent = destination.pathname.split("/").slice(0, 4).join("/");

        const key = entries.find(
          ({ model }) => new URL(model.url).pathname.replace(/\/$/, "") === parent,
        )?.key;

        return key && !prior.has(modelDigest([key, destination.href])) ? [key] : [];
      }),
    ),
  );
}

type ModelEntry = {
  key: string;
  make: DentonControl;
  model: DentonControl;
  page: ReturnType<typeof stripped>;
  donors: DentonPage;
  receipt: Effect.Success<ReturnType<typeof readControl>>["receipt"];
};

export const replayDentonModels = Effect.fnUntraced(function* (
  prior: PriorModelCensus,
  today: number,
  read: ReadDocument,
  evidence: DentonClosingEvidence,
) {
  const makes = yield* readOwner(read);
  const menus = [];

  for (const make of makes) {
    const menu = yield* readControl(slash(make.url), read);

    const models = yield* verifyModelDocument(() =>
      unwrap(DentonCatalog.directory(menu.body, make)),
    );

    menus.push({ make, models });
  }

  const arrival = yield* readControl(DENTON_ARRIVALS, read);

  const arrivals = yield* verifyModelDocument(() =>
    unwrap(DentonCatalog.arrivals(arrival.body, makes)),
  );

  const entries: ModelEntry[] = [];
  let cards = arrivals.records.length;

  for (const { make, models } of menus) {
    for (const model of models) {
      const { body, receipt } = yield* readControl(model.url, read);
      const context = { make, model };
      const donors = yield* verifyModelDocument(() => unwrap(DentonCatalog.model(body, context)));
      const key = JSON.stringify([make.url, make.label, model.url, model.label]);
      const page = stripped(donors);
      cards += page.records.length;
      entries.push({ key, ...context, page, donors, receipt });
    }
  }

  if (
    !entries.length ||
    entries.length > 768 ||
    makes.length + entries.length + 4 > 1024 ||
    cards > 50000 ||
    new Set(entries.map(({ model }) => model.url)).size !== entries.length
  )
    return yield* problem(
      "Denton opening graph is incomplete, repeats a route or exceeds its native bounds.",
    );

  const triggers = arrivalTriggers(arrivals, entries, evidence.priorDestinations);

  const { closing } = yield* verifyModelDocument(() =>
    closeFullModelCensus(entries, prior, today, modelDigest, 0.95, triggers),
  );

  const closedMakes = yield* readOwner(read);

  if (membership(makes) !== membership(closedMakes))
    return yield* problem("Denton make directory membership changed during closure.");

  for (const index of closing) {
    const entry = entries[index];

    if (!entry) return yield* problem("Denton closing model has no bound opening control.");

    const closed = yield* readControl(entry.model.url, read);

    const verified = yield* verifyModelDocument(() =>
      unwrap(DentonCatalog.model(closed.body, { make: entry.make, model: entry.model })),
    );

    if (modelDigest(entry.page) !== modelDigest(stripped(verified)))
      return yield* problem("Denton native donor page changed during closure.");
  }

  const inventory = yield* verifyModelDocument(() =>
    unwrap(
      DentonSnapshot.validate(
        DentonSnapshot.build([arrivals, ...entries.map(({ donors }) => donors)]),
        { minimumUniqueInventory: 765, previousAcceptedCount: null, terminal: true },
      ),
    ),
  );

  const fingerprint = modelDigest(
    entries.map(({ key, model, receipt, page }) => [
      key,
      model.count,
      modelDigest({ kind: "model", receipt, page }),
    ]),
  );

  return {
    ...inventory,
    vehicles: inventory.vehicles.map(transformDentonVehicle),
    fingerprint,
    yard: DENTON_YARD,
  };
});
