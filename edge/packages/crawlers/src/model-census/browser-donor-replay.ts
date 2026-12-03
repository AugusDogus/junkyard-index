import { Effect, Schema } from "effect";
import {
  type ModelCensusReader,
  InvalidModelCensus,
  modelDigest,
  verifyModelDocument,
} from "./full-read.ts";
import {
  CitymotorsRecordSchema,
  parseCitymotorsCatalog,
  parseCitymotorsDetail,
  type CitymotorsCatalog,
  type CitymotorsRecord,
} from "./citymotors-parser.ts";
import { citymotorsSnapshot, validateCitymotorsSnapshot } from "./citymotors-transform.ts";
import { CITYMOTORS_CATALOG, CITYMOTORS_YARD } from "./citymotors-yard-metadata.ts";
import {
  parseSix03Catalog,
  parseSix03Contact,
  parseSix03Detail,
  Six03DetailSchema,
  type Six03Detail,
  type Six03Post,
} from "./six03-parser.ts";
import { six03PendingPosts, six03Snapshot, validateSix03Snapshot } from "./six03-snapshot.ts";
import { SIX03_CATALOG, SIX03_CONTACT, SIX03_ORIGIN, SIX03_YARD } from "./six03-yard-metadata.ts";

const day = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

function priorDonorSchema<S extends Schema.Constraint>(record: S, maximum: number) {
  return Schema.Struct({
    day,
    models: Schema.Array(
      Schema.Struct({
        key: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
        readDay: day,
        record,
      }),
    ).check(Schema.isMaxLength(maximum)),
  });
}

export const PriorCityMotors = priorDonorSchema(CitymotorsRecordSchema, 1024);
export const PriorSix03 = priorDonorSchema(Six03DetailSchema, 1200);

const problem = (message: string) => new InvalidModelCensus({ message });

function donorSlice(key: string) {
  let hash = 0x811c9dc5;

  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;

  return (hash >>> 0) % 6;
}

type PriorDonors<A> = {
  day: number;
  models: readonly { key: string; readDay: number; record: A }[];
};

function carry<A>(prior: PriorDonors<A>, today: number) {
  const models = new Map(prior.models.map((model) => [model.key, model]));

  if (
    models.size !== prior.models.length ||
    prior.models.some(({ readDay }) => readDay > prior.day || prior.day - readDay >= 6)
  )
    throw Error("Prior donor census repeats keys or exceeds the six-day evidence ceiling.");

  return (key: string) => {
    const before = models.get(key);

    if (!before || today - prior.day > 1 || today - before.readDay >= 6) return undefined;

    return donorSlice(key) === today % 6 && before.readDay < today ? undefined : before.record;
  };
}

const donorKey = <A>(route: string, card: A) => route + "\n" + modelDigest(card);

const donorFingerprint = <A>(entries: readonly { key: string; record: A }[]) =>
  modelDigest(entries.map(({ key, record }) => [key, 1, modelDigest(record)]));

const six03Projection = (record: Six03Detail) =>
  modelDigest([record.path, record.kind, record.fields, record.headings, record.image]);

