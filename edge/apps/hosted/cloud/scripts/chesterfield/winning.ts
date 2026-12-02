import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";
import { winningChesterfieldCatalog } from "@junkyard-index/crawlers/chesterfield-winning-catalog";
import { sha256 } from "../../src/native-archive/body.ts";
import { digest, type NativeIdentity } from "../../src/native-archive/contract.ts";
import type { donor } from "../../src/native-archive/observation.ts";
import type { readNativeArchive } from "../../src/native-archive/read.ts";
import type { Effect } from "effect";

import { journal, accepted } from "./checkpoint.ts";

const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const cursor = (phase: string) => sha256(JSON.stringify({ source: "chesterfield", phase }));

// The operator owns the private input directory and supplies the accepted-head pin independently.
async function pinnedFile(path: string, limit: number, expected: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const stat = await fd.stat();

    if (!stat.isFile() || stat.size < 1 || stat.size > limit)
      throw Error("Private Chesterfield file exceeds its bounds.");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;

    while (offset < bytes.length) {
      const read = await fd.read(bytes, offset, bytes.length - offset, offset);

      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }

    const body = bytes.subarray(0, offset);

    if (offset !== stat.size || sha256(body) !== expected)
      throw Error("Private Chesterfield file differs from its pin.");

    return body;
  } finally {
    await fd.close();
  }
}

type Observed = Effect.Success<ReturnType<typeof readNativeArchive>>;

