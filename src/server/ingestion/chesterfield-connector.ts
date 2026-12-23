import { ingestionValidation } from "./ingestion-validation";
import { Effect, Option, RateLimiter } from "effect";
import type { Yard } from "~/lib/yard";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  ChesterfieldProviderError,
  ChesterfieldSession,
} from "./chesterfield-client";
import {
  ChesterfieldCursor,
  ChesterfieldCursorSchema,
  type ChesterfieldSeen,
} from "./chesterfield-cursor";
import { ChesterfieldDonor, chesterfieldYardName } from "./chesterfield-donor";
import {
  chesterfieldDescription,
  chesterfieldDonorKey,
  chesterfieldHash,
  chesterfieldIdentity,
  chesterfieldPageHash,
} from "./chesterfield-evidence";
import { chesterfieldSearchYears } from "./chesterfield-parser";
import { preserveChesterfieldPhoto } from "./chesterfield-photo";
import {
  chesterfieldPhotoOrigin,
  transformChesterfieldDonor,
  type ChesterfieldCanonicalVehicle,
} from "./chesterfield-transform";
import {
  CHESTERFIELD_UNSEARCHABLE_MAKES,
  CHESTERFIELD_YARDS,
  parseChesterfieldYards,
} from "./chesterfield-yard-metadata";
import type { ConnectorChunkResult } from "./connector-chunk";
import type { DonorPhotoStore } from "./donor-photo-store";
import type { ProviderRequestGate } from "./provider-http-client";
import { SourceValidationPolicy } from "./source-validation";

interface ChesterfieldOptions<E, R> {
  startCursor?: ChesterfieldCursor;
  maxPages?: number;
  photoStore: DonorPhotoStore;
  appUrl: string;
  onBatch: (
    vehicles: ChesterfieldCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: Yard[]) => Effect.Effect<void, E, R>;
}
export type ChesterfieldStreamResult = ConnectorChunkResult<
  "chesterfield",
  ChesterfieldCursor
>;
const failure = (operation: string, cause: unknown) =>
  new ChesterfieldProviderError({ operation, cause });
const directoryHash = (makes: ChesterfieldSession["makes"]) =>
  chesterfieldHash(makes.slice().sort((a, b) => a.id.localeCompare(b.id)));

function validateCompletion(
  cursor: Extract<ChesterfieldCursor, { phase: "inventory" }>,
) {
  for (const control of cursor.controls) {
    const donor = cursor.seen.find(
      (entry) => chesterfieldDonorKey(entry) === chesterfieldDonorKey(control),
    );
    if (donor?.identity !== control.identity)
      throw new Error(
        "Catalog did not recover newest-car control " +
          chesterfieldDonorKey(control),
      );
  }
  for (const yard of Object.keys(CHESTERFIELD_YARDS)) {
    // A duplicate listing is neither published nor rejected.
    const donors = cursor.seen.filter(
      (entry) => entry.yard === yard && entry.status !== "duplicate",
    );
    const rejected = donors.filter(
      (entry) => entry.status === "incomplete",
    ).length;
    if (
      donors.length === rejected ||
      rejected / donors.length > SourceValidationPolicy.maximumRejectionRatio
    )
      throw new Error(
        `Per-yard quality failed for ${yard}: ${rejected} rejected of ${donors.length} donors; retain the 10% rejection limit`,
      );
  }
}

export const CHESTERFIELD_CHUNK_CONCURRENCY = 4;