export const replaySix03 = Effect.fnUntraced(function* (
  prior: typeof PriorSix03.Type,
  today: number,
  read: ModelCensusReader,
) {
  const retained = yield* verifyModelDocument(() => carry(prior, today));
  const originalContact = yield* read(SIX03_CONTACT);
  const contact = yield* verifyModelDocument(() => parseSix03Contact(originalContact));
  const originalCatalog = yield* read(SIX03_CATALOG);
  const catalog = yield* verifyModelDocument(() => parseSix03Catalog(originalCatalog));
  const entries: { key: string; record: Six03Detail; post: Six03Post }[] = [];
  const fetched = [];

  for (const [index, post] of six03PendingPosts(catalog).entries()) {
    const key = donorKey(post[0], post);
    const previous = retained(key);

    if (previous) {
      if (previous.path !== post[0] || previous.kind !== "article")
        return yield* problem("603 prior donor article has another native card.");
      entries.push({ key, record: previous, post });
    } else {
      const raw = yield* read(SIX03_ORIGIN + post[0]);
      const record = yield* verifyModelDocument(() => parseSix03Detail(raw, post));
      entries.push({ key, record, post });
      fetched.push(index);
    }
  }

  const closingContact = yield* read(SIX03_CONTACT);

  if (contact !== (yield* verifyModelDocument(() => parseSix03Contact(closingContact))))
    return yield* problem("603 physical yard changed during closure.");

  const closingCatalog = yield* read(SIX03_CATALOG);
  const verified = yield* verifyModelDocument(() => parseSix03Catalog(closingCatalog));

  if (
    modelDigest([catalog.runtime, catalog.posts, catalog.embedded.map(six03Projection)]) !==
    modelDigest([verified.runtime, verified.posts, verified.embedded.map(six03Projection)])
  )
    return yield* problem("603 roster, embedded identity or reveal graph changed during closure.");

  for (const index of [fetched[0] ?? 0, fetched.at(-1) ?? entries.length - 1]) {
    const entry = entries[index];

    if (!entry) return yield* problem("603 finite graph lacks first/last donor evidence.");

    const raw = yield* read(SIX03_ORIGIN + entry.post[0]);
    const verified = yield* verifyModelDocument(() => parseSix03Detail(raw, entry.post));

    if (six03Projection(verified) !== six03Projection(entry.record))
      return yield* problem("603 first or last native donor changed during closure.");
  }

  const snapshot = yield* verifyModelDocument(() => {
    const value = six03Snapshot(
      catalog,
      entries.map(({ record }) => record),
    );

    validateSix03Snapshot(value);

    return value;
  });

  return { ...snapshot, fingerprint: donorFingerprint(entries), yard: SIX03_YARD };
});

const cityMotorsIdentity = ({ page, lastPage, next, posts }: CitymotorsCatalog) =>
  modelDigest({ page, lastPage, next, posts: posts.map(({ url, title }) => ({ url, title })) });

export const replayCityMotors = Effect.fnUntraced(function* (
  prior: typeof PriorCityMotors.Type,
  today: number,
  read: ModelCensusReader,
) {
  const retained = yield* verifyModelDocument(() => carry(prior, today));
  const catalog: CitymotorsCatalog[] = [];
  let next: string | null = CITYMOTORS_CATALOG;

  while (next !== null) {
    const url: string = next;
    const raw = yield* read(url);
    const page = yield* verifyModelDocument(() => parseCitymotorsCatalog(raw, url));

    if (
      page.page !== catalog.length + 1 ||
      page.lastPage !== (catalog[0]?.lastPage ?? page.lastPage)
    )
      return yield* problem("City Motors catalog is not a contiguous published prefix.");

    catalog.push(page);
    next = page.next;
  }

  const posts = catalog.flatMap((page) => page.posts);

  if (
    catalog.length !== catalog[0]?.lastPage ||
    new Set(posts.map(({ url }) => url)).size !== posts.length
  )
    return yield* problem("City Motors catalog repeats or omits native donor destinations.");

  const entries: { key: string; record: CitymotorsRecord }[] = [];

  for (const post of posts) {
    const key = donorKey(post.url, post);
    const previous = retained(key);

    if (previous) {
      if (donorKey(previous.post.url, previous.post) !== key)
        return yield* problem("City Motors prior donor record has another native card.");
      entries.push({ key, record: previous });
    } else {
      const raw = yield* read(post.url);
      const record = yield* verifyModelDocument(() => parseCitymotorsDetail(raw, post));
      entries.push({ key, record });
    }
  }

  const photoDrift = new Set<string>();

  for (const initial of catalog) {
    const raw = yield* read(initial.url);
    const closed = yield* verifyModelDocument(() => parseCitymotorsCatalog(raw, initial.url));

    if (cityMotorsIdentity(initial) !== cityMotorsIdentity(closed))
      return yield* problem("City Motors ordered population or pagination changed during closure.");

    for (const [index, post] of initial.posts.entries())
      if (post.imageUrl !== closed.posts[index]?.imageUrl) photoDrift.add(post.url);
  }

  const snapshot = yield* verifyModelDocument(() => {
    const value = citymotorsSnapshot(
      entries.map(({ record }) =>
        photoDrift.has(record.post.url)
          ? { ...record, post: { ...record.post, imageUrl: null } }
          : record,
      ),
    );

    validateCitymotorsSnapshot(value);

    return value;
  });

  return { ...snapshot, fingerprint: donorFingerprint(entries), yard: CITYMOTORS_YARD };
});