export async function materializeWinningChesterfield(
  input: string,
  output: string,
  headSha: string,
  asOfMs: number,
  previousAcceptedCount: number,
  appOrigin: string,
  read: (id: NativeIdentity) => Promise<Observed>,
) {
  const pin = Schema.decodeUnknownSync(digest)(headSha);

  const head = Schema.decodeUnknownSync(Schema.fromJsonString(accepted), {
    onExcessProperty: "error",
  })((await pinnedFile(join(input, "accepted.json"), 32 * 1024 * 1024, pin)).toString("utf8"));

  const runId = head.ordinary.legacyRunId;

  if (
    !Number.isSafeInteger(asOfMs) ||
    asOfMs < 0 ||
    asOfMs > head.ordinary.acceptedAt ||
    !Number.isSafeInteger(previousAcceptedCount) ||
    previousAcceptedCount < 1 ||
    new URL(appOrigin).origin !== appOrigin ||
    !appOrigin.startsWith("https://")
  )
    throw Error(
      "Supply the ordinary reference time, previous published count and HTTPS application origin.",
    );
  await mkdir(output, { mode: 0o700 }); // Exclusive. Publish manifest only after the whole cursor chain verifies.
  await mkdir(join(output, "native"), { mode: 0o700 });
  await mkdir(join(output, "photo"), { mode: 0o700 });
  const catalog = winningChesterfieldCatalog();

  const native = new Set<string>(),
    photos = new Set<string>(),
    ids = new Set<string>(),
    steps = new Set<string>();

  let requested = cursor("start"),
    totalPages = 0;

  async function savePhoto(sha: string, bytes: Uint8Array) {
    if (!bytes.length || bytes.length > 4000000 || sha256(bytes) !== sha)
      throw Error("Invalid preserved Chesterfield photo.");

    if (!photos.has(sha))
      await writeFile(join(output, "photo", sha), bytes, { flag: "wx", mode: 0o600 });
    photos.add(sha);
  }

  for (const [index, p] of head.winners.entries()) {
    const file = join(
      input,
      "chesterfield-observations",
      p.day,
      runId,
      p.chunkId + "-" + p.sha256 + ".json",
    );

    const j = Schema.decodeUnknownSync(Schema.fromJsonString(journal))(
      (await pinnedFile(file, 4 * 1024 * 1024, p.sha256)).toString("utf8"),
    );

    if (
      j.runId !== runId ||
      j.chunkId !== p.chunkId ||
      isoDay(j.startedAt) !== p.day ||
      j.closedAt < j.startedAt ||
      j.closedAt > head.ordinary.acceptedAt ||
      requested !== j.cursorSha256 ||
      steps.has(j.stepId) ||
      j.stepAttempt < 1 ||
      (j.next.status === "complete") !== (index === head.winners.length - 1)
    )
      throw Error("Accepted Chesterfield head has a missing, repeated or disordered checkpoint.");
    steps.add(j.stepId);
    requested = j.next.cursorSha256;
    totalPages += j.next.pagesProcessed;
    const parents = new Map<string, ReturnType<typeof catalog.document>>();
    const redirects = new Map<string, { target: string; donor: typeof donor.Type }>();

    function parent(d: typeof donor.Type) {
      const page = parents.get(d.catalogAttemptId);

      if (!page || page.receipt.sha256 !== d.catalogSha256)
        throw Error("Missing winning POST for this photo donor.");

      return page.owners;
    }

    for (const a of j.attempts) {
      if (
        ids.has(a.id) ||
        a.sentAtMs < j.startedAt ||
        a.finishedAtMs > j.closedAt ||
        a.sentAtMs > a.finishedAtMs
      )
        throw Error("Repeated or out-of-interval physical request.");
      ids.add(a.id);
      const r = a.role;

      if (r.kind === "store") continue;

      if (
        a.challenge ||
        !a.bodySha256 ||
        a.receivedAt === null ||
        (a.method !== "GET" && a.method !== "POST")
      )
        throw Error("Winning native send lacks its response.");

      const identity: NativeIdentity = {
        stack: "vercel",
        source: "chesterfield",
        day: isoDay(a.sentAtMs),
        runId,
        logicalKeySha256: sha256(r.key),
        attemptId: a.id,
        method: a.method,
        targetSha256: a.urlSha256,
        requestBodySha256: r.kind === "catalog" ? r.requestBodySha256 : sha256(""),
        localYards: r.kind === "catalog" ? [] : [r.donor.yard],
      };

      const got = await read(identity);

      if (
        !("sentAt" in got) ||
        got.sentAt !== a.sentAtMs ||
        got.receivedAt !== a.receivedAt ||
        got.finishedAt !== a.finishedAtMs ||
        got.status !== a.status
      )
        throw Error("Common archive response timestamps or status differ.");

      if (r.kind === "catalog") {
        if (
          got.kind !== "document" ||
          got.contentType !== "text/html" ||
          got.sha256 !== a.bodySha256
        )
          throw Error("Catalog receipt differs from its winning chunk.");
        const parsed = catalog.document(r.key, a.method, a.urlSha256, got.bytes);

        if (parsed.retain && !native.has(got.sha256)) {
          await writeFile(
            join(output, "native", got.sha256 + ".html.gz"),
            gzipSync(got.bytes, { level: 1 }),
            { flag: "wx", mode: 0o600 },
          );
          native.add(got.sha256);
        }

        if (a.method === "POST") parents.set(a.id, parsed);
      } else {
        if (
          (got.kind !== "photo" && got.kind !== "redirect") ||
          !isDeepStrictEqual(got.donor, r.donor) ||
          got.redirectFrom !== r.redirectFrom
        )
          throw Error("Winning photo donor or predecessor differs.");
        const owners = parent(r.donor);

        if (r.redirectFrom === null) {
          if (got.hop !== 1 || a.urlSha256 !== r.donor.originalTargetSha256)
            throw Error("Invalid first winning photo hop.");
        } else {
          const prior = redirects.get(r.redirectFrom);

          if (!prior || prior.target !== a.urlSha256 || !isDeepStrictEqual(prior.donor, r.donor))
            throw Error("Broken winning photo redirect chain.");
          redirects.delete(r.redirectFrom);
        }

        if (got.kind === "redirect") {
          if (got.locationSha256 !== a.locationSha256 || a.bodySha256 !== sha256(""))
            throw Error("Changed redirect Location or body.");
          redirects.set(a.id, { target: got.locationSha256, donor: r.donor });
        } else {
          if (got.sha256 !== a.bodySha256) throw Error("Changed terminal photo digest.");
          catalog.photo(r.donor, owners, got.sha256);
          await savePhoto(got.sha256, got.bytes);
        }
      }
    }

    if (redirects.size) throw Error("Winning photo has no terminal response.");

    for (const hit of j.cacheHits) {
      catalog.photo(hit, parent(hit), hit.hash);

      if (!photos.has(hit.hash))
        await savePhoto(
          hit.hash,
          await pinnedFile(join(input, "donor-photos", hit.hash), 4000000, hit.hash),
        );
    }
  }

  if (requested !== cursor("complete") || totalPages !== head.pagesProcessed)
    throw Error("Winning cursor chain differs from its accepted terminal or page count.");

  const manifest = JSON.stringify(
    await catalog.finish(asOfMs, previousAcceptedCount, appOrigin, async (receipt) => {
      const bytes = gunzipSync(
        await readFile(join(output, "native", receipt.sha256 + ".html.gz")),
        { maxOutputLength: receipt.bytes },
      );

      if (bytes.length !== receipt.bytes || sha256(bytes) !== receipt.sha256)
        throw Error("Winning catalog readback differs.");

      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }),
  );

  const ordinary = JSON.stringify(head.ordinary);
  await writeFile(join(output, "ordinary-publication.json"), ordinary, { flag: "wx", mode: 0o600 });
  await writeFile(join(output, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });

  return {
    runId,
    headSha256: pin,
    manifestSha256: sha256(manifest),
    ordinarySha256: sha256(ordinary),
    winningChunks: steps.size,
    physicalAttempts: ids.size,
  };
}