export function streamChesterfieldInventoryWithRequestGate<E, R>(
  options: ChesterfieldOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const parsed = ChesterfieldCursorSchema.safeParse(
      options.startCursor ?? ChesterfieldCursor.initial,
    );
    const maxPages = options.maxPages ?? 16;
    if (
      !parsed.success ||
      !Number.isSafeInteger(maxPages) ||
      maxPages < 6 ||
      maxPages > 32
    )
      return yield* failure(
        "checkpoint",
        "Expected a validated cursor and a budget of 6-32 HTTP requests",
      );
    const appOrigin = yield* ingestionValidation({
      try: () => chesterfieldPhotoOrigin(options.appUrl),
      catch: (cause) => failure("photo origin", cause),
    });
    let cursor: ChesterfieldCursor = parsed.data;
    let pagesProcessed = 0;
    let count = 0;
    const observedVins: string[] = [];
    const unsearchableNewest: string[] = [];
    const earlierSearchDuplicates: string[] = [];
    const unavailablePhotos: string[] = [];
    const accounting = {
      recordsProcessed: 0,
      recordsExcluded: 0,
      recordsRejected: 0,
      duplicateVehicles: 0,
    };
    const countedGate: ProviderRequestGate = (request) =>
      Effect.suspend(() => {
        if (pagesProcessed >= maxPages)
          return Effect.die(
            failure(
              "request budget",
              "Unexpected HTTP request beyond the validated chunk bound",
            ),
          );
        pagesProcessed++;
        return gate(request);
      });
    if (cursor.phase !== "complete") {
      const session = yield* ChesterfieldSession.open(countedGate);
      const yards = yield* ingestionValidation({
        try: () => parseChesterfieldYards(session.html),
        catch: (cause) => failure("yard metadata", cause),
      });
      if (options.onYards) yield* options.onYards(yards);
      if (cursor.phase === "start") {
        const records = yield* session.newest();
        const years = chesterfieldSearchYears(session);
        const outside = records.filter(
          (record) =>
            !/^\d{4}$/.test(record.year) ||
            Number(record.year) < Number(years.begin) ||
            Number(record.year) > Number(years.end),
        );
        if (outside.length)
          return yield* failure(
            "newest controls",
            `Native newest cars ${outside.map((record) => `${chesterfieldDonorKey(record)} year ${JSON.stringify(record.year)}`).join(", ")} fall outside the ${years.begin}-${years.end} search range; complete traversal is unproven. Confirm the native search returns them before widening chesterfieldSearchYears`,
          );
        // /newest-cars can list donors whose make the native search form does
        // not offer (live: a 1963 AMC Rambler). No make/model query can return
        // them, so only pinned unsearchable makes are exempt from controls.
        // Any other off-directory make means the directory shrank or failed
        // to parse, so the catalog cannot be proven complete.
        const searchableMakes = new Set(
          session.makes.map((make) => make.label.toUpperCase()),
        );
        const unsearchable = records.filter(
          (record) => !searchableMakes.has(record.make.toUpperCase()),
        );
        const unknownMakes = [
          ...new Set(
            unsearchable
              .map((record) => record.make.toUpperCase())
              .filter((make) => !CHESTERFIELD_UNSEARCHABLE_MAKES.has(make)),
          ),
        ];
        if (unknownMakes.length)
          return yield* failure(
            "newest controls",
            `Newest cars of make ${unknownMakes.join(", ")} are absent from the native make directory, so the make/model catalog cannot be proven complete and nothing was published. Check the live search form's make options: fix the directory parser if the make is offered, or add it to CHESTERFIELD_UNSEARCHABLE_MAKES only if the form truly omits it`,
          );
        unsearchableNewest.push(...unsearchable.map(chesterfieldDonorKey));
        const controls = records
          .filter((record) => searchableMakes.has(record.make.toUpperCase()))
          .map((record) => ({
            yard: record.yard,
            stock: record.stock,
            identity: chesterfieldIdentity(record),
          }));
        const next = ChesterfieldCursorSchema.safeParse({
          source: "chesterfield",
          phase: "directories",
          lower: session.lower,
          upper: session.upper,
          makes: session.makes,
          controls,
          queries: [],
          index: 0,
        });
        if (!next.success)
          return yield* failure("newest controls", next.error.message);
        cursor = next.data;
      } else if (
        cursor.lower !== session.lower ||
        cursor.upper !== session.upper ||
        directoryHash(cursor.makes) !== directoryHash(session.makes)
      )
        return yield* failure(
          "session recovery",
          "Native year bounds or make directory changed across checkpoints; inspect the source and restart the crawl",
        );

      while (cursor.phase !== "complete" && pagesProcessed < maxPages) {
        if (cursor.phase === "directories") {
          const remaining = cursor.makes.length - cursor.index;
          const batchSize = Math.min(
            CHESTERFIELD_CHUNK_CONCURRENCY,
            remaining,
            maxPages - pagesProcessed,
          );
          const batchMakes = cursor.makes.slice(
            cursor.index,
            cursor.index + batchSize,
          );
          if (batchMakes.length !== batchSize)
            return yield* failure(
              "model directory",
              "Checkpoint has no current make",
            );
          const fetchedBatch = yield* Effect.forEach(
            batchMakes,
            (make) =>
              Effect.either(session.directory(make.id)).pipe(
                Effect.map((result) => ({ make, result })),
              ),
            { concurrency: CHESTERFIELD_CHUNK_CONCURRENCY },
          );
          let nextCursor = cursor;
          let pausedOnDeferral = false;
          for (const item of fetchedBatch) {
            if (item.result._tag === "Left") {
              cursor = nextCursor;
              const deferred = yield* Effect.fail(item.result.left).pipe(
                ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
              );
              if (Option.isNone(deferred)) {
                pausedOnDeferral = true;
                break;
              }
              return deferred.value;
            }
            const queries = [
              ...nextCursor.queries,
              ...item.result.right.map((model) => ({
                makeId: item.make.id,
                modelId: model.id,
              })),
            ];
            if (nextCursor.index + 1 === nextCursor.makes.length) {
              if (!queries.length)
                return yield* failure(
                  "model directories",
                  "Native model directories were all empty",
                );
              cursor = {
                source: "chesterfield",
                phase: "inventory",
                lower: nextCursor.lower,
                upper: nextCursor.upper,
                makes: nextCursor.makes,
                controls: nextCursor.controls,
                queries,
                queryIndex: 0,
                rowIndex: 0,
                pageHash: null,
                seen: [],
              };
              break;
            }
            nextCursor = {
              ...nextCursor,
              index: nextCursor.index + 1,
              queries,
            };
          }
          if (pausedOnDeferral) break;
          if (cursor.phase === "directories") cursor = nextCursor;
          continue;
        }
        if (cursor.phase !== "inventory")
          return yield* failure("checkpoint", "Unexpected traversal phase");
        const remainingQueries = cursor.queries.length - cursor.queryIndex;
        const searchBatchSize =
          cursor.rowIndex === 0
            ? Math.min(
                CHESTERFIELD_CHUNK_CONCURRENCY,
                remainingQueries,
                Math.max(1, Math.floor((maxPages - pagesProcessed) / 6)),
              )
            : 1;
        const batchQueries = cursor.queries.slice(
          cursor.queryIndex,
          cursor.queryIndex + searchBatchSize,
        );
        if (batchQueries.length !== searchBatchSize)
          return yield* failure(
            "search",
            "Checkpoint has no current native query",
          );
        const [singleQuery] = batchQueries;
        const fetchedSearches =
          batchQueries.length === 1 && singleQuery !== undefined
            ? [
                {
                  query: singleQuery,
                  result: yield* Effect.either(session.search(singleQuery)),
                },
              ]
            : yield* Effect.forEach(
                batchQueries,
                (query) =>
                  Effect.either(session.search(query)).pipe(
                    Effect.map((result) => ({ query, result })),
                  ),
                { concurrency: CHESTERFIELD_CHUNK_CONCURRENCY },
              );
        let pausedChunk = false;
        for (const fetched of fetchedSearches) {
          if (cursor.phase !== "inventory") break;
          if (fetched.result._tag === "Left") {
            const deferred = yield* Effect.fail(fetched.result.left).pipe(
              ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
            );
            if (Option.isNone(deferred)) {
              pausedChunk = true;
              break;
            }
            return deferred.value;
          }
          const records = fetched.result.right;
          const pageHash = chesterfieldPageHash(records);
          if (
            cursor.rowIndex > records.length ||
            (cursor.pageHash !== null && cursor.pageHash !== pageHash)
          )
            return yield* failure(
              "row recovery",
              "Search page changed after its donor checkpoint; inspect the source and restart the crawl instead of skipping changed rows",
            );
          const seen: ChesterfieldSeen[] = [...cursor.seen];
          for (const previous of records.slice(0, cursor.rowIndex)) {
            if (
              !seen.some(
                (entry) =>
                  chesterfieldDonorKey(entry) ===
                    chesterfieldDonorKey(previous) &&
                  entry.description === chesterfieldDescription(previous),
              )
            )
              return yield* failure(
                "row recovery",
                "Checkpoint lacks ownership evidence for a previously processed row; retain prior inventory and restart the crawl",
              );
          }
          // Decide each repeated VIN's kept listing from the whole page before
          // emitting any row. Every resume refetches and hash-checks the page,
          // so the decision holds across chunk boundaries.
          const vins = records.map((record) => {
            const result = ChesterfieldDonor.parse(record);
            return result.status === "available"
              ? result.donor.vin
              : result.vin;
          });
          const kept = new Map<string, number>();
          for (const [index, record] of records.entries()) {
            const vin = vins[index];
            if (!vin) continue;
            const current = records[kept.get(vin) ?? -1];
            if (!current || ChesterfieldDonor.keeps(record, current))
              kept.set(vin, index);
          }
          let index = cursor.rowIndex;
          for (; index < records.length; index++) {
            const record = records[index];
            if (!record)
              return yield* failure("donor", "Native search row disappeared");
            const yard = chesterfieldYardName(record.yard);
            const owner = yard ? CHESTERFIELD_YARDS[yard] : null;
            if (!owner || !/^\d{12}$/.test(record.stock))
              return yield* failure(
                "donor identity",
                "Native row has an unidentified yard or stock; do not omit it from quality accounting",
              );
            const key = chesterfieldDonorKey(record);
            const previous = seen.find(
              (entry) => chesterfieldDonorKey(entry) === key,
            );
            const description = chesterfieldDescription(record);
            if (previous) {
              if (previous.description !== description)
                return yield* failure(
                  "donor ownership",
                  "Repeated donor descriptions disagree for " + key,
                );
              accounting.duplicateVehicles++;
            } else {
              const result = ChesterfieldDonor.parse(record);
              const vin =
                result.status === "available" ? result.donor.vin : result.vin;
              let entry: ChesterfieldSeen;
              const evidence = {
                yard: owner.code,
                stock: record.stock,
                identity: chesterfieldIdentity(record),
                description,
              };
              // A listing kept on this page can still meet its VIN from an
              // earlier search. That listing is already staged, and staging
              // keeps the first listing of a VIN, so the earlier one stays.
              const published = vin
                ? seen.find(
                    (entry) =>
                      entry.vin === vin && entry.status !== "duplicate",
                  )
                : undefined;
              if (vin && (kept.get(vin) !== index || published)) {
                entry = { ...evidence, status: "duplicate", vin };
                accounting.duplicateVehicles++;
                if (published && kept.get(vin) === index)
                  earlierSearchDuplicates.push(
                    `${vin} (${key} after ${chesterfieldDonorKey(published)})`,
                  );
              } else if (result.status === "incomplete") {
                entry = { ...evidence, status: "incomplete", vin };
                accounting.recordsRejected++;
                if (vin) observedVins.push(vin);
              } else {
                // Four possible photo hops must fit before starting this donor.
                // No signed URL or session state is persisted to cross a chunk boundary.
                if (
                  result.donor.photoUrl !== null &&
                  pagesProcessed + 4 > maxPages
                )
                  break;
                if (
                  result.donor.blobIdentity !== null &&
                  seen.some(
                    (item) =>
                      item.status === "available" &&
                      item.blobIdentity === result.donor.blobIdentity,
                  )
                )
                  return yield* failure(
                    "photo ownership",
                    "Different donors reuse a native photo identity",
                  );
                let photoHash: string | null = null;
                if (result.donor.photoUrl !== null) {
                  const preserved = yield* preserveChesterfieldPhoto(
                    result.donor.photoUrl,
                    options.photoStore,
                    countedGate,
                    owner.code,
                    record.stock,
                  ).pipe(
                    Effect.catchTag("ChesterfieldPhotoUnavailable", (cause) =>
                      Effect.sync(() => {
                        unavailablePhotos.push(`${key} (${cause.detail})`);
                        return null;
                      }),
                    ),
                    ProviderChunkClock.wrapFailure((cause) =>
                      failure("photo preservation " + key, cause),
                    ),
                    ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
                  );
                  if (Option.isNone(preserved)) break;
                  photoHash = preserved.value;
                }
                if (
                  photoHash !== null &&
                  seen.some(
                    (item) =>
                      item.status === "available" &&
                      item.photoHash === photoHash,
                  )
                )
                  return yield* failure(
                    "photo ownership",
                    "Different donors reuse identical photo content",
                  );
                entry =
                  photoHash !== null && result.donor.blobIdentity !== null
                    ? {
                        ...evidence,
                        status: "available",
                        vin: result.donor.vin,
                        photoHash,
                        blobIdentity: result.donor.blobIdentity,
                      }
                    : {
                        ...evidence,
                        status: "available",
                        vin: result.donor.vin,
                        photoHash: null,
                        blobIdentity: null,
                      };
                yield* options.onBatch([
                  transformChesterfieldDonor(
                    photoHash === null
                      ? { ...result.donor, photoUrl: null, blobIdentity: null }
                      : result.donor,
                    photoHash,
                    appOrigin,
                  ),
                ]);
                count++;
              }
              seen.push(entry);
            }
            accounting.recordsProcessed++;
          }
          if (index < records.length) {
            cursor = {
              ...cursor,
              seen,
              rowIndex: index,
              pageHash: index === 0 ? null : pageHash,
            };
            pausedChunk = true;
            break;
          }
          if (cursor.queryIndex + 1 === cursor.queries.length) {
            const completed = { ...cursor, seen };
            yield* ingestionValidation({
              try: () => validateCompletion(completed),
              catch: (cause) => failure("catalog completion", cause),
            });
            cursor = { source: "chesterfield", phase: "complete" };
          } else
            cursor = {
              ...cursor,
              seen,
              queryIndex: cursor.queryIndex + 1,
              rowIndex: 0,
              pageHash: null,
            };
        }
        if (pausedChunk) break;
      }
    }
    const checkpoint = ChesterfieldCursorSchema.safeParse(cursor);
    if (!checkpoint.success)
      return yield* failure("checkpoint validation", checkpoint.error.message);
    return {
      source: "chesterfield",
      status: cursor.phase === "complete" ? "complete" : "paused",
      cursor: checkpoint.data,
      pagesProcessed,
      count,
      accounting,
      observedVins,
      errors: [],
      warnings: [
        ...(accounting.recordsRejected
          ? [
              "Chesterfield rejected incomplete donors; valid VINs supply presence evidence only.",
            ]
          : []),
        ...(earlierSearchDuplicates.length
          ? [
              `Chesterfield VINs ${earlierSearchDuplicates.join(", ")} reappeared in a later search; the listing from the earlier search is kept regardless of arrival date.`,
            ]
          : []),
        ...(unsearchableNewest.length
          ? [
              `Chesterfield newest cars ${unsearchableNewest.join(", ")} have makes absent from the native search directory; they are not catalog controls and are not published.`,
            ]
          : []),
        ...(unavailablePhotos.length
          ? [
              `Chesterfield omitted unavailable donor photos for ${unavailablePhotos.join(", ")}.`,
            ]
          : []),
      ],
    } satisfies ChesterfieldStreamResult;
  }).pipe(
    Effect.timeoutFail({
      duration: "3 minutes",
      onTimeout: () =>
        failure(
          "chunk timeout",
          "Three-minute budget exceeded; retry the last validated checkpoint",
        ),
    }),
  );
}

export function streamChesterfieldInventory<E, R>(
  options: ChesterfieldOptions<E, R>,
) {
  return Effect.scoped(
    RateLimiter.make({ limit: 4, interval: "1000 millis" }).pipe(
      Effect.flatMap((gate) =>
        streamChesterfieldInventoryWithRequestGate(options, gate),
      ),
    ),
  );
}
