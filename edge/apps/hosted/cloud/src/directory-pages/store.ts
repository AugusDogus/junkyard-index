import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Cause, Effect, Option, Schema } from "effect";

export const DIRECTORY_HUB_KEY = "directory-pages/v1/junkyards.json";
export const DIRECTORY_MANIFEST_KEY = "directory-pages/v1/manifest.json";
export const DIRECTORY_STATES_PREFIX = "directory-pages/v1/states/";

export function directoryStateKey(slug: string): string {
  return `${DIRECTORY_STATES_PREFIX}${slug}.json`;
}

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const sha256Pattern = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

export const DirectoryHubSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  generatedAt: natural,
  contentHash: sha256Pattern,
  pages: RegionPages,
  chains: ChainPages,
});

export type DirectoryHubSnapshot = typeof DirectoryHubSnapshot.Type;

export const DirectoryStateSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  generatedAt: natural,
  contentHash: sha256Pattern,
  region: RegionPages.fields.regions.value,
});

export type DirectoryStateSnapshot = typeof DirectoryStateSnapshot.Type;

export const DirectoryManifest = Schema.Struct({
  version: Schema.Literal(1),
  generatedAt: natural,
  hashes: Schema.Record(Schema.String, sha256Pattern),
});

export type DirectoryManifest = typeof DirectoryManifest.Type;

export const DirectoryBuildMeta = Schema.Struct({
  version: Schema.Literal(1),
  generatedAt: natural,
  latest: Schema.NullOr(natural),
});

export type DirectoryBuildMeta = typeof DirectoryBuildMeta.Type;

export interface DirectoryReadBucket {
  readonly get: (
    key: string,
  ) => Effect.Effect<
    { readonly text: () => Effect.Effect<string, unknown, RuntimeContext> } | null,
    unknown,
    RuntimeContext
  >;
}

export interface DirectoryBucket extends DirectoryReadBucket {
  readonly put: (
    key: string,
    value: string,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string };
      readonly customMetadata?: Record<string, string>;
    },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
  readonly delete?: (keys: string | string[]) => Effect.Effect<void, unknown, RuntimeContext>;
}

export type DirectorySnapshotReadResult<A> =
  | { readonly status: "found"; readonly snapshot: A }
  | { readonly status: "missing" }
  | { readonly status: "corrupt" }
  | { readonly status: "error"; readonly message: string };

const decodeHubJson = Schema.decodeUnknownOption(Schema.fromJsonString(DirectoryHubSnapshot));
const decodeStateJson = Schema.decodeUnknownOption(Schema.fromJsonString(DirectoryStateSnapshot));
const decodeManifestJson = Schema.decodeUnknownOption(Schema.fromJsonString(DirectoryManifest));
const decodeBuildMetaJson = Schema.decodeUnknownOption(Schema.fromJsonString(DirectoryBuildMeta));

export function contentSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function parseDirectoryHubSnapshot(text: string): DirectoryHubSnapshot | null {
  return text ? Option.getOrNull(decodeHubJson(text)) : null;
}

export function parseDirectoryStateSnapshot(text: string): DirectoryStateSnapshot | null {
  return text ? Option.getOrNull(decodeStateJson(text)) : null;
}

export function parseDirectoryManifest(text: string): DirectoryManifest | null {
  return text ? Option.getOrNull(decodeManifestJson(text)) : null;
}

export function parseDirectoryBuildMeta(text: string): DirectoryBuildMeta | null {
  return text ? Option.getOrNull(decodeBuildMetaJson(text)) : null;
}

function readSnapshot<A>(
  bucket: DirectoryReadBucket,
  key: string,
  parse: (text: string) => A | null,
): Effect.Effect<DirectorySnapshotReadResult<A>> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();
    const snapshot = parse(text);

    if (!snapshot) return { status: "corrupt" } as const;

    return { status: "found", snapshot } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<DirectorySnapshotReadResult<A>> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

export function readDirectoryHubSnapshot(
  bucket: DirectoryReadBucket,
): Effect.Effect<DirectorySnapshotReadResult<DirectoryHubSnapshot>> {
  return readSnapshot(bucket, DIRECTORY_HUB_KEY, parseDirectoryHubSnapshot);
}

export function readDirectoryStateSnapshot(
  bucket: DirectoryReadBucket,
  slug: string,
): Effect.Effect<DirectorySnapshotReadResult<DirectoryStateSnapshot>> {
  return readSnapshot(bucket, directoryStateKey(slug), parseDirectoryStateSnapshot);
}

export function readDirectoryManifest(
  bucket: DirectoryReadBucket,
): Effect.Effect<DirectoryManifest | null> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(DIRECTORY_MANIFEST_KEY);

    if (!object) return null;

    const text = yield* object.text();

    return parseDirectoryManifest(text);
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
    ),
  );
}
